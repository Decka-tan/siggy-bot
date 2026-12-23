// node --test lib/mybca-sync-proxy.test.ts  (Node 22.6+ strips the types)
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBearer, proxyNotif, proxySyncPoll, proxySyncStatement } from './mybca-sync-proxy.ts';

const TOKEN = 'test-sync-token-0123456789abcdef';
const calls: { url: string; init: any }[] = [];
const fakeFetch = (async (url: string, init: any) => {
  calls.push({ url, init });
  if (url.includes('sync-poll')) return new Response(JSON.stringify({ triggered: true, reasons: ['dm'] }), { status: 200 });
  return new Response(JSON.stringify({ ok: true, added: 2 }), { status: 200 });
}) as unknown as typeof fetch;
const deps = (over: Record<string, unknown> = {}) => ({ syncToken: TOKEN, botToken: 'internal-test', botUrl: (p: string) => `http://bot.test${p}`, fetch: fakeFetch, ...over });
const req = (path: string, auth?: string, init: RequestInit = {}) =>
  new Request(`https://invoice.test${path}`, { ...init, headers: { ...(auth ? { authorization: auth } : {}), ...(init.headers || {}) } });

test('checkBearer is fail-closed', () => {
  assert.deepEqual(checkBearer(`Bearer ${TOKEN}`, undefined), { ok: false, status: 503 });
  assert.deepEqual(checkBearer(`Bearer ${TOKEN}`, ''), { ok: false, status: 503 });
  assert.deepEqual(checkBearer('Bearer short', 'short'), { ok: false, status: 503 }); // too short to be a real token
  assert.deepEqual(checkBearer(null, TOKEN), { ok: false, status: 401 });
  assert.deepEqual(checkBearer(`Basic ${TOKEN}`, TOKEN), { ok: false, status: 401 });
  assert.deepEqual(checkBearer(`Bearer ${TOKEN}x`, TOKEN), { ok: false, status: 401 });
  assert.deepEqual(checkBearer(`Bearer ${TOKEN}`, TOKEN), { ok: true });
});

test('sync-poll: no server token = 503, wrong token = 401, nothing forwarded', async () => {
  calls.length = 0;
  assert.equal((await proxySyncPoll(req('/api/finance/sync-poll', `Bearer ${TOKEN}`), deps({ syncToken: '' }))).status, 503);
  assert.equal((await proxySyncPoll(req('/api/finance/sync-poll', 'Bearer wrong-token-wrong-token'), deps())).status, 401);
  assert.equal((await proxySyncPoll(req('/api/finance/sync-poll'), deps())).status, 401);
  assert.equal((await proxySyncPoll(req('/api/finance/sync-poll', `Bearer ${TOKEN}`), deps({ botToken: '' }))).status, 503);
  assert.equal(calls.length, 0);
});

test('sync-poll: right token forwards to the bot with x-siggy-token and caps wait', async () => {
  calls.length = 0;
  const res = await proxySyncPoll(req('/api/finance/sync-poll?wait=999', `Bearer ${TOKEN}`), deps());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { triggered: true, reasons: ['dm'] });
  assert.equal(calls[0].url, 'http://bot.test/api/finance/sync-poll?wait=30');
  assert.equal(calls[0].init.headers['x-siggy-token'], 'internal-test');
  assert.equal(JSON.stringify(calls[0].init.headers).includes(TOKEN), false); // the agent token never goes to the bot
});

test('sync-statement: auth, body checks, forward', async () => {
  calls.length = 0;
  const body = JSON.stringify({ status: 'ok', statement: { transactions: [] } });
  assert.equal((await proxySyncStatement(req('/api/finance/sync-statement', undefined, { method: 'POST', body }), deps())).status, 401);
  assert.equal((await proxySyncStatement(req('/api/finance/sync-statement', `Bearer ${TOKEN}`, { method: 'POST', body }), deps({ syncToken: undefined }))).status, 503);
  assert.equal((await proxySyncStatement(req('/api/finance/sync-statement', `Bearer ${TOKEN}`, { method: 'POST', body: '{bad' }), deps())).status, 400);
  assert.equal((await proxySyncStatement(req('/api/finance/sync-statement', `Bearer ${TOKEN}`, { method: 'POST', body: 'x'.repeat(600 * 1024) }), deps())).status, 413);
  assert.equal(calls.length, 0);
  const ok = await proxySyncStatement(req('/api/finance/sync-statement', `Bearer ${TOKEN}`, { method: 'POST', body }), deps());
  assert.equal(ok.status, 200);
  assert.equal(calls[0].init.body, body);
  assert.equal(calls[0].init.headers['x-siggy-token'], 'internal-test');
});

test('bot down = 502, not a crash', async () => {
  const down = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
  assert.equal((await proxySyncPoll(req('/api/finance/sync-poll', `Bearer ${TOKEN}`), deps({ fetch: down }))).status, 502);
});

const CODE = 'A'.repeat(43);
test('notif: only something shaped like a code reaches the bot, which decides', async () => {
  calls.length = 0;
  const post = (auth?: string, body = '{"text":"x"}', over = {}) => proxyNotif(req('/api/finance/notif', auth, { method: 'POST', body }), deps(over));
  assert.equal((await post()).status, 401);
  assert.equal((await post('Bearer short')).status, 401);
  assert.equal((await post(`Bearer ${CODE}`, '{}', { botToken: '' })).status, 503);
  assert.equal((await post(`Bearer ${CODE}`, 'a'.repeat(9000))).status, 413);
  assert.equal(calls.length, 0);
  assert.equal((await post(`Bearer ${CODE}`)).status, 200);
  assert.equal(calls[0].url, 'http://bot.test/api/finance/notif');
  assert.equal(calls[0].init.headers['x-notif-token'], CODE);
  assert.equal(calls[0].init.headers['x-siggy-token'], 'internal-test');
  const denied = (async () => new Response('{"error":"unauthorized"}', { status: 401 })) as unknown as typeof fetch;
  assert.equal((await post(`Bearer ${CODE}`, '{}', { fetch: denied })).status, 401);
});
