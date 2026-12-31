// Who a mailing may reach, and when it stops itself. Runs the real send loop
// against a throwaway database with a stand-in for SES, so nothing is emailed.
//   DB_NAME=tug202_test DB_USER=… DB_PASSWORD=… npm test
// It empties the tables it uses, so it refuses any database not named *_test.
const test = require('node:test');
const assert = require('node:assert');

if (!/_test$/.test(process.env.DB_NAME || '')) throw new Error('Set DB_NAME to a scratch database whose name ends in _test');

const ses = { sent: [], bounces: new Set(), fail: null, syncFail: null };
require.cache[require.resolve('../mailer')] = { id: 'mailer', loaded: true, exports: {
  backendName: 'ses',
  async deliver(m) { if (ses.fail) throw ses.fail; ses.sent.push(m.to); return 'id-' + ses.sent.length; },
  async *suppressed() { if (ses.syncFail) throw ses.syncFail; for (const e of ses.bounces) if (ses.sent.includes(e)) yield { email: e, reason: 'BOUNCE', at: new Date() }; }
} };
// The loop's minutes become milliseconds; its background timers never start.
const realTimeout = global.setTimeout;
global.setInterval = () => {};
global.setTimeout = () => {};
const pool = require('../db');
const { startBlast, buildAudience, admin } = require('../routes/blasts');
const { upsertContact } = require('../crm');
global.setTimeout = (f, ms, ...a) => realTimeout(f, Math.min(ms || 0, 1), ...a);

const q = async (sql, args) => (await pool.query(sql, args))[0];
async function contact(address, { kind = 'primary', status = 'unverified', note = '', optin = 1, prefs } = {}) {
  const c = await q('INSERT INTO contacts (name, optin) VALUES (?, ?)', [address, optin]);
  await q('INSERT INTO contact_emails (contact_id, email, kind, status, status_note) VALUES (?, ?, ?, ?, ?)', [c.insertId, address, kind, status, note]);
  if (prefs) await q('INSERT INTO mail_prefs (email, newsletter, volunteer, events, reunions) VALUES (?, ?, ?, ?, ?)', [address, ...prefs]);
}
const subscribe = (address) => q('INSERT INTO newsletter_subscribers (email) VALUES (?)', [address]);
async function blast(audience = { source: 'both' }, status = 'draft') {
  return (await q('INSERT INTO blasts (subject, body, audience, status, rate_per_minute) VALUES (?, ?, ?, ?, 600)', ['Hi', 'Body', JSON.stringify(audience), status])).insertId;
}
async function settled(id) {
  for (let i = 0; i < 4000; i++) { const [b] = await q('SELECT * FROM blasts WHERE id = ?', [id]); if (b.status !== 'sending') return b; await new Promise(r => realTimeout(r, 5)); }
  throw new Error('blast never settled');
}
const call = (path, id) => new Promise((ok, bad) => {
  const layer = admin.stack.find(l => l.route?.path === path && l.route.methods.post);
  layer.route.stack[0].handle({ params: { id }, body: {}, query: {} }, { json: ok, status() { return this; } }, bad);
});
const states = async (id) => Object.fromEntries((await q('SELECT status, COUNT(*) n FROM blast_recipients WHERE blast_id = ? GROUP BY status', [id])).map(r => [r.status, r.n]));
const list = async (a) => (await buildAudience(a)).map(r => r.email).sort();

test.beforeEach(async () => {
  Object.assign(ses, { sent: [], bounces: new Set(), fail: null, syncFail: null });
  for (const t of ['blasts', 'contacts', 'newsletter_subscribers', 'mail_prefs', 'ses_events']) await q(`DELETE FROM ${t}`);
});
test.after(() => pool.end());

