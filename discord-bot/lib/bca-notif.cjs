/**
 * MONEY IN, FROM THE PHONE. BCA mails what the owner pays, never what he
 * receives: that only shows up as a push notification of the myBCA app. An
 * iPhone Shortcut (iOS 27 "Notification" automation) forwards that text to
 * POST /api/finance/notif, so no login to myBCA is needed.
 *
 * It gives one DM and a row in ledger.notifs, used for the balance, the recap
 * and the payday nudge. It never settles a friend's bill: that takes the real
 * statement (see notifRows in bca-finance.cjs).
 *
 * The door: a random token the owner gets by DM ("notif iphone"); the ledger
 * keeps its hash. No token issued = shut. The text comes from outside, so it is
 * capped, stripped of links and Discord markup, and dropped without a trace
 * unless it is about money in (a forwarded OTP must not end up anywhere).
 */

const crypto = require('crypto');
const { readJson } = require('./bca-sync.cjs');

const PATHNAME = '/api/finance/notif';
const PUBLIC_URL = 'https://invoice.decka.my.id' + PATHNAME;
const MAX_BYTES = 8 * 1024;
const MAX_TEXT = 1000;
const MAX_AMOUNT = 1e11;
const REPEAT_MS = 10e3; // the same text again this soon is the Shortcut firing twice, not a second friend
const RATE = { max: 20, perMs: 10 * 60e3 };
const UNCLEAR_EVERY_MS = 6 * 3600e3;
const KEEP_MS = 120 * 86400e3;

const rp = (n) => 'Rp' + Math.round(Number(n || 0)).toLocaleString('id-ID');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const dayOf = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);

/**
 * Text safe to show in a DM: no links, markup, mentions or account numbers.
 * Links go last: removing markup can put a broken-up one back together.
 */
