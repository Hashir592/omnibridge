import { createLogger } from '@omnibridge/logger';
import { MockMailbox, relayEmail, type MockRelayEmail } from './mailbox.ts';
import { buildMockServer } from './server.ts';

const app = buildMockServer(createLogger({ service: 'provider-mocks', version: '0.0.0-dev' }));
// The mailbox Amazon's buyer messages come to (CS-6), and the way to put one in it by hand.
const mailbox = new MockMailbox();
await mailbox.listen(Number(process.env.IMAP_PORT ?? '1143'), '0.0.0.0');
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
  () => void Promise.all([app.close(), mailbox.close()]).then(() => process.exit(0)),
);
