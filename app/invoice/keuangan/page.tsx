import { notFound, redirect } from 'next/navigation';
import { getMemberId } from '../lib/session';
import FinanceView from './FinanceView';
import { botHeaders, botUrl, type FinanceData } from './lib';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Siggy Finance', robots: { index: false, follow: false } };

// Daffa's BCA ledger. Login is the invoice site's Discord session; the bot
// decides whether this Discord id is the owner and answers 403 otherwise.
export default async function FinancePage() {
  const viewer = getMemberId();
  if (!viewer) redirect('/invoice/auth/discord?next=keuangan');

  let data: FinanceData | null = null;
  let failed = false;
  try {
    const res = await fetch(botUrl(`/api/finance/data?viewer=${viewer}`), { headers: botHeaders(), cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (res.status === 403 || res.status === 404) notFound();
    if (res.ok) data = (await res.json()) as FinanceData;
    else failed = true;
  } catch (e) {
    if ((e as { digest?: string })?.digest?.startsWith('NEXT_')) throw e; // notFound()
    console.error('[keuangan] bot unreachable', e);
    failed = true;
  }

  return (
    <div className="min-h-screen bg-[#09090B] text-zinc-50">
      {failed || !data ? (
        <div className="mx-auto max-w-md px-4 py-24 text-center" style={{ paddingTop: 'calc(env(safe-area-inset-top) + 96px)' }}>
          <style dangerouslySetInnerHTML={{ __html: 'html,body{background-color:#09090B!important}' }} />
          <p className="text-lg font-bold">Siggy lagi gak bisa dihubungi</p>
          <p className="mt-2 text-sm text-zinc-400">Data keuangan disimpen di bot. Coba refresh sebentar lagi.</p>
        </div>
      ) : (
        <FinanceView data={data} />
      )}
    </div>
  );
}
