const express = require('express');
const https = require('https');
const pool = require('../db');
const { str, email } = require('../validate');
const { deliver, suppressed, backendName } = require('../mailer');
const { render, verifyUnsubToken, verifyConfirmToken, HERO_POOL } = require('../mail-template');
const { GROUPS, KEYS: GROUP_KEYS, isGroup, labelOf } = require('../mail-groups');
const { page, esc } = require('../public-page');

// ---------------------------------------------------------------------------
// Mail blasts.
//   admin (mounted under /api/admin, behind requireAuth):
//     GET    /blasts                 list
//     POST   /blasts                 create draft {subject, preheader, body, image, audience}
//     GET    /blasts/:id             detail + recipient stats
//     PATCH  /blasts/:id             edit draft
//     DELETE /blasts/:id             delete draft
//     POST   /blasts/preview         {subject, preheader, body, image} -> rendered html/text
//     POST   /blasts/audience        {audience} -> {count, sample}
//     POST   /blasts/:id/test        send to the signed-in user only
//     POST   /blasts/:id/send        build recipient list and start sending
//     POST   /blasts/:id/pause | resume
//     GET    /blasts/:id/recipients?status=
//   public (mounted at /api):
//     GET    /unsubscribe?t=…        one-click unsubscribe, renders a page
//     POST   /ses/events             SNS webhook for bounces/complaints
// ---------------------------------------------------------------------------

const admin = express.Router();
const pub = express.Router();

// Pacing is per blast: rate_per_minute (default 30 = one every 2 s; SES sandbox
// allows 1/s) and an optional daily_cap (SES sandbox: 200/day). Both editable.
const SUPPRESSED = "SELECT DISTINCT email FROM contact_emails WHERE status IN ('bounced','unsubscribed') UNION SELECT DISTINCT email FROM blast_recipients WHERE status IN ('bounced','complained') UNION SELECT email FROM newsletter_subscribers WHERE unsubscribed_at IS NOT NULL UNION SELECT email FROM ses_events WHERE event_type LIKE 'suppression-%'";

// ---- audience ---------------------------------------------------------------
// Who may be mailed. This is the only place that decides it: the list is built
// from it, and every recipient is checked against it again just before sending,
// so an old queue can't slip past a rule that has since tightened.
//
// A CRM address needs its owner's say-so: they clicked a link we mailed to it,
// or it's the primary address of someone who opted in. Scanned, alternate and
// guessed addresses don't qualify until then, and "confirmed" alone is not
// enough: contact-form writers and receipt requests are stored that way too.
const CONSENTED = `e.status = 'confirmed' AND (e.status_note IN ('clicked keep-me', 'chose topics') OR (e.kind = 'primary' AND c.optin = 1))`;

// audience: { source: 'crm'|'subscribers'|'both', tag, topic }; `only` narrows
// it to one address. Older drafts also carry statuses/kinds: ignored.
async function buildAudience(a, only) {
  const out = new Map(); // email -> { email, name, contact_email_id }
  const src = ['crm', 'subscribers', 'both'].includes(a.source) ? a.source : 'both';
  const one = only ? [only] : [];
  const and = (col) => (only ? ` AND ${col} = ?` : '');
  if (src !== 'subscribers') {
    const args = [...one]; let tag = '';
    if (a.tag) { tag = ' AND FIND_IN_SET(?, c.tags)'; args.push(str(a.tag, 40)); }
    const [rows] = await pool.query(`SELECT e.id, e.email, c.name FROM contact_emails e JOIN contacts c ON c.id = e.contact_id WHERE ${CONSENTED}${and('e.email')}${tag} ORDER BY c.name, e.id`, args);
    for (const r of rows) if (!out.has(r.email)) out.set(r.email, { email: r.email, name: r.name, contact_email_id: r.id });
  }
  if (src !== 'crm') {
    const [rows] = await pool.query(`SELECT email, name FROM newsletter_subscribers WHERE unsubscribed_at IS NULL${and('email')} ORDER BY id`, one);
    for (const r of rows) if (!out.has(r.email)) out.set(r.email, { email: r.email, name: r.name, contact_email_id: null });
  }
  // This topic off, or (whatever the topic) every one of them off.
  const off = [`(${GROUP_KEYS.map(k => `\`${k}\` = 0`).join(' AND ')})`];
  if (isGroup(a.topic)) off.push(`\`${a.topic}\` = 0`);
  const [no] = await pool.query(`SELECT email FROM mail_prefs WHERE (${off.join(' OR ')})${and('email')}`, one);
  const [sup] = await pool.query(`SELECT email FROM (${SUPPRESSED}) s WHERE 1${and('email')}`, one);
  for (const r of [...no, ...sup]) out.delete(r.email);
  return [...out.values()];
}
const mayMail = async (address, topic) => (await buildAudience({ source: 'both', topic }, address)).length > 0;

