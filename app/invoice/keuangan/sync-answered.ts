import type { LastLiveSync, LiveSyncState } from './lib';

/** Is this the outcome of the sync asked for at requestedAt (bot clock), not of an earlier one? */
export function syncAnswered(requestedAt: number, sync?: LiveSyncState, last?: LastLiveSync | null): boolean {
  if (!sync || !last || sync.pending) return false;
  const startedAt = sync.lastTriggerMs ?? requestedAt; // null: the bot restarted since the click
  return startedAt >= requestedAt && last.at >= startedAt;
}
