import { NextResponse } from 'next/server';
import { getMemberId } from '../../lib/session';
import { botHeaders, botUrl } from '../lib';

export const dynamic = 'force-dynamic';

// Sync BCA button. The bot re-checks that the session's Discord id is the owner,
// then queues a trigger for the myBCA agent (coalesced, 60 s cooldown).
export async function POST() {
  const viewer = getMemberId();
  if (!viewer) return NextResponse.json({ error: 'login' }, { status: 401 });
  try {
    const res = await fetch(botUrl('/api/finance/sync-trigger'), {
      method: 'POST',
      headers: botHeaders(),
      body: JSON.stringify({ viewer }),
      signal: AbortSignal.timeout(8000),
    });
    return NextResponse.json(await res.json().catch(() => ({})), { status: res.status });
  } catch (e) {
    console.error('[keuangan] sync: bot unreachable', e);
    return NextResponse.json({ error: 'bot unreachable' }, { status: 502 });
  }
}
