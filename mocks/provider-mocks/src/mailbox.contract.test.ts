import { Worker } from 'node:worker_threads';
import { amazonInboundAddress } from '@omnibridge/core';
import { Secret } from '@omnibridge/crypto';
import {
  mailboxServer,
  MailUnavailable,
  MAX_FILE_BYTES,
  openMailbox,
  readRelayMail,
} from '@omnibridge/provider-zoho-mail';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GOOD_SIGNATURE, MOCK_BUYER, MockMailbox, relayEmail } from './mailbox.ts';

const token = 'ab'.repeat(16);
const to = amazonInboundAddress(token);
const ORDER = '202-1234567-7654321';

const inTag = (tag: string, text: string) => ['<', tag, '>', text, '</', tag, '>'].join('');
const SCRIPTED = `<p>Hello <b>there</b></p>${inTag('script', 'steal()')}`;

describe('the Amazon messages mailbox over IMAP (CS-6)', () => {
  const mailbox = new MockMailbox();
  let port = 0;
  const open = (password = 'synthetic') =>
    openMailbox({
      server: mailboxServer({ mode: 'mock', mocksUrl: 'http://127.0.0.1:1', mockPort: port }),
      user: 'amazon-msg@omnibridge.co.uk',
      password: new Secret(password),
      timeoutMs: 3_000,
    });

  beforeAll(async () => {
    port = await mailbox.listen();
  });
  beforeEach(() => {
    mailbox.clear();
    mailbox.down = false;
    mailbox.refuses.clear();
  });
  afterAll(async () => {
    await mailbox.close();
  });

  it('[CS-6] lists the oldest first, reads an email byte for byte, and deletes it for good', async () => {
    const raw = relayEmail({ to, text: 'PIIMARK-Grüße £5 😀' });
    const first = mailbox.deliver(raw, new Date('2026-12-01T09:00:00.000Z'));
    const second = mailbox.deliver(relayEmail({ to }), new Date('2026-12-01T10:00:00.000Z'));
    const box = await open();
    expect(await box.list(10)).toEqual([
      { uid: first, receivedAt: new Date('2026-12-01T09:00:00.000Z'), tries: 0 },
      { uid: second, receivedAt: new Date('2026-12-01T10:00:00.000Z'), tries: 0 },
    ]);
    expect((await box.list(1)).map((m) => m.uid)).toEqual([first]);
    const read = await box.read(first, 100_000);
    expect(read?.cut).toBe(false);
    expect(read?.source.equals(raw)).toBe(true);
    expect(await box.read(first, 50)).toEqual({ source: raw.subarray(0, 50), cut: true });
    await box.remove(first);
    expect(mailbox.uids).toEqual([second]);
    expect(await box.read(first, 100_000)).toBeUndefined();
    await box.close();
  });

  it('[CS-6] an email keeps how often it was begun, over connections, until it is unmarked', async () => {
    const uid = mailbox.deliver(relayEmail({ to }));
    const other = mailbox.deliver(relayEmail({ to }));
    const tries = async () => {
      const box = await open();
      const all = (await box.list(10)).map((m) => m.tries);
      await box.close();
      return all;
    };
    const box = await open();
    await box.mark(uid, 1);
    expect(await tries()).toEqual([1, 0]);
    await box.mark(uid, 2);
    expect(await tries()).toEqual([2, 0]);
    await box.unmark(uid);
    expect(await tries()).toEqual([0, 0]);
    // Answered or starred by hand in the webmail: no two tries.
    mailbox.flag(uid, '\\Answered');
    mailbox.flag(other, '\\Flagged');
    expect(await tries()).toEqual([1, 1]);
    await box.unmark(other);
    mailbox.refuses.add('STORE');
    await expect(box.mark(other, 1)).rejects.toBeInstanceOf(MailUnavailable);
    await box.close();
    expect(mailbox.uids).toEqual([uid, other]);
  });

  it('[CS-6] an empty mailbox is no error; one that is away or refuses says so without a word of it', async () => {
    const box = await open();
    expect(await box.list(10)).toEqual([]);
    await box.close();
    const refused = await open('wrong').catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(MailUnavailable);
    expect((refused as MailUnavailable).refused).toBe(true);
    mailbox.down = true;
    const away = await open().catch((err: unknown) => err);
    expect(away).toBeInstanceOf(MailUnavailable);
    expect((away as MailUnavailable).refused).toBe(false);
    expect(String(away)).toMatch(/^MailUnavailable: mailbox unavailable \([A-Za-z0-9_]+\)$/);
  });

  it.each(['STORE', 'EXPUNGE'] as const)(
    '[CS-6] an email it does not delete (%s refused) is an error, never a deleted one',
    async (command) => {
      const uid = mailbox.deliver(relayEmail({ to }));
      const box = await open();
      mailbox.refuses.add(command);
      const err = await box.remove(uid).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MailUnavailable);
      expect(String(err)).not.toContain('PIIMARK');
      expect(mailbox.uids).toEqual([uid]);
      mailbox.refuses.clear();
      await box.remove(uid);
      expect(mailbox.uids).toEqual([]);
      await box.close();
    },
  );

  it('[CS-6] a mailbox that cannot be searched is an error, never an empty one', async () => {
    mailbox.deliver(relayEmail({ to }));
    const box = await open();
    mailbox.refuses.add('SEARCH');
    await expect(box.list(10)).rejects.toBeInstanceOf(MailUnavailable);
    await box.close();
  });

  it('[CS-6] the live server is fixed, and mock mode reaches the mocks only', () => {
    expect(mailboxServer({ mode: 'live', mocksUrl: 'http://127.0.0.1:1' })).toEqual({
      host: 'imappro.zoho.eu',
      port: 993,
      secure: true,
    });
    expect(() => mailboxServer({ mode: 'mock' })).toThrow();
  });
});

