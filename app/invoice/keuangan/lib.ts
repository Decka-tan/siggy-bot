// Shared between the server page, the category route and the client view.

export type Tx = { id: string; at: number; type: string; payee: string; amount: number; ok: boolean; remarks: string | null; category: string | null };
export type StRow = { at: number; dir: 'in' | 'out'; amount: number; desc: string; party: string };
export type Statement = { summary: { opening?: number; inSum: number; inCount: number; outSum: number; outCount: number; closing?: number }; rows: StRow[] };
export type FinanceData = { lastSyncMs: number; txs: Tx[]; statements: Record<string, Statement> };

// The bot's local HTTP server; same host as BOT_REFRESH_URL (see ../page.tsx).
export function botUrl(pathname: string) {
  const refresh = process.env.BOT_REFRESH_URL || 'http://localhost:8888/api/refresh-invoice';
  return new URL(pathname, refresh).toString();
}

export const botHeaders = () => ({ 'Content-Type': 'application/json', 'x-siggy-token': process.env.INTERNAL_API_TOKEN || '' });
