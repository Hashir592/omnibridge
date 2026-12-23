import { randomUUID } from 'node:crypto';
import { AMAZON_MESSAGES_ADDRESS, amazonInboundAddress } from '@omnibridge/core';
import { Secret } from '@omnibridge/crypto';
import {
  MailNotSent,
  readRelayMail,
  sendAddressTest,
  sendBuyerReply,
  sendingServer,
} from '@omnibridge/provider-zoho-mail';
import { simpleParser } from 'mailparser';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MOCK_BUYER } from './mailbox.ts';
import { MockOutbox } from './outbox.ts';

const token = 'ab'.repeat(16);

describe('sending from the Amazon messages mailbox (CS-6, AT-28)', () => {
  const outbox = new MockOutbox();
  let port = 0;
  const via = (password = 'synthetic', at = port) => ({
    server: sendingServer({ mode: 'mock', mocksUrl: 'http://127.0.0.1:1', mockPort: at }),
    password: new Secret(password),
    timeoutMs: 3_000,
  });
  const reply = (over: Partial<Parameters<typeof sendBuyerReply>[1]> = {}) => ({
    id: randomUUID(),
    to: MOCK_BUYER,
    subject: 'PIIMARK-Question from Kim',
    text: 'PIIMARK-By Friday',
    ...over,
  });
  const failed = async (p: Promise<unknown>) => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MailNotSent);
    // Nothing of the email, and nothing the server said, is in the error.
    expect(String(err)).toMatch(/^MailNotSent: email not sent: [a-z]+ \([A-Za-z0-9_]+\)$/);
    return (err as MailNotSent).outcome;
  };

  beforeAll(async () => {
    port = await outbox.listen();
  });
  beforeEach(() => {
    outbox.sent.length = 0;
    outbox.down = false;
    outbox.silent = false;
    outbox.answer = undefined;
    outbox.recipient = undefined;
  });
  afterAll(async () => {
    await outbox.close();
  });

  it('[AT-28][CS-6] a reply goes to the buyer’s relay address only, from the approved sender, as plain text', async () => {
    const id = randomUUID();
    await sendBuyerReply(
      via(),
      reply({ id, subject: 'Re: re: PIIMARK-Grüße', text: 'PIIMARK-Hello £5 😀\n.\n<b>no</b>' }),
    );
    expect(outbox.sent.map((m) => [m.from, m.to])).toEqual([
      [AMAZON_MESSAGES_ADDRESS, [MOCK_BUYER]],
    ]);
    const mail = await simpleParser(outbox.sent[0]?.raw ?? '');
    expect(mail.from?.value.map((a) => a.address)).toEqual([AMAZON_MESSAGES_ADDRESS]);
    expect(mail.subject).toBe('Re: PIIMARK-Grüße');
    expect(mail.text?.trimEnd()).toBe('PIIMARK-Hello £5 😀\n.\n<b>no</b>');
    expect(mail.html).toBe(false);
    expect(mail.attachments).toEqual([]);
    expect([mail.cc, mail.bcc, mail.replyTo]).toEqual([undefined, undefined, undefined]);
    expect(mail.messageId).toBe(`<${id}@omnibridge.co.uk>`);
  });

  it.each([
    'kim@example.com',
    'k3jx94@amazon.co.uk',
    `${MOCK_BUYER}.example`,
    `${MOCK_BUYER}, kim@example.com`,
    `Kim <${MOCK_BUYER}>`,
    `${MOCK_BUYER}\r\nBcc: kim@example.com`,
    amazonInboundAddress(token),
    '',
  ])('[AT-28] a reply to %j is refused before anything is sent', async (to) => {
    const before = outbox.sent.length;
    expect(await failed(sendBuyerReply(via(), reply({ to })))).toBe('refused');
    expect(outbox.sent).toHaveLength(before);
  });

  it('[CS-6] a subject can add no line of its own, and an empty one has a name', async () => {
    await sendBuyerReply(via(), reply({ subject: 'PIIMARK-a\r\nBcc: kim@example.com' }));
    await sendBuyerReply(via(), reply({ subject: '' }));
    const [first, second] = await Promise.all(outbox.sent.map((m) => simpleParser(m.raw)));
    expect(first?.bcc).toBeUndefined();
    expect(first?.subject).toBe('Re: PIIMARK-a Bcc: kim@example.com');
    expect(second?.subject).toBe('Re: your message');
    expect(outbox.sent.map((m) => m.to)).toEqual([[MOCK_BUYER], [MOCK_BUYER]]);
  });

  it('[CS-6] says whether an email that did not go may go later, never will, or may have gone', async () => {
    expect(await failed(sendBuyerReply(via('synthetic', 9), reply()))).toBe('later');
    expect(await failed(sendBuyerReply(via('wrong'), reply()))).toBe('later');
    outbox.down = true;
    expect(await failed(sendBuyerReply(via(), reply()))).toBe('later');
    outbox.down = false;
    outbox.recipient = '550 PIIMARK no such address';
    expect(await failed(sendBuyerReply(via(), reply()))).toBe('refused');
    outbox.recipient = '451 PIIMARK try again';
    expect(await failed(sendBuyerReply(via(), reply()))).toBe('later');
    outbox.recipient = undefined;
    outbox.answer = '554 PIIMARK blocked';
    expect(await failed(sendBuyerReply(via(), reply()))).toBe('refused');
    outbox.answer = '421 PIIMARK too many';
    expect(await failed(sendBuyerReply(via(), reply()))).toBe('later');
    outbox.answer = undefined;
    expect(outbox.sent).toEqual([]);
    // Taken, and the connection went before the answer: nobody can tell.
    outbox.silent = true;
    expect(await failed(sendBuyerReply(via(), reply()))).toBe('unknown');
    expect(outbox.sent).toHaveLength(1);
  });

  it('[CS-6] a test email goes to the account’s own address, holds nothing of anybody, and is known again', async () => {
    const id = randomUUID();
    await sendAddressTest(via(), { id, token });
    expect(outbox.sent.map((m) => m.to)).toEqual([[amazonInboundAddress(token)]]);
    expect(await readRelayMail(Buffer.from(outbox.sent[0]?.raw ?? ''))).toEqual({
      test: { token, id },
    });
    await expect(sendAddressTest(via(), { id, token: 'x@example.com' })).rejects.toThrow();
    expect(outbox.sent).toHaveLength(1);
  });

  it('[CS-6] the live server is fixed, and mock mode reaches the mocks only', () => {
    expect(sendingServer({ mode: 'live', mocksUrl: 'http://127.0.0.1:1' })).toEqual({
      host: 'smtppro.zoho.eu',
      port: 465,
      secure: true,
    });
    expect(() => sendingServer({ mode: 'mock' })).toThrow();
  });
});
