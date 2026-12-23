import { createLogger } from '@omnibridge/logger';
import { MockMailbox, relayEmail, type MockRelayEmail } from './mailbox.ts';
import { MockOutbox } from './outbox.ts';
import { buildMockServer } from './server.ts';

const app = buildMockServer(createLogger({ service: 'provider-mocks', version: '0.0.0-dev' }));
// The mailbox Amazon's buyer messages come to (CS-6), and the way to put one in it by hand.
const mailbox = new MockMailbox();
await mailbox.listen(Number(process.env.IMAP_PORT ?? '1143'), '0.0.0.0');
// Its sending side: a test email to one of our own addresses comes back in, as it would at Zoho; a
// reply goes nowhere, and can be looked at.
const outbox = new MockOutbox();
outbox.onSent = (mail) => {
  if (mail.to.some((to) => to.startsWith('amazon-msg+'))) mailbox.deliver(Buffer.from(mail.raw));
};
await outbox.listen(Number(process.env.SMTP_PORT ?? '1587'), '0.0.0.0');
app.get('/_mock/amazon/replies', () => ({ replies: outbox.sent.slice(-50) }));
type MailByHand = Omit<MockRelayEmail, 'files'> & {
  files?: { name: string; contentType?: string; contentBase64: string }[];
};
app.post<{ Body: MailByHand }>('/_mock/amazon/mail', (request, reply) => {
  const { files = [], ...mail } = request.body;
  mailbox.deliver(
    relayEmail({
      ...mail,
      files: files.map(({ contentBase64, ...f }) => ({
        ...f,
        content: Buffer.from(contentBase64, 'base64'),
      })),
    }),
  );
  return reply.code(204).send();
});
await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT ?? '8080') });

process.once(
  'SIGTERM',
  () =>
    void Promise.all([app.close(), mailbox.close(), outbox.close()]).then(() => process.exit(0)),
);
