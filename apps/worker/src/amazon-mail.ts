import type { Notifier, TenantRunner } from '@omnibridge/core';
import type { AmazonInboxRepository } from '@omnibridge/db';
import type { ClamdOptions } from '@omnibridge/files';
import type { Logger } from '@omnibridge/logger';
import type { SyncPorts } from '@omnibridge/provider-kit';
import type { Mailbox, MailRefusal } from '@omnibridge/provider-zoho-mail';
import type { JobQueue } from '@omnibridge/queue';
import type { VaultClient } from '@omnibridge/vault-client';

export type AmazonMailRefusal =
  MailRefusal | 'unknown_address' | 'disconnected' | 'other_order' | 'too_old' | 'given_up';

export interface AmazonMailRun {
  stored: number;
  /** Here already: an earlier run stored it and could not delete the email. */
  known: number;
  /** Left in the mailbox: its order may still come in. */
  waiting: number;
  failed: number;
  refused: Partial<Record<AmazonMailRefusal, number>>;
}

export interface AmazonMailDeps {
  mailbox: () => Promise<Mailbox>;
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  /** Gated: an account not confirmed, or whose data is deleted, reads as disconnected. */
  accounts: SyncPorts['accounts'];
  inbox: AmazonInboxRepository;
  vault: Pick<VaultClient, 'ingest' | 'sameSender' | 'storeMessageFile' | 'setExpiry'>;
  clamd: ClamdOptions;
  notifier: Pick<Notifier, 'raise'>;
  queue: Pick<JobQueue, 'send'>;
  logger: Logger;
  now?: () => Date;
  /** Emails one run takes in. */
  perRun?: number;
}

export const readAmazonMailbox: (deps: AmazonMailDeps) => Promise<AmazonMailRun> = () =>
  Promise.resolve({ stored: 0, known: 0, waiting: 0, failed: 0, refused: {} });
