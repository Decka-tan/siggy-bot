// Shared between the server page, the category route and the client view.

// categorySource: 'manual' (owner chose) | 'memory' | 'rule' | 'ai' (auto). Live debits not seen by email come in as Tx too (id 'live:...').
// friends: the part of this payment that friends owe back, from the owner's Siggy bills on that day (bot: friendsShares).
export type Friends = { friends: number; bills: { id: string; title: string; amount: number }[] } | null;
export type Tx = { id: string; at: number; type: string; payee: string; amount: number; ok: boolean; remarks: string | null; category: string | null; categorySource?: string | null; live?: boolean; friends?: Friends };
export type StRow = { at: number; dir: 'in' | 'out'; amount: number; desc: string; party: string };
export type Statement = { summary: { opening?: number; inSum: number; inCount: number; outSum: number; outCount: number; closing?: number }; rows: StRow[] };
// Siggy split bills the owner created; his own share is already left out.
export type Bill = { id: string; at: number; title: string; people: { name: string; amount: number; paid: boolean }[] };
// Floor estimate of the balance now (see estimateBalance in the bot).
// source 'live' = myBCA's own balance from the agent sync, minus email debits after it.
export type Estimate = { source?: 'estimate' | 'live'; liveBalance?: number; liveAt?: number; asOf: string | null; closing: number | null; incomes: { payer: string; amount: number; months: string[]; total: number; auto: boolean }[]; siggyIn: number; notifIn?: number; out: number; outCount: number; estimate: number };
// Rows from the myBCA agent. inStatement = an e-statement covers that month (it wins);
// dupEmail = the email row this debit also appears as.
export type LiveRow = { id: string; at: number; dir: 'in' | 'out'; amount: number; desc: string; party: string; label?: string | null; pending: boolean; inStatement: boolean; dupEmail: string | null; category?: string | null; categorySource?: string | null; friends?: Friends };
export type LastLiveSync = { at: number; status: 'ok' | 'login_required' | 'error'; okAt?: number | null; failingSince?: number | null; added: number; total?: number; hasBalance?: boolean; message: string | null; problem?: string | null };
export type LiveSyncState = { pending: boolean; pendingReasons: string[]; lastTriggerMs: number | null; lastPollMs: number | null; agentOnline: boolean };
export type FinanceData = { lastSyncMs: number; txs: Tx[]; statements: Record<string, Statement>; siggy?: Bill[]; estimate?: Estimate | null; live?: LiveRow[]; lastLiveSync?: LastLiveSync | null; liveSync?: LiveSyncState; standardCategories?: string[]; budgets?: Record<string, number> };

// The bot's local HTTP server; same host as BOT_REFRESH_URL (see ../page.tsx).
export function botUrl(pathname: string) {
  const refresh = process.env.BOT_REFRESH_URL || 'http://localhost:8888/api/refresh-invoice';
  return new URL(pathname, refresh).toString();
}

export const botHeaders = () => ({ 'Content-Type': 'application/json', 'x-siggy-token': process.env.INTERNAL_API_TOKEN || '' });
