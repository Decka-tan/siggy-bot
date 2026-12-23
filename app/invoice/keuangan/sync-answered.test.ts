// node --test app/invoice/keuangan/sync-answered.test.ts  (Node 22.6+ strips the types)
import test from 'node:test';
import assert from 'node:assert/strict';
import { syncAnswered } from './sync-answered.ts';

const state = (pending: boolean, lastTriggerMs: number | null) => ({ pending, pendingReasons: [], lastTriggerMs, lastPollMs: null, agentOnline: true });
const last = (at: number, status: 'ok' | 'error' = 'ok') => ({ at, status, added: 0, message: null });

test('only the outcome of this click ends the wait', () => {
  assert.equal(syncAnswered(1230, state(true, 1200), last(1201)), false); // an earlier DM sync, our click still queued
  assert.equal(syncAnswered(1230, state(false, 1235), last(1201)), false); // the agent is on it
  assert.equal(syncAnswered(1230, state(false, 1235), last(1240, 'error')), true);
  assert.equal(syncAnswered(1230, state(false, 1200), last(1240)), false); // click dropped, an older run reported
  assert.equal(syncAnswered(1230, state(false, null), last(1240)), true); // bot restarted while the agent was busy
  assert.equal(syncAnswered(1230, state(false, null), last(1201)), false);
  assert.equal(syncAnswered(1230, undefined, null), false);
});
