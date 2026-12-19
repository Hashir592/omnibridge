import type { AmazonAccountRepository } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import type { AmazonAdapter } from '@omnibridge/provider-amazon';
import type { SyncPorts } from '@omnibridge/provider-kit';
import type { JobQueue, PhasedHandler } from '@omnibridge/queue';

export type FirstCallResult =
  | { skipped: 'disconnected' | 'checked' }
  | { checked: 'confirmed' | 'no_uk_marketplace' | 'seller_mismatch' };

/** amazon.first_call (AMZ-6, AMZ-7): not built yet. */
export function amazonFirstCallHandler(deps: {
  ports: Omit<SyncPorts, 'cursors'>;
  amazon: Pick<AmazonAccountRepository, 'get' | 'confirm' | 'refuseSeller'>;
  credentials: {
    removeAll(ctx: Parameters<AmazonAccountRepository['get']>[0], id: string): Promise<number>;
  };
  adapter: () => Promise<Pick<AmazonAdapter, 'authenticate' | 'sellsInUk' | 'isSeller'>>;
  queue: Pick<JobQueue, 'send'>;
  logger: Logger;
}): PhasedHandler<Record<string, never>, FirstCallResult> {
  throw new Error(`not built: ${Object.keys(deps).join(', ')}`);
}

/** An Amazon account the first call has not confirmed reads as disconnected: not built yet. */
export function gateAmazonAccounts(
  accounts: SyncPorts['accounts'],
  amazon: Pick<AmazonAccountRepository, 'get'>,
): SyncPorts['accounts'] {
  throw new Error(`not built: ${typeof accounts.get} ${typeof amazon.get}`);
}
