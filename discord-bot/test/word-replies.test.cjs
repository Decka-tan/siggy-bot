// The word replies live inside vps-server.cjs (which logs in on load), so run that block on its own.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
function load(random) {
  const src = fs.readFileSync(path.join(ROOT, 'vps-server.cjs'), 'utf8').replace(/\r\n/g, '\n');
  const from = src.indexOf("const THANKS_WORDS = require('./utils/thanks-words.json');");
  const to = src.indexOf("client.on('autoModerationActionExecution'");
  assert.ok(from > 0 && to > from);
  const ctx = {
    fs, console, Date, __dirname: ROOT, client: {}, Math: Object.assign(Object.create(Math), { floor: Math.floor, random }),
    require: (m) => (m.includes('gif-collection') ? { maybeDropCard: () => null } : require(m.startsWith('.') ? path.join(ROOT, m) : m)),
  };
  return vm.runInNewContext(`${src.slice(from, to)};({ SPECIAL_REPLIES, replyKekKeong })`, ctx);
}
const channel = (id = '1') => { const sent = []; return { id, sent, send: async (m) => { sent.push(m); } }; };

test('"the fool" is matched as a phrase, not inside other words', () => {
  const { SPECIAL_REPLIES } = load(() => 0);
  const hit = (s) => SPECIAL_REPLIES.find((r) => r.pattern.test(s))?.folder;
  for (const s of ['the fool', 'THE FOOL!', 'gw the fool sih', 'the fool ok']) assert.equal(hit(s), 'the-fool', s);
  for (const s of ['the foolish one', 'bathe fool', 'fool']) assert.notEqual(hit(s), 'the-fool', s);
});

test('"the fool" always answers with its GIF, also in #siggy-spam', async () => {
  const { SPECIAL_REPLIES, replyKekKeong } = load(() => 0.99);
  const fool = SPECIAL_REPLIES.find((r) => r.words.includes('the fool'));
  for (const id of ['1455014277847973984', '1575118797596266516']) {
    const ch = channel(id);
    await replyKekKeong(ch, `m${id}`, fool, { id: 'u1', username: 'x' });
    assert.equal(ch.sent.length, 1);
    assert.equal(ch.sent[0].files[0].name, 'the-fool.gif');
    assert.equal(ch.sent[0].content, undefined);
    assert.equal(ch.sent[0].allowedMentions.repliedUser, false);
  }
});

test('the other words keep their GIF-or-text draw', async () => {
  const { SPECIAL_REPLIES, replyKekKeong } = load(() => 0.99);
  const ch = channel();
  await replyKekKeong(ch, 'm1', SPECIAL_REPLIES.find((r) => r.words.includes('bokur')), { id: 'u1' });
  assert.equal(ch.sent[0].files, undefined);
  assert.match(ch.sent[0].content, /kek monyet/);
});