const plain = (s, max = 200) => String(s || '')
  .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
  .replace(/[*_`~|<>[\]\\@#]/g, '')
  .replace(/(?:[a-z][a-z0-9+.-]*:\/\/|www\.|discord\.gg\/)\S+/gi, '(link)')
  .replace(/\d(?:[ -]?\d){4,}/g, '…')
  .trim().slice(0, max);

// ============ READING THE TEXT ============

const MONEY_IN = /\b(?:pemasukan|uang masuk|dana masuk|transfer masuk)\b/i;
const MONEY_OUT = /\bpengeluaran\b/i;
const AMOUNT = /(?:\bIDR|\bRp)\.?\s*(\d[\d.,]*)/i;
const PARTY = /\bdari\s+(.+)/i;
const PARTY_END = /\s+(?:sebesar|senilai|pada|ke|di|telah|sudah|berhasil|tanggal|tgl|melalui|via|untuk)\b|[\n;:(]|(?<!\b(?:PT|CV|Tn|Ny))\.(?:\s|$)|,\s/i;

/**
 * 'in' = { kind, amount, party|null }; 'empty'; 'other' = not money in, ignore;
 * 'unclear' = about money in, or harmless, but no amount to read.
 */
function parseNotif(raw, parseAmount) {
  const text = String(raw || '').slice(0, MAX_TEXT).trim();
  if (!text) return { kind: 'empty' };
  if (!MONEY_IN.test(text)) return { kind: MONEY_OUT.test(text) || /\d(?:[ -]?\d){3,}/.test(text) ? 'other' : 'unclear' };
  const amount = parseAmount(AMOUNT.exec(text)?.[1]);
  if (!(amount > 0) || amount > MAX_AMOUNT) return { kind: 'unclear' };
  const party = plain((PARTY.exec(text)?.[1] || '').split(PARTY_END)[0], 60);
  return { kind: 'in', amount, party: /\p{L}{2}/u.test(party) ? party : null };
}

/** Every string in the body: the Shortcut may send the text under any key, or title and body apart. */
function textOf(body, depth = 0) {
  if (typeof body === 'string') return [body];
  if (!body || typeof body !== 'object' || depth > 2) return [];
  return Object.values(body).flatMap((v) => textOf(v, depth + 1));
}

// ============ THE DOOR ============

let doorHash; // undefined = not read from the ledger yet

function tokenMatches(finance, supplied) {
  if (doorHash === undefined) doorHash = finance.loadLedger().notifDoor?.hash || null;
  return !!doorHash && !!supplied && crypto.timingSafeEqual(Buffer.from(sha(supplied)), Buffer.from(doorHash));
}

/** Handle POST /api/finance/notif. Returns false for any other path. */
function createHandler({ finance, notifyOwner, now = Date.now }) {
  let accepted = [];
  let unclearAt = 0;

  return function handle(req, res, url) {
    if (url.pathname !== PATHNAME || req.method !== 'POST') return false;
    const reply = (code, obj) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const refuse = (code, error) => { req.resume(); reply(code, { error }); return true; };
    if (!finance.enabled()) return refuse(503, 'finance tracker off');
    let known;
    // An unreadable ledger must not take the whole bot down on a stranger's request.
    try { known = tokenMatches(finance, req.headers['x-notif-token']); } catch (e) { console.error('[BCA notif] ledger unreadable:', e.message); return refuse(503, 'ledger unreadable'); }
    if (!known) return refuse(401, 'unauthorized');
    accepted = accepted.filter((t) => now() - t < RATE.perMs);
    if (accepted.length >= RATE.max) return refuse(429, 'too many');
    accepted.push(now());

    readJson(req, MAX_BYTES).then(async (body) => {
      const at = now();
      const text = [...new Set(textOf(body).map((s) => s.trim()).filter(Boolean))].join('\n');
      const got = parseNotif(text, finance.parseAmount);
      const dm = (content) => notifyOwner(content).then(() => true, (e) => { console.error('[BCA notif] DM failed:', e.message); return false; });
      console.log(`[BCA notif] ${got.kind}`);

      if (got.kind === 'in') {
        const hash = sha(text).slice(0, 16);
        const row = {
          id: 'ntf:' + crypto.randomBytes(8).toString('hex'), at, day: dayOf(at), dir: 'in', amount: got.amount,
          party: got.party || 'Pengirim gak kebaca', named: !!got.party, desc: got.party ? null : plain(text), label: 'Notif myBCA', pending: false, hash,
        };
        const isNew = finance._updateLedger((l) => {
          l.notifDoor = { ...l.notifDoor, lastAt: at };
          const kept = (l.notifs || []).filter((n) => at - n.at < KEEP_MS);
          const repeat = kept.some((n) => n.hash === hash && at - n.at < REPEAT_MS);
          l.notifs = kept;
          if (!repeat) finance.addNotif(l, row);
          return !repeat;
        });
        if (!isNew) return reply(200, { ok: true, repeat: true });
        return reply(200, { ok: true, notified: await dm(incomingText(finance, row, at)) });
      }

      finance._updateLedger((l) => { l.notifDoor = { ...l.notifDoor, lastAt: at }; });
      if (got.kind === 'empty') {
        await dm('📲 Kiriman dari iPhone nyampe, isinya kosong. Kalau barusan lu pencet ▶, berarti **udah nyambung**, tinggal nunggu uang masuk. Kalau itu dari notif beneran, isi notifnya gak ikut kekirim.');
      } else if (got.kind === 'unclear' && at - unclearAt >= UNCLEAR_EVERY_MS) {
        unclearAt = at;
        await dm(`📲 Notif dari iPhone nyampe, tapi gak ada nominal uang masuknya. Yang kebaca: ${plain(text)}`);
      }
      return reply(200, { ok: true, ignored: got.kind });
    }).catch((e) => {
      if (e.code === 413 || e.code === 400) return reply(e.code, { error: e.code === 413 ? 'too large' : 'bad request' });
      console.error('[BCA notif] failed:', e.message);
      return reply(500, { error: 'internal' });
    });
    return true;
  };
}

/** The DM for one credit. */
function incomingText(finance, row, nowMs) {
  const lines = [`🟢 **+${rp(row.amount)} masuk**${row.named ? ` dari ${row.party}` : ''}`];
  if (!row.named) lines.push(`-# Isi notifnya: ${row.desc}`);
  // Only a hint. The statement has to show the money before a bill is settled.
  const sure = finance.suggestBillMatches([row], undefined, { nowMs })[0]?.matches.find((m) => m.sure);
  if (sure) lines.push(`Kayaknya bayaran tagihan ${plain(sure.name, 40)}. Bales \`sync\` biar gw cocokin ke mutasi.`);
  const est = finance.estimateBalance(nowMs);
  if (est?.source === 'live') lines.push(`-# Saldo kira-kira ${rp(est.estimate)}`);
  return lines.join('\n');
}

// ============ DM COMMAND ============

const wib = (ms) => new Date(ms).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * `notif iphone` = how to set it up (first time) or how it is doing;
 * `notif iphone baru` = a new code, the old one stops working.
 * Returns the messages to send. The link and the code are messages of their
 * own because Discord on a phone copies a whole message.
 */
function setupMessages(renew, { finance = require('./bca-finance.cjs'), now = Date.now() } = {}) {
  const door = finance.loadLedger().notifDoor;
  if (door?.hash && !renew) {
    return [`📲 Notif iPhone udah dipasang ${wib(door.issuedAt)}. ${door.lastAt ? `Kiriman terakhir ${wib(door.lastAt)}.` : 'Belum ada kiriman yang nyampe.'}\nMau masang ulang? Bales \`notif iphone baru\`, kode lamanya langsung mati.`];
  }
  const token = crypto.randomBytes(32).toString('base64url');
  finance._updateLedger((l) => { l.notifDoor = { hash: sha(token), issuedAt: now, lastAt: null }; });
  doorHash = sha(token);
  return [
    [
      '📲 **Pasang notif uang masuk di iPhone** (butuh iOS 27)',
      '1. myBCA: **Pengaturan > Notifikasi**, nyalain **Pemasukan**.',
      '2. Shortcuts: pencet **+**, buka kategori **Automation**, pilih **Notification**. App-nya **myBCA**, filter lainnya kosongin, terus pastiin toggle Automation-nya nyala.',
      '3. Tambah aksi **Get Contents of URL**, tempel link di pesan kedua. Pencet **Show More**, terus isi:',
      '   • Method: **POST**',
      '   • Headers: key `Authorization`, value tempel pesan ketiga',
      '   • Request Body: **JSON**, tambah field **Text**, key `text`, value pilih variabel **Notification**',
      '4. Pencet tombol info, **Privacy**, nyalain **Allow Running When Locked**.',
      '5. Pencet ▶ sekali. Kalau nyambung, gw bales di sini.',
      '-# Kodenya cuma bisa ngirim notif ke gw, gak bisa baca data lu. Jangan dibagiin.',
    ].join('\n'),
    PUBLIC_URL,
    `Bearer ${token}`,
  ];
}

module.exports = { createHandler, parseNotif, setupMessages, plain, PATHNAME, _forgetDoor: () => { doorHash = undefined; } };
