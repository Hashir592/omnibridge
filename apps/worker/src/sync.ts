import type { Logger } from '@omnibridge/logger';
import {
  AuthFailed,
  EgressRefused,
  GovernorHeld,
  ProviderParserError,
  runIncrementalSync,
  type SyncPorts,
  type SyncResult,
  type SyncStream,
} from '@omnibridge/provider-kit';
import type { ChannelOrder } from '@omnibridge/provider-kit';
import { PermanentJobError, type PhasedHandler, type SyncStreamName } from '@omnibridge/queue';

type Payload = { stream: SyncStreamName };

/** What a poll did; `waiting`: the governor held its first call, so nothing was read. */
export type SyncPollResult = SyncResult | { skipped: 'waiting' };

/** Builds a stream when a job needs it: app secrets (client ids) are read then, not at boot. */
export type StreamFactory = () => Promise<SyncStream<ChannelOrder>>;

/**
 * sync.poll (T-0701: INT-1, INT-2, INT-5, INT-8). The whole poll runs in `prepare`, in short
 * transactions of its own and never one across a provider call (invariant 3); `commit` only hands
 * back the counts. A parser failure, a refused host or a refused token ends the job at once: no
 * retry can mend it, and the job waits in the dead-letter queue for a redrive after the fix.
 */
export function syncPollHandler(deps: {
  ports: SyncPorts;
  streams: Readonly<Partial<Record<SyncStreamName, StreamFactory>>>;
  logger: Logger;
}): PhasedHandler<Payload, SyncPollResult> {
  return {
    prepare: async (job) => {
      const channelAccountId = job.envelope.channel_account_id;
      if (channelAccountId === undefined) throw new PermanentJobError('sync.no_account');
      const factory = deps.streams[job.payload.stream];
      if (factory === undefined) throw new PermanentJobError('sync.no_stream');
      const stream = await factory();
      try {
        return await runIncrementalSync(deps.ports, stream, {
          workspaceId: job.envelope.workspace_id,
          channelAccountId,
        });
      } catch (err) {
        // AMZ-9: Amazon's orders are polled every 2 minutes, more often than its bucket refills,
        // so a held poll is normal and not retried: the next one reads from the same cursor.
        if (err instanceof GovernorHeld && stream.provider === 'amazon') {
          return { skipped: 'waiting' as const };
        }
        if (err instanceof ProviderParserError) {
          // INT-5: provider, parser, version and field path; never a value.
          deps.logger.error(
            {
              event: 'provider.parser_failed',
              workspaceId: job.envelope.workspace_id,
              channelAccountId,
              provider: err.provider,
              parser: err.parser,
              parserVersion: err.version,
              fieldPath: err.path,
            },
            'provider answer failed its parser',
          );
          throw new PermanentJobError('provider.parser_failed');
        }
        if (err instanceof EgressRefused) throw new PermanentJobError('provider.egress_refused');
        // Retrying a refused token spends provider calls and mends nothing: the failure is
        // recorded (AMZ-12) and the next scheduled poll tries again once.
        if (err instanceof AuthFailed) throw new PermanentJobError('provider.auth_failed');
        throw err;
      }
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}
