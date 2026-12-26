#!/usr/bin/env node
// Splits restic snapshots at a moment, for forget-main-before.sh (T-1904). Oldest first, one line
// each: `old <id> <time>` for those made before it, `keep <id> <time>` for the others. Usage:
//   restic snapshots --json | node infra/backup/snapshots-before.mjs 2027-03-01T14:05:00Z
// Exit 0: done. Exit 2: a bad time or input, or no snapshot would be kept.

import { pathToFileURL } from 'node:url';

/** Throws on bad input, on a moment that is still to come, and when none would be kept. */
export function splitSnapshots(input, moment, now = Date.now()) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(moment ?? '')) {
    throw new Error('expected a UTC time, as 2027-03-01T14:05:00Z');
  }
  const cut = Date.parse(moment);
  if (Number.isNaN(cut)) throw new Error('expected a UTC time, as 2027-03-01T14:05:00Z');
  if (cut > now) throw new Error('that time is still to come');
  // restic prints null, not [], when no snapshot matches.
  const snapshots = input === null ? [] : input;
  if (!Array.isArray(snapshots)) throw new Error('expected a JSON array of snapshots');
  const all = snapshots.map((s) => {
    // restic writes nanoseconds; Date.parse wants at most milliseconds.
    const at = typeof s?.time === 'string' ? Date.parse(s.time.replace(/(\.\d{3})\d+/, '$1')) : NaN;
    if (Number.isNaN(at) || typeof s?.id !== 'string') {
      throw new Error('a snapshot has no valid id or time');
    }
    return { id: s.id, at, old: at < cut };
  });
  if (all.every((s) => s.old)) {
    throw new Error('no backup was made after that time: make one first (infra/backup/main-6h.sh)');
  }
  return all.sort((a, b) => a.at - b.at);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '[]');
    for (const s of splitSnapshots(input, process.argv[2])) {
      const at = new Date(s.at).toISOString();
      process.stdout.write(`${s.old ? 'old' : 'keep'} ${s.id} ${at}\n`);
    }
  } catch (err) {
    process.stderr.write(`snapshots-before: ${err instanceof Error ? err.message : 'failed'}\n`);
    process.exit(2);
  }
}
