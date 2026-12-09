// Test setup: a throwaway encrypted ledger in a temp dir and fake env, so tests
// never read or write the real data/bca-ledger.enc. All names/amounts are made up.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function setupLedgerEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siggy-bca-test-'));
  process.env.BCA_LEDGER_FILE = path.join(dir, 'ledger.enc');
  process.env.BCA_LEDGER_KEY = crypto.randomBytes(32).toString('hex');
  process.env.BCA_OWNER_ID = '100000000000000001';
  process.env.GMAIL_CLIENT_ID = 'test';
  process.env.GMAIL_CLIENT_SECRET = 'test';
  process.env.GMAIL_REFRESH_TOKEN = 'test';
  return dir;
}

function resetLedger() {
  try { fs.unlinkSync(process.env.BCA_LEDGER_FILE); } catch {}
}

// WIB midnight + hours of a day "YYYY-MM-DD", in epoch ms.
const wibAt = (day, h = 12) => { const [y, m, d] = day.split('-').map(Number); return Date.UTC(y, m - 1, d, h) - 7 * 3600e3; };

module.exports = { setupLedgerEnv, resetLedger, wibAt };