// ---- sending loop (in-process; state lives in the DB) ----------------------
// Brakes. Amazon wants bounces under 2%. A bounce arrives after the send, so
// every CHECK_EVERY messages the blast waits, asks Amazon what bounced, and only
// then goes on. Three bounces minimum, so one bad address can't stop a small list.
const CHECK_EVERY = 25, CHECK_WAIT_MS = 2 * 60 * 1000;
const MAX_BOUNCE_RATE = 0.02, MIN_BOUNCES = 3, MAX_FAILS_IN_A_ROW = 5;
const running = new Set();
const sleep = (ms) => new Promise(res => setTimeout(res, ms));
const pauseBlast = async (id, why) => {
  await pool.execute("UPDATE blasts SET status = 'paused', note = ? WHERE id = ? AND status = 'sending'", [str('Paused: ' + why, 300), id]);
  console.warn('[blast]', id, 'paused:', why);
};

async function runBlast(id) {
  if (running.has(id)) return;
  running.add(id);
  let checkedAt = -1, failsInARow = 0;
  try {
    for (;;) {
      const [[blast]] = await pool.query('SELECT * FROM blasts WHERE id = ?', [id]);
      if (!blast || blast.status !== 'sending') break;

      const [[n]] = await pool.query("SELECT COUNT(sent_at) AS sent, COALESCE(SUM(status = 'bounced'), 0) AS bounced FROM blast_recipients WHERE blast_id = ?", [id]);
      const bounced = Number(n.bounced);
      if (bounced >= MIN_BOUNCES && bounced / n.sent >= MAX_BOUNCE_RATE) {
        await pauseBlast(id, `${bounced} of ${n.sent} messages bounced (${Math.round(bounced / n.sent * 100)}%). The limit is ${MAX_BOUNCE_RATE * 100}%, so this mailing can't be resumed. Find out where those addresses came from before starting another.`); break;
      }

      const [[r]] = await pool.query("SELECT * FROM blast_recipients WHERE blast_id = ? AND status = 'queued' ORDER BY id LIMIT 1", [id]);
      if (!r) { await pool.execute("UPDATE blasts SET status = 'done', finished_at = NOW(), note = NULL WHERE id = ?", [id]); break; }

      if (suppressed && n.sent % CHECK_EVERY === 0 && checkedAt !== n.sent) {
        if (n.sent) await sleep(CHECK_WAIT_MS);
        try { await syncSuppression(1); }
        catch (err) { await pauseBlast(id, `couldn't ask Amazon which messages bounced (${err.message}).`); break; }
        checkedAt = n.sent; continue; // re-read the status and the bounce count
      }
      if (blast.daily_cap > 0) {
        // The cap is the SES account quota, so count every blast's sends today.
        const [[{ today }]] = await pool.query('SELECT COUNT(*) AS today FROM blast_recipients WHERE sent_at >= CURDATE()');
        if (today >= blast.daily_cap) { await sleep(5 * 60 * 1000); continue; } // cap hit: re-check every 5 min
      }
      if (!await mayMail(r.email, blast.topic)) {
        await pool.execute("UPDATE blast_recipients SET status = 'skipped', error = 'Not confirmed, or has bounced or unsubscribed' WHERE id = ?", [r.id]);
        continue;
      }
      try {
        const m = render(blast, { ...r, blastId: id });
        const mid = await deliver({ to: r.email, subject: m.subject, text: m.text, html: m.html, requireTracking: !!process.env.SES_CONFIG_SET,
          headers: { 'List-Unsubscribe': `<${m.unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
        await pool.execute("UPDATE blast_recipients SET status = 'sent', message_id = ?, sent_at = NOW() WHERE id = ?", [mid || null, r.id]);
        await pool.execute('UPDATE blasts SET sent = sent + 1 WHERE id = ?', [id]);
        failsInARow = 0;
      } catch (err) {
        const msg = str(err.message, 300);
        // Nothing to do with this address: pause and leave the row queued.
        if (/configuration set/i.test(msg)) { await pauseBlast(id, msg); break; }
        if (/SendingPaused|AccountSuspended/i.test(err.name) || /sending (is |has been )?(paused|suspended|disabled)/i.test(msg)) {
          await pauseBlast(id, 'Amazon has paused sending for the whole account. Resume only once they have lifted it.'); break;
        }
        if (/not verified/i.test(msg)) {
          await pauseBlast(id, 'SES is still in the sandbox (recipients must be verified). Get production access, then Resume.'); break;
        }
        // Throttling / quota from SES: leave the row queued and back off rather than burn the queue.
        if (/throttl|rate exceeded|Too many|quota|sending limit/i.test(msg)) { console.warn('[blast]', id, 'backing off:', msg); await sleep(60 * 1000); continue; }
        await pool.execute("UPDATE blast_recipients SET status = 'failed', error = ? WHERE id = ?", [msg, r.id]);
        await pool.execute('UPDATE blasts SET failed = failed + 1 WHERE id = ?', [id]);
        if (++failsInARow >= MAX_FAILS_IN_A_ROW) { await pauseBlast(id, `${failsInARow} messages in a row failed. Last error: ${msg}`); break; }
      }
      await sleep(Math.max(200, Math.round(60000 / Math.max(1, blast.rate_per_minute || 30))));
    }
  } finally { running.delete(id); }
}

// Start a blast: build the recipient list once, then run.
async function startBlast(id) {
  const [[b]] = await pool.query('SELECT * FROM blasts WHERE id = ?', [id]);
  if (!b || !['draft', 'scheduled'].includes(b.status)) return { error: 'Already sent or sending' };
  if (backendName === 'none') return { error: 'No mail backend configured' };
  const list = await buildAudience(typeof b.audience === 'string' ? JSON.parse(b.audience) : b.audience);
  if (!list.length) return { error: 'Nobody in this audience has signed up or confirmed their address' };
  for (const r of list) await pool.execute('INSERT IGNORE INTO blast_recipients (blast_id, email, name, contact_email_id) VALUES (?, ?, ?, ?)', [id, r.email, r.name || '', r.contact_email_id]);
  await pool.execute("UPDATE blasts SET status = 'sending', note = NULL, total = ?, started_at = NOW() WHERE id = ?", [list.length, id]);
  runBlast(id);
  return { ok: true, total: list.length };
}

// Pull SES's suppression list and mark those addresses here. Runs hourly and
// on demand; independent of the SNS webhook, so bounces are never lost.
let lastSync = null;
async function syncSuppression(sinceDays) {
  if (!suppressed) return { error: 'SES not configured' };
  const since = sinceDays ? new Date(Date.now() - sinceDays * 86400e3) : (lastSync ? new Date(lastSync.getTime() - 3600e3) : null);
  let seen = 0, bounced = 0, complained = 0;
  for await (const d of suppressed(since)) {
    seen++;
    const [[known]] = await pool.query('SELECT 1 FROM contact_emails WHERE email = ? UNION SELECT 1 FROM blast_recipients WHERE email = ? UNION SELECT 1 FROM newsletter_subscribers WHERE email = ? LIMIT 1', [d.email, d.email, d.email]);
    if (!known) continue;
    await pool.execute('INSERT INTO ses_events (event_type, message_id, email, detail) VALUES (?, NULL, ?, ?)', ['suppression-' + d.reason.toLowerCase(), d.email, JSON.stringify(d)]);
    if (d.reason === 'COMPLAINT') {
      await unsubscribe(d.email);
      await pool.execute("UPDATE contact_emails SET status_note = 'complaint' WHERE email = ?", [d.email]);
      await pool.execute("UPDATE blast_recipients SET status = 'complained' WHERE email = ? AND status = 'sent'", [d.email]);
      complained++;
    } else {
      const [r] = await pool.execute("UPDATE contact_emails SET status = 'bounced', status_at = NOW(), status_note = 'SES suppression list' WHERE email = ? AND status <> 'bounced'", [d.email]);
      await pool.execute("UPDATE blast_recipients SET status = 'bounced' WHERE email = ? AND status = 'sent'", [d.email]);
      if (r.affectedRows) bounced++;
    }
  }
  lastSync = new Date();
  const out = { seen, bounced, complained, at: lastSync };
  console.log('[ses] suppression sync', JSON.stringify(out));
  return out;
}
setTimeout(() => syncSuppression(30).catch(e => console.error('[ses] suppression sync failed:', e.message)), 10 * 1000);
setInterval(() => syncSuppression().catch(e => console.error('[ses] suppression sync failed:', e.message)), 60 * 60 * 1000);

// Resume anything left 'sending' after a restart, and start scheduled blasts
// whose time has come (checked every minute).
async function tick() {
  try {
    const [run] = await pool.query("SELECT id FROM blasts WHERE status = 'sending'"); run.forEach(r => runBlast(r.id));
    const [due] = await pool.query("SELECT id FROM blasts WHERE status = 'scheduled' AND scheduled_at <= NOW()");
    for (const r of due) {
      // Couldn't start (nobody to mail, say): back to a draft with the reason, not a retry every minute.
      const out = await startBlast(r.id);
      if (out.error) await pool.execute("UPDATE blasts SET status = 'draft', scheduled_at = NULL, note = ? WHERE id = ? AND status = 'scheduled'", [str('Did not send as scheduled: ' + out.error, 300), r.id]);
    }
  } catch (err) { console.error('[blasts:tick]', err.message); }
}
setTimeout(tick, 3000);
setInterval(tick, 60 * 1000);

// ---- admin routes -------------------------------------------------------------
const fields = (b) => ({
  subject: str(b.subject, 200), preheader: str(b.preheader, 200), body: str(b.body, 50000), image: str(b.image, 120) || null,
  cta_label: str(b.cta_label, 60), cta_url: /^https?:\/\//.test(String(b.cta_url || '').trim()) ? str(b.cta_url, 300) : '',
  topic: isGroup(b.topic) ? b.topic : '', confirm_button: b.confirm_button === false || b.confirm_button === 0 ? 0 : 1,
  rate_per_minute: Math.min(600, Math.max(1, Number(b.rate_per_minute) || 30)),
  daily_cap: Math.min(50000, Math.max(0, Number(b.daily_cap) || 0))
});
const parseWhen = (v) => { const d = v ? new Date(v) : null; return d && !isNaN(d) && d.getTime() > Date.now() ? d : null; };

admin.get('/blasts', async (req, res, next) => {
  try { const [rows] = await pool.query('SELECT id, subject, status, topic, total, sent, failed, rate_per_minute, daily_cap, scheduled_at, created_at, started_at, finished_at FROM blasts ORDER BY id DESC'); res.json({ blasts: rows, heroPool: HERO_POOL, groups: GROUPS }); }
  catch (err) { next(err); }
});

admin.post('/blasts/preview', (req, res) => {
  const b = { ...fields(req.body || {}), id: Number(req.body?.id) || 0 }; // id keeps 'auto' image stable between preview and send
  const m = render(b, { email: req.user.email || 'you@example.com', name: req.user.name || 'Sample Name' });
  res.json({ subject: m.subject, html: m.html, text: m.text });
});

admin.post('/blasts/audience', async (req, res, next) => {
  try { const list = await buildAudience(req.body?.audience || {}); res.json({ count: list.length, sample: list.slice(0, 12) }); }
  catch (err) { next(err); }
});

admin.post('/blasts', async (req, res, next) => {
  try {
    const b = fields(req.body || {});
    if (!b.subject || !b.body) return res.status(400).json({ error: 'Subject and body required' });
    const [r] = await pool.execute('INSERT INTO blasts (subject, preheader, body, image, cta_label, cta_url, topic, confirm_button, audience, rate_per_minute, daily_cap, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [b.subject, b.preheader, b.body, b.image, b.cta_label, b.cta_url, b.topic, b.confirm_button, JSON.stringify({ ...(req.body?.audience || { source: 'both' }), topic: b.topic }), b.rate_per_minute, b.daily_cap, req.user.id || null]);
    res.status(201).json({ id: r.insertId });
  } catch (err) { next(err); }
});

admin.get('/blasts/:id', async (req, res, next) => {
  try {
    const [[b]] = await pool.query('SELECT * FROM blasts WHERE id = ?', [Number(req.params.id)]);
    if (!b) return res.status(404).json({ error: 'Not found' });
    const [st] = await pool.query('SELECT status, COUNT(*) AS n FROM blast_recipients WHERE blast_id = ? GROUP BY status', [b.id]);
    res.json({ ...b, audience: typeof b.audience === 'string' ? JSON.parse(b.audience) : b.audience, byStatus: Object.fromEntries(st.map(r => [r.status, r.n])), backend: backendName });
  } catch (err) { next(err); }
});

admin.patch('/blasts/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [[b]] = await pool.query('SELECT status FROM blasts WHERE id = ?', [id]);
    if (!b) return res.status(404).json({ error: 'Not found' });
    if (!['draft', 'scheduled'].includes(b.status)) return res.status(400).json({ error: 'Only drafts can be edited' });
    const f = fields(req.body || {});
    await pool.execute('UPDATE blasts SET subject = ?, preheader = ?, body = ?, image = ?, cta_label = ?, cta_url = ?, topic = ?, confirm_button = ?, audience = ?, rate_per_minute = ?, daily_cap = ? WHERE id = ?',
      [f.subject, f.preheader, f.body, f.image, f.cta_label, f.cta_url, f.topic, f.confirm_button, JSON.stringify({ ...(req.body?.audience || { source: 'both' }), topic: f.topic }), f.rate_per_minute, f.daily_cap, id]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

admin.delete('/blasts/:id', async (req, res, next) => {
  try {
    const [r] = await pool.execute("DELETE FROM blasts WHERE id = ? AND status IN ('draft','scheduled','done','failed')", [Number(req.params.id)]);
    res.json({ deleted: r.affectedRows });
  } catch (err) { next(err); }
});

admin.post('/blasts/:id/test', async (req, res, next) => {
  try {
    const [[b]] = await pool.query('SELECT * FROM blasts WHERE id = ?', [Number(req.params.id)]);
    if (!b) return res.status(404).json({ error: 'Not found' });
    const to = email(req.body?.to) || req.user.email;
    if (!to || to === 'token') return res.status(400).json({ error: 'No address to send the test to' });
    const m = render(b, { email: to, name: req.user.name || 'Test' });
    await deliver({ to, subject: `[TEST] ${m.subject}`, text: m.text, html: m.html });
    res.json({ ok: true, to });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

// Send now, or schedule with { scheduled_at: ISO }. /unschedule puts a
// scheduled blast back to draft.
admin.post('/blasts/:id/send', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const when = parseWhen(req.body?.scheduled_at);
    if (when) {
      const [r] = await pool.execute("UPDATE blasts SET status = 'scheduled', scheduled_at = ? WHERE id = ? AND status = 'draft'", [when, id]);
      return r.affectedRows ? res.json({ ok: true, scheduled_at: when }) : res.status(400).json({ error: 'Only a draft can be scheduled' });
    }
    const out = await startBlast(id);
    res.status(out.error ? 400 : 200).json(out);
  } catch (err) { next(err); }
});
// Manual bounce sync: POST /admin/blasts/sync-bounces { days: 30 }
admin.post('/blasts/sync-bounces', async (req, res, next) => {
  try { const out = await syncSuppression(Number(req.body?.days) || 30); res.status(out.error ? 400 : 200).json(out); }
  catch (err) { next(err); }
});

// Put failed rows back in the queue (e.g. after leaving the SES sandbox).
admin.post('/blasts/:id/requeue', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [r] = await pool.execute("UPDATE blast_recipients SET status = 'queued', error = '' WHERE blast_id = ? AND status = 'failed'", [id]);
    await pool.execute("UPDATE blasts SET failed = 0, note = NULL, status = IF(status = 'done', 'paused', status), finished_at = NULL WHERE id = ?", [id]);
    res.json({ ok: true, requeued: r.affectedRows });
  } catch (err) { next(err); }
});
admin.post('/blasts/:id/unschedule', async (req, res, next) => {
  try { await pool.execute("UPDATE blasts SET status = 'draft', scheduled_at = NULL WHERE id = ? AND status = 'scheduled'", [Number(req.params.id)]); res.json({ ok: true }); }
  catch (err) { next(err); }
});

admin.post('/blasts/:id/pause', async (req, res, next) => {
  try { await pool.execute("UPDATE blasts SET status = 'paused' WHERE id = ? AND status = 'sending'", [Number(req.params.id)]); res.json({ ok: true }); }
  catch (err) { next(err); }
});
admin.post('/blasts/:id/resume', async (req, res, next) => {
  try {
    await pool.execute('UPDATE blasts SET note = NULL WHERE id = ?', [Number(req.params.id)]); const id = Number(req.params.id); await pool.execute("UPDATE blasts SET status = 'sending' WHERE id = ? AND status = 'paused'", [id]); runBlast(id); res.json({ ok: true }); }
  catch (err) { next(err); }
});

admin.get('/blasts/:id/recipients', async (req, res, next) => {
  try {
    const args = [Number(req.params.id)]; let w = '';
    if (req.query.status) { w = ' AND status = ?'; args.push(str(req.query.status, 20)); }
    const [rows] = await pool.query(`SELECT id, email, name, status, error, sent_at FROM blast_recipients WHERE blast_id = ?${w} ORDER BY id LIMIT 5000`, args);
    res.json({ rows });
  } catch (err) { next(err); }
});

// ---- public: unsubscribe & preferences ---------------------------------------
// Unsubscribe means all groups off, everywhere.
async function unsubscribe(e) {
  await pool.execute("UPDATE contact_emails SET status = 'unsubscribed', status_at = NOW(), status_note = 'via link' WHERE email = ?", [e]);
  await pool.execute('UPDATE newsletter_subscribers SET unsubscribed_at = NOW() WHERE email = ? AND unsubscribed_at IS NULL', [e]);
  await pool.execute(`INSERT INTO mail_prefs (email, ${GROUP_KEYS.join(', ')}, source) VALUES (?, ${GROUP_KEYS.map(() => 0).join(', ')}, 'unsub')
    ON DUPLICATE KEY UPDATE ${GROUP_KEYS.map(k => `\`${k}\` = 0`).join(', ')}, source = 'unsub'`, [e]);
}

// Keep some groups, drop others. Empty selection == full unsubscribe.
async function savePrefs(e, on) {
  if (!on.length) return unsubscribe(e);
  const vals = GROUP_KEYS.map(k => (on.includes(k) ? 1 : 0));
  await pool.execute(`INSERT INTO mail_prefs (email, ${GROUP_KEYS.join(', ')}, source) VALUES (?, ${GROUP_KEYS.map(() => '?').join(', ')}, 'prefs')
    ON DUPLICATE KEY UPDATE ${GROUP_KEYS.map(k => `\`${k}\` = VALUES(\`${k}\`)`).join(', ')}, source = 'prefs'`, [e, ...vals]);
  // Still on the list: undo any earlier unsubscribe.
  await pool.execute("UPDATE contact_emails SET status = 'confirmed', status_at = NOW(), status_note = 'chose topics' WHERE email = ? AND status = 'unsubscribed'", [e]);
  await pool.execute('UPDATE newsletter_subscribers SET unsubscribed_at = NULL WHERE email = ?', [e]);
  const cols = GROUP_KEYS.map(k => `pref_${k} = ?`).join(', ');
  await pool.execute(`UPDATE newsletter_subscribers SET ${cols} WHERE email = ?`, [...vals, e]).catch(() => {});
}

async function prefsFor(e) {
  const [[row]] = await pool.query('SELECT * FROM mail_prefs WHERE email = ?', [e]);
  // No row = never narrowed it down = everything.
  return Object.fromEntries(GROUP_KEYS.map(k => [k, row ? !!row[k] : true]));
}

pub.get('/unsubscribe', async (req, res, next) => {
  try {
    const e = verifyUnsubToken(req.query.t);
    if (!e) return res.status(400).type('html').send(page('Link not valid', '<p>This link is malformed. Reply to any of our emails with "unsubscribe" and we will remove you by hand.</p>'));
    res.type('html').send(prefsPage(e, req.query.t, await prefsFor(e), false));
  } catch (err) { next(err); }
});

pub.post('/preferences', express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    const e = verifyUnsubToken(req.query.t);
    if (!e) return res.status(400).type('html').send(page('Link not valid', '<p>This link is malformed.</p>'));
    const raw = req.body?.g; const on = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter(isGroup);
    await savePrefs(e, on);
    if (!on.length) return res.type('html').send(page('You are unsubscribed', `<p><strong>${esc(e)}</strong> will not receive further mailings from us.</p><p>Changed your mind? <a href="https://tug202.org/support">Sign up again</a> any time.</p>`));
    res.type('html').send(prefsPage(e, req.query.t, await prefsFor(e), true));
  } catch (err) { next(err); }
});
// "Keep me on the list": flips the address to confirmed in the CRM (and the
// subscriber list), and stamps the blast recipient row so the blast page can
// count confirmations. Idempotent; a GET so it's one click from the email.
pub.get('/confirm', async (req, res, next) => {
  try {
    const t = verifyConfirmToken(req.query.t);
    if (!t) return res.status(400).type('html').send(page('Link not valid', '<p>This confirmation link is malformed. Reply to any of our emails and we will note it by hand.</p>'));
    const e = t.email;
    await pool.execute("UPDATE contact_emails SET status = 'confirmed', status_at = NOW(), status_note = 'clicked keep-me' WHERE email = ? AND status NOT IN ('unsubscribed')", [e]);
    await pool.execute('UPDATE newsletter_subscribers SET confirmed_at = COALESCE(confirmed_at, NOW()) WHERE email = ?', [e]).catch(() => {});
    if (t.blastId) await pool.execute("UPDATE blast_recipients SET status = 'confirmed', confirmed_at = NOW() WHERE blast_id = ? AND email = ? AND status = 'sent'", [t.blastId, e]);
    res.type('html').send(page('Thank you — you are on the list', `<p><strong>${e.replace(/</g, '&lt;')}</strong> is confirmed. We send a few updates a year: cruises, work parties, and the occasional ask for help keeping Comanche running.</p><p>See what the ship is up to at <a href="https://tug202.org/news">tug202.org/news</a>, or <a href="https://tug202.org/support">chip in for fuel</a>.</p>`));
  } catch (err) { next(err); }
});

// RFC 8058 one-click (mail clients POST here); also the "unsubscribe from
// everything" button on the preference page, which wants a page back.
pub.post('/unsubscribe', express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    const e = verifyUnsubToken(req.query.t);
    if (e) await unsubscribe(e);
    if (String(req.body?.['List-Unsubscribe'] || '').length || !req.get('accept')?.includes('text/html')) return res.status(200).end();
    res.type('html').send(page('You are unsubscribed', `<p><strong>${esc(e || '')}</strong> will not receive further mailings from us.</p><p>Changed your mind? <a href="https://tug202.org/support">Sign up again</a> any time.</p>`));
  } catch (err) { next(err); }
});

// ---- public: SES events via SNS ------------------------------------------------
pub.post('/ses/events', express.text({ type: '*/*', limit: '256kb' }), async (req, res, next) => {
  try {
    let msg; try { msg = JSON.parse(req.body); } catch { return res.status(400).end(); }
    // Verify the SNS signature so nobody can forge bounces.
    const MessageValidator = require('sns-validator');
    await new Promise((ok, bad) => new MessageValidator().validate(msg, err => err ? bad(err) : ok()));

    if (msg.Type === 'SubscriptionConfirmation') {
      if (!/^https:\/\/sns\.[a-z0-9-]+\.amazonaws\.com\//.test(msg.SubscribeURL)) return res.status(400).end();
      https.get(msg.SubscribeURL, r => r.resume()).on('error', () => {});
      console.log('[ses] SNS subscription confirmed');
      return res.status(200).end();
    }
    if (msg.Type !== 'Notification') return res.status(200).end();

    let ev; try { ev = JSON.parse(msg.Message); } catch { return res.status(200).end(); }
    const type = (ev.eventType || ev.notificationType || '').toLowerCase();
    const mid = ev.mail?.messageId || null;
    const recips = type === 'bounce' ? (ev.bounce?.bouncedRecipients || []).map(r => r.emailAddress)
      : type === 'complaint' ? (ev.complaint?.complainedRecipients || []).map(r => r.emailAddress)
      : (ev.mail?.destination || []);
    for (const raw of recips) {
      const e = String(raw).toLowerCase();
      await pool.execute('INSERT INTO ses_events (event_type, message_id, email, detail) VALUES (?, ?, ?, ?)', [type, mid, e, JSON.stringify(ev).slice(0, 60000)]);
      if (type === 'bounce' && (ev.bounce?.bounceType === 'Permanent' || /Undetermined/i.test(ev.bounce?.bounceType || ''))) {
        await pool.execute("UPDATE contact_emails SET status = 'bounced', status_at = NOW(), status_note = ? WHERE email = ?", [str(`SES ${ev.bounce?.bounceSubType || ''}`, 300), e]);
        await pool.execute("UPDATE blast_recipients SET status = 'bounced' WHERE email = ? AND status = 'sent'", [e]);
      } else if (type === 'complaint') {
        await unsubscribe(e);
        await pool.execute("UPDATE contact_emails SET status_note = 'complaint' WHERE email = ?", [e]);
        await pool.execute("UPDATE blast_recipients SET status = 'complained' WHERE email = ? AND status = 'sent'", [e]);
      }
    }
    res.status(200).end();
  } catch (err) { console.error('[ses:events]', err.message); res.status(400).end(); }
});

module.exports = { admin, pub, startBlast, buildAudience, syncSuppression, savePrefs, unsubscribeAll: unsubscribe };
