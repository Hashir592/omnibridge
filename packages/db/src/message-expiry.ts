import { messageTextExpiry } from '@omnibridge/core';

/** A conversation's vault records by the time their text goes (CS-2, CS-6, ADR-110). */
export function expiryGroups(
  messages: readonly { piiRef: string; writtenAt: Date }[],
  lastMessageAt: Date,
): { piiRefs: string[]; deleteAfter: Date }[] {
  const byTime = new Map<number, string[]>();
  for (const m of messages) {
    const at = messageTextExpiry(m.writtenAt, lastMessageAt).getTime();
    byTime.set(at, [...(byTime.get(at) ?? []), m.piiRef]);
  }
  return [...byTime].map(([at, piiRefs]) => ({ piiRefs, deleteAfter: new Date(at) }));
}
