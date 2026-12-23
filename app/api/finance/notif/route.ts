import { proxyNotif } from '@/lib/mybca-sync-proxy';
import { botUrl } from '@/app/invoice/keuangan/lib';

export const dynamic = 'force-dynamic';

// The owner's iPhone forwards myBCA's "Pemasukan" notifications here.
// Auth: Bearer token issued by the bot (see lib/mybca-sync-proxy.ts).
export function POST(req: Request) {
  return proxyNotif(req, { botToken: process.env.INTERNAL_API_TOKEN, botUrl });
}
