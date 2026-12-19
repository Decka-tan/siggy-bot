import { NextRequest, NextResponse } from 'next/server';
import { getMemberId } from '../../lib/session';
import { botHeaders, botUrl } from '../lib';

export const dynamic = 'force-dynamic';

// Set or clear a monthly budget for one category from the page. The bot re-checks that the
// session's Discord id is the owner.
export async function POST(req: NextRequest) {
  const viewer = getMemberId();
  if (!viewer) return NextResponse.json({ error: 'login' }, { status: 401 });
  let body: { category?: unknown; amount?: unknown };
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'bad request' }, { status: 400 }); }
  if (typeof body.category !== 'string' || (body.amount != null && (typeof body.amount !== 'number' || !Number.isFinite(body.amount)))) {
    return NextResponse.json({ error: 'bad request' }, { status: 400 });
  }
  try {
    const res = await fetch(botUrl('/api/finance/budget'), {
      method: 'POST',
      headers: botHeaders(),
      body: JSON.stringify({ viewer, category: body.category, amount: body.amount ?? null }),
      signal: AbortSignal.timeout(8000),
    });
    return NextResponse.json(await res.json().catch(() => ({})), { status: res.status });
  } catch (e) {
    console.error('[keuangan] budget: bot unreachable', e);
    return NextResponse.json({ error: 'bot unreachable' }, { status: 502 });
  }
}
