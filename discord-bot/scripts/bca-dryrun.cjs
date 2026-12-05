#!/usr/bin/env node
'use strict';
/**
 * Dry run of lib/bca-finance.cjs against the real mailbox: parses the last N days
 * of BCA mails WITHOUT writing the ledger or sending anything. Prints only
 * aggregates and field NAMES (no names, amounts or account numbers per row).
 *
 *   node scripts/bca-dryrun.cjs [days=120]
 */
require('dotenv').config({ path: '/opt/siggy-bot/.env', quiet: true });
const f = require(process.env.BCA_LIB || '../lib/bca-finance.cjs');

(async () => {
  const days = Number(process.argv[2] || 120);
  const ids = await f._listIds(Math.floor(Date.now() / 1000) - days * 86400);
  console.log(`emails (${days}d): ${ids.length}`);
  const types = {}; const keysByType = {}; const skips = {}; const noPayee = {};
  let total = 0; let failed = 0;
  for (const id of ids) {
    const msg = await f._fetchMessage(id);
    const row = f.parseEmail(msg);
    if (row.skip) {
      const k = `${msg.subject} :: ${Object.keys(f.fields(msg.text)).join('|')}`;
      skips[k] = (skips[k] || 0) + 1;
      continue;
    }
    types[row.type] = (types[row.type] || 0) + 1;
    keysByType[row.type] ||= Object.keys(f.fields(msg.text)).join('|');
    if (row.payee === row.type) noPayee[row.type] = (noPayee[row.type] || 0) + 1;
    if (row.ok) total += row.amount; else failed++;
  }
  console.log('types:', types);
  console.log('field names per type:', keysByType);
  console.log('no payee found:', noPayee);
  console.log('skipped:', skips);
  console.log(`total keluar (ok): ${total.toLocaleString('id-ID')} · not successful: ${failed}`);
})().catch((e) => { console.error(e); process.exit(1); });