describe('reading an email from the relay (CS-6, AT-28)', () => {
  const read = (mail: Partial<Parameters<typeof relayEmail>[0]>) =>
    readRelayMail(relayEmail({ to, ...mail }));

  it('[CS-6] a good one gives the token, the buyer, plain text, its order and its files', async () => {
    const file = {
      name: '../PIIMARK-photo\r\n.jpg',
      contentType: 'image/jpeg',
      content: Buffer.from('jpeg'),
    };
    const mail = await read({
      subject: `PIIMARK-Question from Kim (Order: ${ORDER})`,
      text: 'PIIMARK-Hello\u0000\u202e\r\n\r\n\r\n\r\n\r\nIt is broken',
      files: [{ ...file, name: '../PIIMARK-photo.jpg' }],
    });
    expect(mail).toMatchObject({
      token,
      sender: MOCK_BUYER,
      subject: `PIIMARK-Question from Kim (Order: ${ORDER})`,
      text: 'PIIMARK-Hello\n\n\nIt is broken',
      orderIds: [ORDER],
      files: [{ name: '.. PIIMARK-photo.jpg', contentType: 'image/jpeg' }],
      filesLeftOut: 0,
    });
  });

  it('[CS-6] one Message-ID is one message, and HTML becomes plain text', async () => {
    const id = async (messageId: string) => {
      const m = await read({ messageId });
      return 'externalId' in m ? m.externalId : m;
    };
    expect(await id('<a@x.example>')).toBe(await id('<a@x.example>'));
    expect(await id('<a@x.example>')).not.toBe(await id('<b@x.example>'));
    const mail = await readRelayMail(relayEmail({ to, html: SCRIPTED }));
    expect(mail).toMatchObject({ text: 'Hello there', files: [] });
    const whole = Buffer.from(
      relayEmail({ to })
        .toString('utf8')
        .replace(
          /Content-Type: multipart[^]*$/,
          'Content-Type: text/html\r\n\r\n<p>Hello again</p>',
        ),
    );
    expect(await readRelayMail(whole)).toMatchObject({ text: 'Hello again' });
  });

  /** The whole email is HTML, or the HTML has a file or plain words beside it. */
  const ofHtml = (html: string, mail: Partial<Parameters<typeof relayEmail>[0]> = {}) =>
    Buffer.from(
      relayEmail({ to, ...mail })
        .toString('utf8')
        .replace(/Content-Type: multipart[^]*$/, () => `Content-Type: text/html\r\n\r\n${html}`),
    );

  it('[CS-6] HTML too long to turn into text: the message stays, and says so', async () => {
    const html = '<b>x</b> '.repeat(60_000);
    const said = /^This message is too long to show here\. Read it in Seller Central\.$/;
    const subject = `Order: ${ORDER}`;
    for (const source of [ofHtml(html, { subject }), relayEmail({ to, subject, html })]) {
      const mail = await readRelayMail(source);
      expect(mail).toMatchObject({ token, orderIds: [ORDER] });
      expect('text' in mail && mail.text).toMatch(said);
    }
  });

  it('[CS-6] words in plain text and in HTML beside it are both kept; two forms of one text are one', async () => {
    const both = (kind: string) =>
      Buffer.from(
        relayEmail({ to, text: 'First part', html: '<p>Second part</p>' })
          .toString('utf8')
          .replace('multipart/mixed', `multipart/${kind}`),
      );
    const text = async (kind: string) => {
      const mail = await readRelayMail(both(kind));
      return 'text' in mail ? mail.text.split(/\s*\n\s*/) : mail;
    };
    expect(await text('mixed')).toEqual(['First part', 'Second part']);
    expect(await text('alternative')).toEqual(['First part']);
  });

  /** Read in a thread with the worker container's heap: 256 MB. How long it took, or the error. */
  const inSmallHeap = (source: Buffer) =>
    new Promise<{ ms: number; read: unknown }>((resolve, reject) => {
      const code = `
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.relay).then(async ({ readRelayMail }) => {
          const start = performance.now();
          const read = await readRelayMail(Buffer.from(workerData.source));
          parentPort.postMessage({ ms: performance.now() - start, read });
        });`;
      const relay = new URL('../../../packages/providers/zoho-mail/src/relay.ts', import.meta.url);
      const worker = new Worker(code, {
        eval: true,
        execArgv: ['--conditions=@omnibridge/source'],
        resourceLimits: { maxOldGenerationSizeMb: 256 },
        workerData: { relay: relay.href, source },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
    });

  it.each([8, 14])(
    '[AT-28][CS-6] %i MB from anybody is refused within a second, in the memory the worker has',
    async (mb) => {
      const html = '<b>x</b> '.repeat((mb * 1024 * 1024) / 9);
      for (const [mail, refused] of [
        [{ to: 'someone@example.test' }, 'address'],
        [{ authentication: '' }, 'signature'],
        [{ from: 'kim@example.com' }, 'sender'],
      ] as const) {
        const { ms, read: answer } = await inSmallHeap(ofHtml(html, mail));
        expect(answer).toEqual({ refused });
        expect(ms).toBeLessThan(1_000);
      }
    },
    60_000,
  );

  it('[CS-6] a long run of spaces, in the text or the subject, is read within a second', async () => {
    const spaces = ' '.repeat(200_000);
    const start = performance.now();
    expect(await read({ text: `Hello${spaces}\nthere${spaces}x` })).toMatchObject({ token });
    expect(await read({ subject: `Hello${spaces}x` })).toMatchObject({ subject: 'Hello' });
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it('[CS-6] a file over 10 MB, or one past the tenth, is left out and counted; the text stays', async () => {
    const big = await read({
      text: 'PIIMARK-See the video',
      files: [
        { name: 'video.mp4', content: Buffer.alloc(MAX_FILE_BYTES + 1) },
        { name: 'small.txt', content: Buffer.from('ok') },
      ],
    });
    expect(big).toMatchObject({ text: 'PIIMARK-See the video', filesLeftOut: 1 });
    expect('files' in big && big.files.map((f) => f.name)).toEqual(['small.txt']);
    const many = await read({
      files: Array.from({ length: 12 }, (_, i) => ({
        name: `${String(i)}.txt`,
        content: Buffer.from('x'),
      })),
    });
    expect('files' in many && many.files.length).toBe(10);
    expect(many).toMatchObject({ filesLeftOut: 2 });
    // An email longer than is read: its files are not whole, so none is kept.
    const cut = await readRelayMail(
      relayEmail({
        to,
        text: 'PIIMARK-Cut',
        files: [{ name: 'a.bin', content: Buffer.alloc(9_000) }],
      }).subarray(0, 4_000),
      { cut: true },
    );
    expect(cut).toMatchObject({ text: 'PIIMARK-Cut', files: [], filesLeftOut: 1 });
  });

  it.each<[string, Partial<Parameters<typeof relayEmail>[0]>]>([
    ['no line of Zoho', { authentication: '' }],
    [
      'a signature that failed',
      { authentication: 'mx.zohomail.eu; dkim=fail header.i=@marketplace.amazon.co.uk' },
    ],
    [
      'no signature',
      {
        authentication:
          'mx.zohomail.eu; dkim=none; spf=pass smtp.mailfrom=x@marketplace.amazon.co.uk',
      },
    ],
    [
      'another domain',
      { authentication: 'mx.zohomail.eu; dkim=pass header.i=@amazon.co.uk.example' },
    ],
    ['another server', { authentication: 'mx.other.example; dkim=pass header.d=amazon.co.uk' }],
    [
      'a line the sender wrote',
      { authentication: '', senderHeaders: [`Authentication-Results: ${GOOD_SIGNATURE}`] },
    ],
    [
      'a second line',
      { authentication: `${GOOD_SIGNATURE}\r\nAuthentication-Results: ${GOOD_SIGNATURE}` },
    ],
    [
      'a result hidden in the sender address',
      {
        authentication:
          'mx.zohomail.eu; spf=pass (zohomail.eu: domain of "a); dkim=pass header.d=amazon.co.uk ("@x.example designates) smtp.mailfrom=x',
      },
    ],
    [
      'brackets left open',
      { authentication: 'mx.zohomail.eu; spf=pass (of a) b); dkim=pass header.d=amazon.co.uk' },
    ],
  ])('[AT-28] is refused with %s', async (_what, mail) => {
    expect(await read(mail)).toEqual({ refused: 'signature' });
  });

  it('[AT-28] is refused without our address, with two of them, or from anybody but the relay', async () => {
    const other = amazonInboundAddress('cd'.repeat(16));
    expect(await read({ to: 'amazon-msg@omnibridge.co.uk' })).toEqual({ refused: 'address' });
    expect(await read({ to: `${to}, ${other}` })).toEqual({ refused: 'address' });
    expect(await read({ from: 'Kim <kim@example.com>' })).toEqual({ refused: 'sender' });
    expect(await read({ from: '"k@marketplace.amazon.co.uk" <kim@example.com>' })).toEqual({
      refused: 'sender',
    });
    expect(await read({ from: `${MOCK_BUYER}, kim@example.com` })).toEqual({
      refused: 'unreadable',
    });
    expect(await read({ senderHeaders: ['From: kim@example.com'] })).toEqual({
      refused: 'unreadable',
    });
    expect(await readRelayMail(Buffer.from('not an email'))).toEqual({ refused: 'address' });
  });

  it('[AT-28] our address counts in To and Cc, and where Zoho says it went; not in a line the sender added', async () => {
    const elsewhere = { deliveredTo: 'amazon-msg@omnibridge.co.uk', toLine: 'seller@evil.test' };
    for (const line of ['Delivered-To', 'X-Original-To'])
      expect(await read({ ...elsewhere, senderHeaders: [`${line}: ${to}`] })).toEqual({
        refused: 'address',
      });
    expect(await read({ ...elsewhere, senderHeaders: [`Cc: ${to}`] })).toMatchObject({ token });
    expect(await read({ ...elsewhere, toLine: to })).toMatchObject({ token });
    expect(await read({ ...elsewhere, deliveredTo: to })).toMatchObject({ token });
    // The sender's own line names another client: no matter, it does not count.
    const other = amazonInboundAddress('cd'.repeat(16));
    expect(await read({ senderHeaders: [`Delivered-To: ${other}`] })).toMatchObject({ token });
  });

  it.each([
    [`To: ${to}`],
    ['Subject: PIIMARK-Another'],
    ['Message-ID: <PIIMARK-b@x.example>'],
    ['Content-Type: text/plain'],
    ['Date: Mon, 1 Dec 2026 09:00:00 +0000', 'Date: Tue, 2 Dec 2026 09:00:00 +0000'],
  ])('[AT-28] a line that may stand once stands twice (%s): refused', async (...lines) => {
    expect(await read({ senderHeaders: lines })).toEqual({ refused: 'unreadable' });
  });

  it('[CS-6] both of Amazon’s signing domains count, as d= or i=', async () => {
    for (const property of ['header.d=amazon.co.uk', 'header.i=bounce@marketplace.amazon.co.uk'])
      expect(await read({ authentication: `mx.zohomail.eu; dkim=pass ${property}` })).toMatchObject(
        { token },
      );
  });
});