test('only people who signed up or confirmed are in the audience', async () => {
  await subscribe('sub@x.test');
  await contact('volunteer@x.test', { status: 'confirmed', note: 'volunteered on the website' });
  await contact('clicked@x.test', { kind: 'alternate', status: 'confirmed', note: 'clicked keep-me', optin: 0 });
  await contact('scan@x.test');
  await contact('scan-sent@x.test', { status: 'sent' });
  await contact('guess@x.test', { kind: 'permutation' });
  await contact('guess-marked@x.test', { kind: 'permutation', status: 'confirmed' });
  await contact('alt-marked@x.test', { kind: 'alternate', status: 'confirmed' });
  await contact('receipt@x.test', { status: 'confirmed', note: 'requested a donation receipt', optin: 0, prefs: [0, 0, 0, 0] });
  await contact('partner@x.test', { status: 'confirmed', optin: 0, prefs: [1, 0, 1, 0] });
  await contact('all-off@x.test', { status: 'confirmed', prefs: [0, 0, 0, 0] });
  await contact('bounced@x.test', { status: 'bounced' });
  await subscribe('bounced@x.test');
  const want = ['clicked@x.test', 'sub@x.test', 'volunteer@x.test'];
  assert.deepEqual(await list({ source: 'both' }), want);
  assert.deepEqual(await list({ source: 'subscribers' }), ['sub@x.test']);
  // What the old picker could ask for, and what an old saved draft still holds.
  assert.deepEqual(await list({ source: 'crm', statuses: ['unverified', 'sent', 'confirmed'], kinds: ['primary', 'alternate', 'permutation'] }), ['clicked@x.test', 'volunteer@x.test']);
  await q("INSERT INTO mail_prefs (email, newsletter) VALUES ('sub@x.test', 0)");
  assert.deepEqual(await list({ source: 'both', topic: 'newsletter' }), ['clicked@x.test', 'volunteer@x.test']);
});

test('signing up yourself turns a scanned address into a confirmed one; a form without opt-in does not', async () => {
  await contact('a@x.test', { kind: 'permutation' }); await contact('b@x.test'); await contact('c@x.test', { status: 'bounced' });
  await upsertContact({ email: 'a@x.test', optin: 1, statusNote: 'volunteered on the website' });
  await upsertContact({ email: 'b@x.test', statusNote: 'requested a donation receipt' });
  await upsertContact({ email: 'c@x.test', optin: 1 });
  assert.deepEqual(await list({ source: 'crm' }), ['a@x.test']);
});

test('an old queue is re-checked: resuming it skips people who no longer qualify', async () => {
  await subscribe('sub@x.test'); await contact('guess@x.test', { kind: 'permutation' });
  const id = await blast(undefined, 'paused');
  for (const e of ['guess@x.test', 'sub@x.test']) await q('INSERT INTO blast_recipients (blast_id, email) VALUES (?, ?)', [id, e]);
  await call('/blasts/:id/resume', id);
  assert.equal((await settled(id)).status, 'done');
  assert.deepEqual(ses.sent, ['sub@x.test']);
  assert.deepEqual(await states(id), { skipped: 1, sent: 1 });
});

test('bounces stop a mailing, and it cannot be resumed', async () => {
  for (let i = 0; i < 80; i++) await subscribe(`p${i}@x.test`);
  for (const i of [3, 9, 20]) ses.bounces.add(`p${i}@x.test`);
  const id = await blast(); await startBlast(id);
  const b = await settled(id);
  assert.equal(b.status, 'paused'); assert.match(b.note, /3 of 25 messages bounced/);
  assert.equal(ses.sent.length, 25);
  await call('/blasts/:id/resume', id); assert.equal((await settled(id)).status, 'paused');
  assert.equal(ses.sent.length, 25);
});

test('a clean mailing finishes, once each; a couple of bounces do not stop it', async () => {
  for (let i = 0; i < 60; i++) await subscribe(`p${i}@x.test`);
  ses.bounces.add('p1@x.test'); ses.bounces.add('p2@x.test');
  const id = await blast(); await startBlast(id);
  assert.equal((await settled(id)).status, 'done');
  assert.equal(new Set(ses.sent).size, 60); assert.equal(ses.sent.length, 60);
});

test('when Amazon pauses the account, nobody is marked failed', async () => {
  for (let i = 0; i < 4; i++) await subscribe(`p${i}@x.test`);
  ses.fail = Object.assign(new Error('Sending paused for this account.'), { name: 'SendingPausedException' });
  const id = await blast(); await startBlast(id);
  assert.match((await settled(id)).note, /Amazon has paused sending/);
  assert.deepEqual(await states(id), { queued: 4 });
});

test('unknown errors stop after five in a row; an unreadable bounce list stops at once', async () => {
  for (let i = 0; i < 12; i++) await subscribe(`p${i}@x.test`);
  ses.fail = new Error('boom');
  let id = await blast(); await startBlast(id);
  assert.match((await settled(id)).note, /5 messages in a row failed/);
  assert.deepEqual(await states(id), { failed: 5, queued: 7 });
  ses.fail = null; ses.syncFail = new Error('AccessDenied');
  id = await blast(); await startBlast(id);
  assert.match((await settled(id)).note, /which messages bounced/);
  assert.equal(ses.sent.length, 0);
});
