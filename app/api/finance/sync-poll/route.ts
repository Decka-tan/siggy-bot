import { proxySyncPoll } from '@/lib/mybca-sync-proxy';
import { botUrl } from '@/app/invoice/keuangan/lib';

export const dynamic = 'force-dynamic';

// Long-poll for the myBCA agent. Auth: Bearer MYBCA_SYNC_TOKEN (see lib/mybca-sync-proxy.ts).
export function GET(req: Request) {
  return proxySyncPoll(req, { syncToken: process.env.MYBCA_SYNC_TOKEN, botToken: process.env.INTERNAL_API_TOKEN, botUrl });
}
