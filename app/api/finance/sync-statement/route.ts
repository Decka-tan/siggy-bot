import { proxySyncStatement } from '@/lib/mybca-sync-proxy';
import { botUrl } from '@/app/invoice/keuangan/lib';

export const dynamic = 'force-dynamic';

// The myBCA agent uploads a statement (or login_required / error) here.
// Auth: Bearer MYBCA_SYNC_TOKEN (see lib/mybca-sync-proxy.ts).
export function POST(req: Request) {
  return proxySyncStatement(req, { syncToken: process.env.MYBCA_SYNC_TOKEN, botToken: process.env.INTERNAL_API_TOKEN, botUrl });
}
