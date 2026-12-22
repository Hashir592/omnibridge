import type { TenantContext } from '@omnibridge/core';
import type { AmazonReviewRepository } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import type { AmazonAdapter } from '@omnibridge/provider-amazon';
import type { SyncPorts } from '@omnibridge/provider-kit';
import type { PhasedHandler } from '@omnibridge/queue';

export type AmazonReviewResult =
  | { skipped: 'disconnected' }
  | { held: 'maintenance' | 'kill_switch' }
  | { sent: number; notEligible: number; refused: number };

export interface AmazonReviewDeps {
  ports: Omit<SyncPorts, 'cursors'>;
  adapter: () => Promise<Pick<AmazonAdapter, 'authenticate' | 'mayAskForReview' | 'askForReview'>>;
  reviews: Pick<AmazonReviewRepository, 'next' | 'looked' | 'claim' | 'refused' | 'sent'>;
  /** The maintenance and kill switches, read just before each request (SAFE-2, SAFE-3). */
  gate(
    ctx: TenantContext,
    channelAccountId: string,
  ): Promise<{ maintenance: boolean; paused: boolean }>;
  logger: Logger;
}

export function amazonReviewHandler(
  deps: AmazonReviewDeps,
): PhasedHandler<Record<string, never>, AmazonReviewResult> {
  return {
    prepare: () => {
      deps.logger.debug('not built yet');
      return Promise.resolve({ sent: 0, notEligible: 0, refused: 0 });
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}
