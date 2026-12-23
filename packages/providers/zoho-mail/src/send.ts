import type { ProviderMode } from '@omnibridge/core';
import type { Secret } from '@omnibridge/crypto';
import type { MailServer } from './mailbox.ts';

export interface Outgoing {
  server: MailServer;
  password: Secret;
  timeoutMs?: number;
}

const notBuilt = () => Promise.reject(new Error('not built'));

export const sendingServer: (options: {
  mode: ProviderMode;
  mocksUrl?: string | undefined;
  mockPort?: number;
}) => MailServer = () => {
  throw new Error('not built');
};

export const sendBuyerReply: (
  via: Outgoing,
  reply: { id: string; to: string; subject: string; text: string },
) => Promise<void> = notBuilt;

export const sendAddressTest: (
  via: Outgoing,
  test: { id: string; token: string },
) => Promise<void> = notBuilt;
