import type { Provider } from '@omnibridge/core';

/** One provider call, as a governor sees it. */
export interface CallInput {
  workspaceId: string;
  channelAccountId: string;
  provider: Provider;
  api: string;
  urgent: boolean;
}

/**
 * The rate governors behind one interface (INT-2, RL-1 to RL-4): `admit` before a call is sent
 * (Amazon bucket, eBay budget), `run` around it (Amazon's 429 backoff, the carrier and website
 * concurrency cap). The worker builds it from the separate governor packages (RL-3).
 */
export interface ProviderGovernor {
  admit(
    input: CallInput,
  ): Promise<{ ok: true; usageRecorded: boolean } | { ok: false; retryAt: Date }>;
  /**
   * `beforeRetry` is the caller's admit for one more call: a governor that sends the call again
   * (Amazon's 429 backoff) awaits it before each retry, so every retry takes its own token and is
   * counted (RL-1, RL-5). When it throws (the bucket is empty), no retry is sent.
   */
  run<T>(input: CallInput, fn: () => Promise<T>, options?: RunOptions): Promise<T>;
}

export interface RunOptions {
  beforeRetry?: () => Promise<void>;
}

/** Lets every call through: for tests of the path alone. */
export const passThroughGovernor: ProviderGovernor = {
  admit: () => Promise.resolve({ ok: true, usageRecorded: false }),
  run: (_input, fn) => fn(),
};
