import { NextRequest, NextResponse } from 'next/server';
import { getMemberId } from '../../lib/session';
import { botHeaders, botUrl } from '../lib';

export const dynamic = 'force-dynamic';

// Set a transaction's category from the page. The bot re-checks that the
// session's Discord id is the owner.
export async function POST(req: NextRequest) {
  const viewer = getMemberId();
  if (!viewer) return NextResponse.json({ error: 'login' }, { status: 401 });
  let body: { txId?: unknown; category?: unknown };
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'bad request' }, { status: 400 }); }
  if (typeof body.txId !== 'string' || (body.category != null && typeof body.category !== 'string')) {
    return NextResponse.json({ error: 'bad request' }, { status: 400 });
  }
  try {
    const res = await fetch(botUrl('/api/finance/category'), {
      method: 'POST',
      headers: botHeaders(),
      body: JSON.stringify({ viewer, txId: body.txId, category: body.category ?? null }),
      signal: AbortSignal.timeout(8000),
    });
    return NextResponse.json(await res.json().catch(() => ({})), { status: res.status });
  } catch (e) {
    console.error('[keuangan] category: bot unreachable', e);
    return NextResponse.json({ error: 'bot unreachable' }, { status: 502 });
  }
}
