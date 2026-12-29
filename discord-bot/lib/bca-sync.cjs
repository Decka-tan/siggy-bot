/**
 * BCA LIVE SYNC: trigger queue + internal HTTP endpoints for the myBCA agent.
 *
 * The agent (`cli-anything-mybca siggy-agent`) runs on the owner's own PC next
 * to the logged-in myBCA tab. Siggy never reaches into that PC: the agent
 * long-polls `GET /api/finance/sync-poll` (through the web proxy, which checks
 * MYBCA_SYNC_TOKEN) and posts what it read to `POST /api/finance/sync-statement`.
 *
 * A sync may log in to myBCA, and myBCA refuses most automated logins, so only
 * the owner starts one:
 *   dm     - the owner DMs "sync" / "sync bca" (told how it went)
 *   web    - the Sync BCA button on /invoice/keuangan
 * BCA_SYNC_AUTO=1 also syncs whenever money moved:
 *   email        - a new bca@bca.co.id mail was parsed (bca-finance.pollAndNotify)
 *   bayar, proof - a /bayar claim or a transfer proof for one of the owner's bills
 * Requests are coalesced: a burst within DEBOUNCE_MS becomes one trigger, and
 * two triggers are at least COOLDOWN_MS apart so myBCA is not hammered.
 *
 * These endpoints sit behind the bot's INTERNAL_API_TOKEN (x-siggy-token) like
 * the other /api/finance/* routes; vps-server.cjs checks it before calling in.
 */

const DEBOUNCE_MS = 5_000;
const COOLDOWN_MS = 60_000;
const PENDING_MAX_MS = 3 * 60_000; // nobody picked it up: a forgotten click must not log in hours later
const MAX_WAIT_S = 30;
const AGENT_ONLINE_MS = 90_000; // a poll at least this recently = agent is up
const LOGIN_DM_EVERY_MS = 60 * 60 * 1000;
const MAX_STATEMENT_BYTES = 512 * 1024;
const REASONS = new Set(['email', 'bayar', 'proof', 'dm', 'web', 'manual']);
const OWNER_REASONS = new Set(['dm', 'web']);
const autoSync = () => process.env.BCA_SYNC_AUTO === '1';

function createSyncQueue({ debounceMs = DEBOUNCE_MS, cooldownMs = COOLDOWN_MS, maxAgeMs = PENDING_MAX_MS, now = Date.now } = {}) {
  let pending = null; // { reasons: Set, firstAt, lastAt }
  let lastDeliveredAt = 0;
  let lastPollMs = 0;
  let delivered = null; // when the agent got the sync it is working on
  let timer = null;
  const waiters = new Set();

  const dropStale = () => { if (pending && now() - pending.lastAt > maxAgeMs) pending = null; };
  const readyAt = () => (pending ? Math.max(pending.firstAt + debounceMs, lastDeliveredAt + cooldownMs) : Infinity);

  function deliver() {
    const out = { triggered: true, reasons: [...pending.reasons].sort(), requestedAt: pending.firstAt };
    pending = null;
    lastDeliveredAt = now();
    delivered = lastDeliveredAt;
    return out;
  }

  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    dropStale();
    if (!pending) return;
    if (now() >= readyAt() && waiters.size) {
      const out = deliver();
      for (const w of [...waiters]) w.finish(out);
      return;
    }
    if (waiters.size) timer = setTimeout(flush, Math.max(0, readyAt() - now()));
  }

  /** Ask for a sync. Unknown reasons are recorded as "manual". */
  function request(reason = 'manual') {
    const r = REASONS.has(reason) ? reason : 'manual';
    dropStale();
    if (!pending) pending = { reasons: new Set(), firstAt: now() };
    pending.reasons.add(r);
    pending.lastAt = now();
    const reasons = [...pending.reasons].sort();
    flush(); // may hand it to a waiting poll right away
    return pending
      ? { pending: true, delivered: false, reasons, readyInMs: Math.max(0, readyAt() - now()) }
      : { pending: false, delivered: true, reasons, readyInMs: 0 };
  }

  /**
   * Long-poll: resolves with { triggered: true, reasons } as soon as a trigger
   * is ready (immediately if one already is), else { triggered: false } after
   * waitMs. cancel() drops the waiter when the HTTP client goes away.
   */
  function wait(waitMs) {
    lastPollMs = now();
    let w;
    const promise = new Promise((resolve) => {
      w = {
        done: false,
        finish(v) {
          if (w.done) return;
          w.done = true;
          clearTimeout(w.t);
          waiters.delete(w);
          lastPollMs = now();
          resolve(v);
        },
      };
      w.t = setTimeout(() => w.finish({ triggered: false }), Math.max(0, waitMs));
      waiters.add(w);
      flush();
    });
    return { promise, cancel: () => w.finish({ triggered: false, cancelled: true }) };
  }

  /** When the sync that just reported back was handed out; null when this queue didn't (the bot restarted since). */
  function takeDelivered() {
    const out = delivered;
    delivered = null;
    return out;
  }

  function status(nowMs = now()) {
    dropStale();
    return {
      pending: !!pending,
      pendingReasons: pending ? [...pending.reasons].sort() : [],
      lastTriggerMs: lastDeliveredAt || null,
      lastPollMs: lastPollMs || null,
      agentOnline: waiters.size > 0 || (lastPollMs > 0 && nowMs - lastPollMs < AGENT_ONLINE_MS),
    };
  }

  function reset() {
    for (const w of [...waiters]) w.finish({ triggered: false, cancelled: true });
    if (timer) clearTimeout(timer);
    timer = null; pending = null; lastDeliveredAt = 0; lastPollMs = 0; delivered = null;
  }

  return { request, wait, status, takeDelivered, reset, _waiters: waiters };
}

