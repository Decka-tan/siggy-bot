// Public door for the myBCA agent on the owner's PC:
//   GET  /api/finance/sync-poll?wait=25   long-poll for a sync trigger
//   POST /api/finance/sync-statement      upload what the agent read
//   POST /api/finance/notif               the owner's iPhone, see proxyNotif
// The first two need `Authorization: Bearer <MYBCA_SYNC_TOKEN>`. No token configured on
// the server = the door is shut (503), never open. The bot behind it only
// listens to this container with INTERNAL_API_TOKEN (x-siggy-token).
//
// Kept free of Next and of relative imports so it can be unit-tested with
// plain `node --test` (see lib/mybca-sync-proxy.test.ts).
import { timingSafeEqual, createHash } from 'node:crypto';

export type ProxyDeps = {
  syncToken: string | undefined;      // MYBCA_SYNC_TOKEN
  botUrl: (pathname: string) => string;
  botToken: string | undefined;       // INTERNAL_API_TOKEN
  fetch?: typeof fetch;
};

export const MAX_STATEMENT_BYTES = 512 * 1024;
export const MAX_NOTIF_BYTES = 8 * 1024;
const MAX_WAIT_S = 30;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

/**
 * Constant-time bearer check. Hashing both sides first gives equal-length
 * buffers, so the length of the real token doesn't leak through an early exit.
 */
// Not a discriminated union: tsconfig has strict off, so it wouldn't narrow.
export function checkBearer(header: string | null, expected: string | undefined): { ok: boolean; status?: 401 | 503 } {
  if (!expected || expected.trim().length < 16) return { ok: false, status: 503 };
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header || '');
  if (!m) return { ok: false, status: 401 };
  const a = createHash('sha256').update(m[1]).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b) ? { ok: true } : { ok: false, status: 401 };
}

function gate(req: Request, deps: ProxyDeps): Response | null {
  const auth = checkBearer(req.headers.get('authorization'), deps.syncToken);
  if (!auth.ok) return json(auth.status, { error: auth.status === 503 ? 'sync disabled' : 'unauthorized' });
  if (!deps.botToken) return json(503, { error: 'bot link not configured' });
  return null;
}

export async function proxySyncPoll(req: Request, deps: ProxyDeps): Promise<Response> {
  const denied = gate(req, deps);
  if (denied) return denied;
  const raw = Number(new URL(req.url).searchParams.get('wait'));
  const wait = Number.isFinite(raw) ? Math.min(MAX_WAIT_S, Math.max(0, Math.floor(raw))) : 25;
  const f = deps.fetch || fetch;
  try {
    const res = await f(deps.botUrl(`/api/finance/sync-poll?wait=${wait}`), {
      headers: { 'x-siggy-token': deps.botToken! },
      cache: 'no-store',
      signal: AbortSignal.timeout((wait + 10) * 1000),
    });
    const body = await res.json().catch(() => ({}));
    return json(res.ok ? 200 : 502, res.ok ? { triggered: !!body.triggered, reasons: Array.isArray(body.reasons) ? body.reasons : [] } : { error: 'bot error' });
  } catch {
    return json(502, { error: 'bot unreachable' });
  }
}

export async function proxySyncStatement(req: Request, deps: ProxyDeps): Promise<Response> {
  const denied = gate(req, deps);
  if (denied) return denied;
  const len = Number(req.headers.get('content-length') || 0);
  if (len > MAX_STATEMENT_BYTES) return json(413, { error: 'too large' });
  const text = await req.text();
  if (Buffer.byteLength(text) > MAX_STATEMENT_BYTES) return json(413, { error: 'too large' });
  try { JSON.parse(text); } catch { return json(400, { error: 'bad json' }); }
  const f = deps.fetch || fetch;
  try {
    const res = await f(deps.botUrl('/api/finance/sync-statement'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-siggy-token': deps.botToken! },
      body: text,
      signal: AbortSignal.timeout(20_000),
    });
    return json(res.status, await res.json().catch(() => ({})));
  } catch {
    return json(502, { error: 'bot unreachable' });
  }
}

/** Body text, or null as soon as it grows past the limit (content-length can lie or be missing). */
async function readCapped(req: Request, limit: number): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A myBCA notification from the owner's iPhone. The bot hands out this token
 * (DM "notif iphone") and keeps its hash, so it is passed on, not checked here;
 * anything that doesn't look like one is turned away without waking the bot.
 */
export async function proxyNotif(req: Request, deps: Omit<ProxyDeps, 'syncToken'>): Promise<Response> {
  const token = /^Bearer\s+([A-Za-z0-9_-]{43})\s*$/i.exec(req.headers.get('authorization') || '')?.[1];
  if (!token) return json(401, { error: 'unauthorized' });
  if (!deps.botToken) return json(503, { error: 'bot link not configured' });
  const text = await readCapped(req, MAX_NOTIF_BYTES);
  if (text === null) return json(413, { error: 'too large' });
  const f = deps.fetch || fetch;
  try {
    const res = await f(deps.botUrl('/api/finance/notif'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-siggy-token': deps.botToken, 'x-notif-token': token },
      body: text,
      signal: AbortSignal.timeout(15_000),
    });
    return json(res.status, await res.json().catch(() => ({})));
  } catch {
    return json(502, { error: 'bot unreachable' });
  }
}