const queue = createSyncQueue();

/** Everything outside the HTTP handler asks through here. null = not allowed to start a sync. */
const request = (reason) => (OWNER_REASONS.has(reason) || autoSync() ? queue.request(reason) : null);

/** Payment flows call this; only the BCA owner's own bills are worth a sync. */
function requestForCreator(creatorId, reason) {
  const owner = process.env.BCA_OWNER_ID;
  if (!owner || String(creatorId || '') !== String(owner)) return null;
  return request(reason);
}

// ============ HTTP (called by vps-server.cjs after the x-siggy-token check) ============

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('bad json'), { code: 400 })); }
    });
    req.on('error', reject);
  });
}

/**
 * Handle /api/finance/sync-*. Returns false when the path is not one of ours.
 * deps: { finance (bca-finance.cjs), notifyOwner(text) -> Promise, notifyNewRows?(card), queue?, now? }
 */
function createHandler(deps) {
  const q = deps.queue || queue;
  const now = deps.now || Date.now;
  let lastLoginDmAt = 0;

  return function handle(req, res, url) {
    const reply = (code, obj) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const finance = deps.finance;

    if (url.pathname === '/api/finance/sync-poll' && req.method === 'GET') {
      const raw = Number(url.searchParams.get('wait'));
      const waitS = Number.isFinite(raw) ? Math.min(MAX_WAIT_S, Math.max(0, raw)) : 25;
      const w = q.wait(waitS * 1000);
      // `close` on the response fires once the client is gone; finish() is a
      // no-op when the waiter already answered.
      res.on('close', () => w.cancel());
      w.promise.then((v) => { if (!v.cancelled) reply(200, { triggered: v.triggered, reasons: v.reasons || [] }); });
      return true;
    }

    if (url.pathname === '/api/finance/sync-trigger' && req.method === 'POST') {
      readJson(req, 4 * 1024).then((body) => {
        if (!finance.isOwner(body.viewer)) return reply(403, { error: 'forbidden' });
        const requestedAt = now();
        const r = q.request('web');
        return reply(202, { ok: true, requestedAt, ...r, agentOnline: q.status().agentOnline });
      }).catch((e) => reply(e.code || 400, { error: 'bad request' }));
      return true;
    }

    // One-off maintenance, internal token only: fill categories on old rows
    // (manual ones untouched). Answers aggregate counts, never names or amounts.
    if (url.pathname === '/api/finance/categorize-backfill' && req.method === 'POST') {
      readJson(req, 4 * 1024).then(async (body) => {
        if (!finance.enabled()) return reply(503, { error: 'finance tracker off' });
        return reply(200, await finance.backfillCategories({ ai: body.ai !== false }));
      }).catch((e) => { console.error('[BCA categorize] backfill failed:', e.message); reply(500, { error: 'internal' }); });
      return true;
    }

    // Re-send suggestion embeds for credits since a date (e.g. after old plain
    // DMs were deleted). Credits that already have a suggestion are skipped.
    if (url.pathname === '/api/finance/resend-suggestions' && req.method === 'POST') {
      readJson(req, 4 * 1024).then(async (body) => {
        if (!finance.enabled()) return reply(503, { error: 'finance tracker off' });
        const since = typeof body.since === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.since) ? body.since : null;
        if (!since) return reply(400, { error: 'since must be YYYY-MM-DD' });
        const ledger = finance.loadLedger();
        const done = new Set(Object.values(ledger.suggestions || {}).map((x) => x.credit && x.credit.id).filter(Boolean));
        const deposited = finance.depositedRows();
        const credits = finance.liveView(ledger).filter((r) => r.dir === 'in' && r.day >= since && !done.has(r.id) && !deposited(r));
        const days = Math.ceil((now() - Date.parse(`${since}T00:00:00+07:00`)) / 86400e3) + 1;
        const found = finance.suggestBillMatches(credits, undefined, { nowMs: now(), maxAgeDays: Math.max(1, days) });
        const suggest = deps.suggest || require('./bca-suggest.cjs');
        let sent = 0;
        for (const s of found) {
          try { await deps.notifyOwner(suggest.suggestionMessage(finance, s, now())); sent++; }
          catch (e) { console.error('[BCA sync] resend DM failed:', e.message); }
        }
        return reply(200, { ok: true, credits: credits.length, matched: found.length, sent });
      }).catch((e) => { console.error('[BCA sync] resend failed:', e.message); reply(500, { error: 'internal' }); });
      return true;
    }

    if (url.pathname === '/api/finance/sync-statement' && req.method === 'POST') {
      readJson(req, MAX_STATEMENT_BYTES).then(async (body) => {
        if (!finance.enabled()) return reply(503, { error: 'finance tracker off' });
        const status = body && body.status;
        if (!finance.isValidSyncStatus(status)) return reply(400, { error: 'bad status' });
        // The web page shows the outcome itself; a DM "sync" needs an answer.
        // Any run that started after he asked answers him. If the DM fails, bca-nudges.cjs still tells him.
        const ranAt = q.takeDelivered();
        const { syncAsk } = finance.loadLedger();
        const askedByDm = !!syncAsk && (ranAt === null || ranAt >= syncAsk);
        const answered = () => { if (askedByDm) finance._updateLedger((l) => { if (l.syncAsk === syncAsk) l.syncAsk = null; }); };
        const answer = async (text) => {
          if (askedByDm) await deps.notifyOwner(text).then(answered, (e) => console.error('[BCA sync] result DM failed:', e.message));
        };

        if (status !== 'ok') {
          const last = finance.recordLiveSyncStatus(status, body.message, now());
          if (status === 'error') await answer(`❌ Sync BCA gagal. ${finance.syncProblem(last, now())}`);
          let notified = false;
          if (status === 'login_required' && (askedByDm || now() - lastLoginDmAt >= LOGIN_DM_EVERY_MS)) {
            lastLoginDmAt = now();
            notified = true;
            await deps.notifyOwner('🔐 myBCA di PC agent belum login, jadi Siggy gak bisa baca mutasi. Login manual di tab myBCA Chrome, terus DM `sync`.')
              .then(answered).catch((e) => { console.error('[BCA sync] login DM failed:', e.message); notified = false; });
          }
          return reply(200, { ok: true, status, notified });
        }

        const result = finance.ingestLiveStatement(body, { nowMs: now() });
        if (result.error) {
          const last = finance.recordLiveSyncStatus('error', `unreadable statement: ${result.error}`, now());
          await answer(`❌ Sync BCA gagal. ${finance.syncProblem(last, now())}`);
          return reply(422, { error: result.error });
        }
        // Money that a proof already settled a bill for is spent: without this the
        // same Rp16.000 would also settle that friend's next Rp16.000 bill.
        const proofs = deps.proofs || require('./proof-settle.cjs');
        let checked = { usedIds: new Set(), messages: [] };
        try { checked = proofs.reconcile(finance, now()); } catch (e) { console.error('[BCA sync] proof check failed:', e.message); }
        for (const msg of checked.messages) {
          await deps.notifyOwner(msg).catch((e) => console.error('[BCA sync] proof check DM failed:', e.message));
        }
        const deposited = finance.depositedRows();
        const suggestions = finance.suggestBillMatches(result.added.filter((r) => r.dir === 'in' && !checked.usedIds.has(r.id) && !deposited(r)), undefined, { nowMs: now() });
        // One embed per match, with Lunasi/Abaikan buttons (lib/bca-suggest.cjs).
        const suggest = deps.suggest || require('./bca-suggest.cjs');
        for (const s of suggestions) {
          // A single sure match is settled right away (payment-gateway style) and the owner is told;
          // anything else stays a suggestion with Lunasi/Abaikan buttons.
          const msg = deps.guildOf
            ? await suggest.autoSettle({ ...suggest.defaultDeps(), ...(deps.settleDeps || {}), finance }, s, now(), deps.guildOf)
            : suggest.suggestionMessage(finance, s, now());
          await deps.notifyOwner(msg).catch((e) => console.error('[BCA sync] suggestion DM failed:', e.message));
        }
        // Digest of everything new (optional dep: tests and other callers stay silent).
        if (deps.notifyNewRows && result.added.length) {
          const covered = new Set(suggestions.map((s) => s.credit));
          const digest = finance.liveDigest(result.added, { skip: covered, nowMs: now() });
          if (digest) await deps.notifyNewRows(digest).catch((e) => console.error('[BCA sync] digest DM failed:', e.message));
        }
        await answer(`✅ Sync BCA beres, ${result.added.length ? `${result.added.length} transaksi baru` : 'gak ada transaksi baru'}.`);
        console.log(`[BCA sync] ${result.added.length} new of ${result.total} rows${result.invalid ? `, ${result.invalid} unreadable` : ''}`);
        return reply(200, { ok: true, added: result.added.length, total: result.total, invalid: result.invalid, has_balance: !!result.hasBalance, suggestions: suggestions.length });
      }).catch((e) => {
        if (e.code) return reply(e.code, { error: e.code === 413 ? 'too large' : 'bad request' });
        console.error('[BCA sync] statement failed:', e.message);
        return reply(500, { error: 'internal' });
      });
      return true;
    }

    return false;
  };
}

module.exports = {
  createSyncQueue, createHandler, requestForCreator, readJson,
  request, autoSync,
  status: (nowMs) => queue.status(nowMs),
  queue,
  DEBOUNCE_MS, COOLDOWN_MS,
};
