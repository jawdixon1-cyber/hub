import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { personalAccount, isPersonal, imapInbox, imapThread, imapArchive, imapTrash, imapLabels, imapTag, imapSend, imapSearch, imapMakeLabel, imapUnsubInfo, imapArchiveFrom, imapLabelCounts } from '../lib/gmailImap.js';

// Gmail for the Work email step (owner only).
//   GET  /api/gmail?action=accounts            → connected inboxes
//   GET  /api/gmail?action=connect&returnTo=/… → Google sign-in URL for one more inbox
//   GET  /api/gmail-callback                   → Google sends the user back here
//   GET  /api/gmail?action=inbox&account=…     → inbox threads, sorted into reply / archive / fyi
//   GET  /api/gmail?action=thread&account=…&id=… → full thread text
//   POST /api/gmail?action=archive|unarchive   → { account, ids: [] }
//   POST /api/gmail?action=draft               → Claude reply draft (only when Jude taps the button)
//   POST /api/gmail?action=send                → reply in the thread (only on Jude's tap)
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GMAIL_TOKEN_KEY (64 hex chars; encrypts stored tokens).

// Gmail + read-only Calendar (the Plan page reads the work calendar through this same sign-in).
const SCOPE = 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar.readonly';
const ACCT = 'gmail-acct:';
const STATE = 'gmail-oauth-state:';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';

/* ── token encryption (tokens live in app_state, so never store them in plain text) ── */
function key() {
  const k = process.env.GMAIL_TOKEN_KEY || '';
  if (!/^[0-9a-f]{64}$/i.test(k)) throw Object.assign(new Error('GMAIL_TOKEN_KEY is missing on the Hub server.'), { status: 503, setup: true });
  return Buffer.from(k, 'hex');
}
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}
function decrypt(blob) {
  const [iv, tag, enc] = String(blob).split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

/* ── OAuth ── */
// The callback address must match one registered in Google Cloud exactly. Locally the
// Vite proxy rewrites Host to :3001, so take the page's own origin from Referer, allowlisted.
const ORIGINS = ['http://localhost:5173', 'https://hub.heyjudeslawncare.com'];
function siteOrigin(req) {
  try {
    const o = new URL(req.headers.referer || '').origin;
    if (ORIGINS.includes(o)) return o;
  } catch { /* fall through */ }
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const o = `${proto}://${host}`;
  return ORIGINS.includes(o) ? o : ORIGINS[1];
}
const redirectFor = (origin) => `${origin}/api/gmail-callback`;

async function googleToken(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, ...params }),
  });
  const b = await r.json();
  if (!r.ok) throw Object.assign(new Error(b.error_description || b.error || 'Google sign-in failed'), { status: 502 });
  return b;
}

const tokenCache = new Map(); // account → { token, exp }
export async function accessToken(db, account) {
  const hit = tokenCache.get(account);
  if (hit && hit.exp > Date.now() + 60e3) return hit.token;
  const { data } = await db.from('app_state').select('value').eq('key', ACCT + account).maybeSingle();
  if (!data?.value?.refresh) throw Object.assign(new Error(`${account} isn't connected. Connect it again.`), { status: 401, reconnect: true });
  let t;
  try {
    t = await googleToken({ grant_type: 'refresh_token', refresh_token: decrypt(data.value.refresh) });
  } catch (e) {
    throw Object.assign(new Error(`Google sign-in for ${account} expired. Connect it again.`), { status: 401, reconnect: true, cause: e });
  }
  tokenCache.set(account, { token: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 });
  return t.access_token;
}

export async function gmail(db, account, path, opts = {}) {
  const token = await accessToken(db, account);
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${GMAIL}${path}`, {
      ...opts,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    const b = await r.json().catch(() => ({}));
    const quota = r.status === 429 || (r.status === 403 && /quota|rate ?limit/i.test(b.error?.message || ''));
    if (quota && attempt < 3) { await new Promise((ok) => setTimeout(ok, 1500 * (attempt + 1))); continue; }
    if (quota) throw Object.assign(new Error('Gmail says slow down (too many requests this minute). Wait a minute and tap refresh.'), { status: 429 });
    if (!r.ok) throw Object.assign(new Error(b.error?.message || `Gmail error ${r.status}`), { status: r.status === 401 ? 401 : 502 });
    return b;
  }
}

const META_CACHE = new Map();
async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n]).catch((e) => ({ error: e.message })); }
  }));
  return out;
}

/* ── message parsing ── */
const header = (msg, name) => (msg.payload?.headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';
const b64 = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const addr = (s) => (String(s).match(/<([^>]+)>/)?.[1] || String(s)).trim().toLowerCase();
const nameOf = (s) => String(s).replace(/<[^>]+>/, '').replace(/"/g, '').trim() || addr(s);

function htmlToText(html) {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n').trim();
}
function bodyText(payload) {
  let plain = '', html = '';
  const walk = (p) => {
    if (!p) return;
    if (p.mimeType === 'text/plain' && p.body?.data && !plain) plain = b64(p.body.data);
    else if (p.mimeType === 'text/html' && p.body?.data && !html) html = b64(p.body.data);
    (p.parts || []).forEach(walk);
  };
  walk(payload);
  return (plain || htmlToText(html)).trim();
}
// The email's own HTML (shown in a locked-down frame, like Gmail). Capped so huge emails don't stall.
function bodyHtml(payload) {
  let html = '';
  const walk = (p) => { if (!p || html) return; if (p.mimeType === 'text/html' && p.body?.data) html = b64(p.body.data); (p.parts || []).forEach(walk); };
  walk(payload);
  return html.length > 400000 ? '' : html;
}
// Drop the quoted earlier emails ("On Mon, X wrote:" and "> " lines) so each message shows only what's new.
function stripQuoted(text) {
  const cut = text.search(/\n(On .{5,200}wrote:|-{2,}\s*Original Message|From: .+\nSent: )/i);
  const t = cut > 0 ? text.slice(0, cut) : text;
  return t.split('\n').filter((l) => !/^>/.test(l)).join('\n').trim();
}

/* ── triage (no AI: Gmail's own categories and headers) ── */
const NOREPLY = /(no-?reply|do-?not-?reply|notifications?@|mailer-daemon|alerts?@|news(letter)?@|updates?@|info@.*(mail|send)|bounce)/i;
// Bills, invoices, failed payments, tax forms: never bulk-archived. (Plain receipts and order emails don't count.)
const MONEY = /\b(invoice|bill(ing)? (is )?(ready|due|available)|your bill|payment (due|failed|declined|reminder|overdue)|past due|overdue|amount due|balance due|statement (is )?(ready|available)|autopay|card (was )?declined|1099|w-?9|tax (form|notice|return))\b/i;
// Order confirmations, shipping, deliveries, receipts, refund notices: nothing to reply to.
const ORDERS = /\b(order\s*#?\s*\d|your order|order (confirmed|confirmation|received|update)|shipment|shipped|has shipped|out for delivery|delivered|tracking|receipt|refund (notification|issued|processed)|payment received|thank you for your (order|purchase|business))/i;
function bucket(t, me) {
  if (addr(t.lastFrom) === me) return 'waiting';
  if (MONEY.test(`${t.subject} ${t.snippet}`)) return 'money';
  if (ORDERS.test(t.subject || '')) return 'orders';
  const labels = t.labels;
  if (labels.some((l) => /^CATEGORY_(PROMOTIONS|SOCIAL|UPDATES|FORUMS)$/.test(l))) return 'archive';
  if (t.unsubscribe || NOREPLY.test(addr(t.lastFrom))) return 'archive';
  return 'reply';
}

/* ── Jude's own Gmail labels ("1 Jude", "2 Waiting", "3 Returns", "4 Newsletters"): match by word ── */
const TAGS = [['jude', /\bjude\b|^to ?do$/i], ['waiting', /waiting/i], ['returns', /return/i], ['receipts', /^\W*\d*\s*receipts?$/i], ['newsletters', /newsletter/i]];
const pickTags = (names) => TAGS.map(([key, re]) => ({ key, name: names.find((n) => re.test(n)) })).filter((x) => x.name);
const RETURNS = /\breturns?\b|\brma\b|return label|refund/i;
// Free rule-based suggestion (no AI): which of your labels this email probably belongs in.
function suggestTag(row, b) {
  if (RETURNS.test(`${row.subject} ${row.snippet}`)) return 'returns';
  if (b === 'waiting') return 'waiting';
  if (b === 'money' || b === 'orders') return 'receipts';
  if (b === 'archive') return 'newsletters';
  if (b === 'reply') return 'jude';
  return null;
}
const withTags = (row, b, tags, has) => {
  const key = suggestTag(row, b);
  return { tags: has, suggest: tags.find((x) => x.key === key)?.name || null };
};

/* ── Shared tags: one list for both inboxes (app_state mail-tags). Each tag is a real Gmail label in every inbox. ── */
const TAGS_KEY = 'mail-tags';
async function oauthAccounts(db) {
  const { data } = await db.from('app_state').select('key').like('key', `${ACCT}%`);
  return (data || []).map((r) => r.key.slice(ACCT.length));
}
async function sharedTags(db) {
  const { data } = await db.from('app_state').select('value').eq('key', TAGS_KEY).maybeSingle();
  if (Array.isArray(data?.value?.tags)) return data.value.tags;
  // First time: start from the labels you already use (Jude / Waiting / Returns / Receipts / Newsletters).
  const names = new Set();
  for (const a of await oauthAccounts(db)) {
    const { labels = [] } = await gmail(db, a, '/labels').catch(() => ({}));
    pickTags(labels.filter((l) => l.type === 'user').map((l) => l.name)).forEach((x) => names.add(x.name));
  }
  if (personalAccount()) pickTags(await imapLabels().catch(() => [])).forEach((x) => names.add(x.name));
  return [...names].map((name) => ({ name }));
}
// Make sure a label exists in one inbox; returns its Gmail id (API accounts).
async function ensureLabel(db, account, name) {
  if (isPersonal(account)) { await imapMakeLabel(name); return name; }
  const { labels = [] } = await gmail(db, account, '/labels');
  const hit = labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (hit) return hit.id;
  const made = await gmail(db, account, '/labels', { method: 'POST', body: JSON.stringify({ name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }) });
  return made.id;
}
async function handleTags(req, res, db) {
  if (req.method === 'GET') return res.json({ tags: await sharedTags(db) });
  const tags = (Array.isArray(req.body?.tags) ? req.body.tags : [])
    .map((t) => ({ name: String(t?.name || '').trim().slice(0, 40), color: String(t?.color || '').slice(0, 20) }))
    .filter((t, i, a) => t.name && !/^(inbox|sent|trash|spam|draft|starred|important)$/i.test(t.name) && a.findIndex((x) => x.name.toLowerCase() === t.name.toLowerCase()) === i);
  const org = (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
  await db.from('app_state').upsert({ key: TAGS_KEY, value: { tags, at: new Date().toISOString() }, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
  // Sync: every tag becomes a Gmail label in every inbox.
  const accts = [...await oauthAccounts(db), ...(personalAccount() ? [personalAccount().user] : [])];
  const errors = [];
  for (const a of accts) for (const t of tags) await ensureLabel(db, a, t.name).catch((e) => errors.push(`${a}: ${t.name} (${e.message})`));
  res.json({ ok: true, tags, synced: accts.length, errors });
}
const tagObjs = (names) => {
  // Map shared tag names onto the suggestion keys (jude / waiting / returns / receipts / newsletters).
  const picked = pickTags(names);
  const refunds = names.find((n) => /refund/i.test(n));
  if (refunds && !picked.some((x) => x.key === 'returns')) picked.push({ key: 'returns', name: refunds });
  return picked;
};

/* ── Unsubscribe: one-click when the sender supports it, else hand back the link. Then archive their inbox mail
   and remember them in app_state mail-removed so the nightly sweeper keeps them out. ── */
const REMOVED_KEY = 'mail-removed';
async function handleUnsubscribe(req, res, db) {
  const account = String(req.body?.account || '').toLowerCase();
  const id = String(req.body?.id || '');
  let info;
  if (isPersonal(account)) info = await imapUnsubInfo(id);
  else {
    const t = await gmail(db, account, `/threads/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=List-Unsubscribe&metadataHeaders=List-Unsubscribe-Post`);
    const msgs = (t.messages || []).filter((m) => addr(header(m, 'From')) !== account);
    const m = [...msgs].reverse().find((x) => header(x, 'List-Unsubscribe')) || msgs[msgs.length - 1];
    info = m ? { from: addr(header(m, 'From')), name: nameOf(header(m, 'From')), unsub: header(m, 'List-Unsubscribe'), unsubPost: header(m, 'List-Unsubscribe-Post') } : {};
  }
  if (!info?.from) return res.status(404).json({ error: "Couldn't tell who sent it." });
  const links = [...String(info.unsub || '').matchAll(/<([^>]+)>/g)].map((x) => x[1]);
  const web = links.find((u) => /^https:\/\//i.test(u));
  const mailto = links.find((u) => /^mailto:/i.test(u));
  let method = 'none'; let url = '';
  if (web && /one-click/i.test(info.unsubPost || '')) {
    const r = await fetch(web, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click', redirect: 'follow', signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (r && r.status < 400) method = 'done';
    else { method = 'link'; url = web; }
  } else if (web) { method = 'link'; url = web; } else if (mailto) { method = 'mailto'; url = mailto; }
  // Archive everything from them in this inbox now.
  let archived = 0;
  if (isPersonal(account)) archived = await imapArchiveFrom(info.from).catch(() => 0);
  else {
    const { messages = [] } = await gmail(db, account, `/messages?maxResults=500&q=${encodeURIComponent(`in:inbox from:${info.from}`)}`);
    if (messages.length) await gmail(db, account, '/messages/batchModify', { method: 'POST', body: JSON.stringify({ ids: messages.map((x) => x.id), removeLabelIds: ['INBOX'] }) });
    archived = messages.length;
  }
  const { data: row } = await db.from('app_state').select('value').eq('key', REMOVED_KEY).maybeSingle();
  const list = (Array.isArray(row?.value) ? row.value : []).filter((x) => !(x.from === info.from && x.account === account));
  list.unshift({ from: info.from, name: info.name, account, method, at: new Date().toISOString() });
  const org = (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
  await db.from('app_state').upsert({ key: REMOVED_KEY, value: list.slice(0, 500), ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
  res.json({ ok: true, from: info.from, name: info.name, method, url, archived });
}
// Sidebar counts: each shared tag (+ its sub-labels) across both inboxes. { tags: { Newsletters: { n, sub: { 'Alex Hormozi': 43 } } } }
async function handleTagCounts(req, res, db) {
  const names = (await sharedTags(db)).map((t) => t.name);
  const out = Object.fromEntries(names.map((n) => [n, { n: 0, sub: {} }]));
  const add = (label, count) => {
    const top = names.find((n) => label.toLowerCase() === n.toLowerCase() || label.toLowerCase().startsWith(`${n.toLowerCase()}/`));
    if (!top) return;
    const rest = label.slice(top.length + 1);
    if (rest) out[top].sub[rest] = (out[top].sub[rest] || 0) + count; else out[top].n += count;
  };
  await Promise.all([
    ...(await oauthAccounts(db)).map(async (a) => {
      const { labels = [] } = await gmail(db, a, '/labels').catch(() => ({}));
      const mine = labels.filter((l) => l.type === 'user' && names.some((n) => l.name.toLowerCase() === n.toLowerCase() || l.name.toLowerCase().startsWith(`${n.toLowerCase()}/`)));
      await pool(mine, 6, async (l) => { const d = await gmail(db, a, `/labels/${l.id}`).catch(() => ({})); add(l.name, d.threadsTotal || 0); });
    }),
    (async () => {
      if (!personalAccount()) return;
      const all = await imapLabels().catch(() => []);
      const mine = all.filter((p) => names.some((n) => p.toLowerCase() === n.toLowerCase() || p.toLowerCase().startsWith(`${n.toLowerCase()}/`)));
      const c = await imapLabelCounts(mine).catch(() => ({}));
      for (const [p, n] of Object.entries(c)) add(p, n);
    })(),
  ]);
  res.json({ tags: out });
}

async function handleRemoved(req, res, db) {
  const { data: row } = await db.from('app_state').select('value').eq('key', REMOVED_KEY).maybeSingle();
  let list = Array.isArray(row?.value) ? row.value : [];
  if (req.method === 'POST' && req.body?.restore) {
    list = list.filter((x) => !(x.from === req.body.restore && x.account === String(req.body.account || '').toLowerCase()));
    await db.from('app_state').update({ value: list }).eq('key', REMOVED_KEY);
  }
  res.json({ list });
}

/* ── handlers ── */
async function handleAccounts(req, res, db) {
  const { data } = await db.from('app_state').select('key, value').like('key', `${ACCT}%`);
  const accounts = (data || []).map((r) => ({ email: r.key.slice(ACCT.length), kind: 'oauth', connectedAt: r.value?.at }));
  const personal = personalAccount();
  if (personal) accounts.push({ email: personal.user, kind: 'imap', personal: true });
  res.json({ accounts, personalSetup: !personal });
}

async function handleConnect(req, res, db, user) {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return res.status(503).json({ error: 'GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set on the Hub server.', setup: true });
  }
  key(); // make sure tokens can be stored before sending Jude to Google
  const state = crypto.randomBytes(24).toString('hex');
  const returnTo = String(req.query?.returnTo || '/');
  const origin = siteOrigin(req);
  // app_state rows need an org_id: use the owner's org (carried through to the callback).
  const { data: mem } = await db.from('org_members').select('org_id').eq('user_id', user.id).limit(1).maybeSingle();
  if (!mem?.org_id) return res.status(500).json({ error: "Couldn't find your Hub organization." });
  const { error: stErr } = await db.from('app_state').upsert({ key: STATE + state, org_id: mem.org_id, value: { at: Date.now(), origin, orgId: mem.org_id, returnTo: returnTo.startsWith('/') ? returnTo : '/' } }, { onConflict: 'key' });
  if (stErr) return res.status(500).json({ error: `Couldn't start sign-in: ${stErr.message}` });
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectFor(origin),
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent select_account',
    state,
  });
  res.json({ url });
}

async function handleCallback(req, res, db) {
  const { code, state, error } = req.query || {};
  const { data: st } = state ? await db.from('app_state').select('value').eq('key', STATE + state).maybeSingle() : { data: null };
  if (state) await db.from('app_state').delete().eq('key', STATE + state);
  const origin = ORIGINS.includes(st?.value?.origin) ? st.value.origin : '';
  const back = (msg) => res.redirect(302, `${origin}${st?.value?.returnTo || '/'}${msg ? `?gmail=${encodeURIComponent(msg)}` : ''}`);
  if (!st?.value || Date.now() - st.value.at > 15 * 60e3) return back('Sign-in link expired. Try Connect again.');
  if (error || !code) return back(error === 'access_denied' ? 'Google sign-in was cancelled.' : 'Google sign-in failed.');
  try {
    const t = await googleToken({ grant_type: 'authorization_code', code, redirect_uri: redirectFor(origin || ORIGINS[1]) });
    if (!t.refresh_token) return back('Google did not return a long-term sign-in. Remove the Hub app at myaccount.google.com/permissions and connect again.');
    const profile = await fetch(`${GMAIL}/profile`, { headers: { Authorization: `Bearer ${t.access_token}` } }).then((r) => r.json());
    const email = String(profile.emailAddress || '').toLowerCase();
    if (!email) return back('Could not read the Gmail address.');
    const { error: saveErr } = await db.from('app_state').upsert({ key: ACCT + email, org_id: st.value.orgId, value: { refresh: encrypt(t.refresh_token), at: new Date().toISOString() } }, { onConflict: 'key' });
    if (saveErr) return back(`Couldn't save the connection: ${saveErr.message}`);
    tokenCache.set(email, { token: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 });
    return back('');
  } catch (e) {
    console.error('[gmail callback]', e.message);
    return back(e.message);
  }
}

export async function handleInbox(req, res, db) {
  const account = String(req.query?.account || '').toLowerCase();
  const want = String(req.query?.label || '');
  const search = String(req.query?.q || '').slice(0, 200);
  const [{ labels: allLabels = [] }, shared] = await Promise.all([
    gmail(db, account, '/labels').catch(() => ({ labels: [] })),
    sharedTags(db),
  ]);
  const userLabels = allLabels.filter((l) => l.type === 'user');
  const sharedNames = shared.map((t) => t.name);
  // A tag view (e.g. Waiting) lists everything with that label, in the inbox or not.
  const wantId = search ? 'search' : want ? userLabels.find((l) => l.name.toLowerCase() === want.toLowerCase())?.id : 'INBOX';
  if (!wantId) return res.json({ threads: [], tags: sharedNames, failed: 0 });
  // A tag view also pulls its sub-labels (Newsletters/Alex Hormozi …), newest first, no duplicates.
  const subLabels = want && !search ? userLabels.filter((l) => l.name.toLowerCase().startsWith(`${want.toLowerCase()}/`)) : [];
  let threads = [];
  // (Work Gmail has no inbox tabs, so its plain inbox is everything in INBOX.)
  if (search) ({ threads = [] } = await gmail(db, account, `/threads?q=${encodeURIComponent(search)}&maxResults=50`));
  else {
    const lists = await Promise.all([wantId, ...subLabels.map((l) => l.id)].map((id) => gmail(db, account, `/threads?labelIds=${encodeURIComponent(id)}&maxResults=${subLabels.length ? 15 : 40}`).then((r) => r.threads || []).catch(() => [])));
    const seen = new Set();
    threads = lists.flat().filter((t) => !seen.has(t.id) && seen.add(t.id)).slice(0, 60);
  }
  const tags = tagObjs(sharedNames);
  const nameById = Object.fromEntries(userLabels.map((l) => [l.id, l.name]));
  // Thread details are cached until the thread changes (historyId) — saves most of Gmail's per-minute quota.
  const meta = await pool(threads, 8, async (th) => {
    const ck = `${account}:${th.id}:${th.historyId}`;
    if (META_CACHE.has(ck)) return META_CACHE.get(ck);
    const m = await gmail(db, account, `/threads/${th.id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=List-Unsubscribe`);
    if (META_CACHE.size > 3000) META_CACHE.clear();
    META_CACHE.set(ck, m);
    return m;
  });
  const out = [];
  for (const t of meta) {
    if (!t?.messages?.length) continue;
    const inInbox = t.messages.filter((m) => (m.labelIds || []).includes('INBOX'));
    const last = t.messages[t.messages.length - 1];
    const firstIn = inInbox[0] || last;
    const labels = [...new Set(t.messages.flatMap((m) => m.labelIds || []))];
    const row = {
      id: t.id,
      subject: header(firstIn, 'Subject') || '(no subject)',
      lastFrom: header(last, 'From'),
      fromName: nameOf(header(last, 'From')),
      // the other person (first sender that isn't us)
      contact: nameOf(t.messages.map((m) => header(m, 'From')).find((f) => addr(f) !== account) || header(last, 'To')),
      snippet: (last.snippet || '').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
      at: new Date(Number(last.internalDate)).toISOString(),
      count: t.messages.length,
      unread: labels.includes('UNREAD'),
      labels,
      unsubscribe: t.messages.some((m) => !!header(m, 'List-Unsubscribe')),
    };
    row.bucket = bucket(row, account);
    Object.assign(row, withTags(row, row.bucket, tags, labels.map((id) => nameById[id]).filter((n) => sharedNames.includes(n))));
    row.inInbox = labels.includes('INBOX');
    row.cat = labels.some((l) => /^CATEGORY_(PROMOTIONS|SOCIAL|UPDATES|FORUMS)$/.test(l)); // Gmail's other tabs (not Primary)
    if (want) row.sub = labels.map((id) => nameById[id]).find((n) => n && n.toLowerCase().startsWith(`${want.toLowerCase()}/`))?.split('/').slice(1).join('/') || '';
    delete row.labels;
    out.push(row);
  }
  out.sort((a, b) => new Date(b.at) - new Date(a.at));
  res.json({ threads: out, tags: sharedNames, failed: meta.filter((m) => m?.error).length });
}

// Add or remove one of your labels on threads: { account, ids, name, remove }.
async function handleTag(req, res, db) {
  const { account, ids, name, remove } = req.body || {};
  const list = (Array.isArray(ids) ? ids : []).filter((x) => /^[0-9a-f]+$/i.test(x)).slice(0, 200);
  if (!list.length || !name) return res.status(400).json({ error: 'ids and name required' });
  const acct = String(account).toLowerCase();
  const labelId = await ensureLabel(db, acct, String(name));
  // move: tag it AND take it out of the inbox (e.g. "Move to Waiting").
  const move = !remove && !!req.body?.move;
  const body = JSON.stringify(remove ? { removeLabelIds: [labelId] } : { addLabelIds: [labelId], ...(move ? { removeLabelIds: ['INBOX'] } : {}) });
  const r = await pool(list, 6, (id) => gmail(db, acct, `/threads/${id}/modify`, { method: 'POST', body }));
  res.json({ ok: true, failed: r.filter((x) => x?.error).length });
}

async function handleThread(req, res, db) {
  const account = String(req.query?.account || '').toLowerCase();
  const id = String(req.query?.id || '');
  if (!/^[0-9a-f]+$/i.test(id)) return res.status(400).json({ error: 'Bad thread id' });
  const t = await gmail(db, account, `/threads/${id}?format=full`);
  res.json({
    id: t.id,
    messages: (t.messages || []).map((m) => {
      const full = bodyText(m.payload);
      return {
        id: m.id,
        from: header(m, 'From'),
        fromName: nameOf(header(m, 'From')),
        mine: addr(header(m, 'From')) === account,
        to: header(m, 'To'),
        subject: header(m, 'Subject'),
        messageId: header(m, 'Message-ID') || header(m, 'Message-Id'),
        references: header(m, 'References'),
        at: new Date(Number(m.internalDate)).toISOString(),
        text: stripQuoted(full).slice(0, 20000) || full.slice(0, 20000),
        html: bodyHtml(m.payload),
        attachments: [],
      };
    }),
  });
}

async function handleArchive(req, res, db, undo) {
  const { account, ids } = req.body || {};
  const list = (Array.isArray(ids) ? ids : []).filter((x) => /^[0-9a-f]+$/i.test(x)).slice(0, 200);
  if (!list.length) return res.status(400).json({ error: 'ids required' });
  const body = JSON.stringify(undo ? { addLabelIds: ['INBOX'] } : { removeLabelIds: ['INBOX'] });
  const r = await pool(list, 6, (id) => gmail(db, String(account).toLowerCase(), `/threads/${id}/modify`, { method: 'POST', body }));
  res.json({ ok: true, failed: r.filter((x) => x?.error).length });
}

// Trash = Gmail's Trash (emptied after 30 days); untrash puts it back.
async function handleTrash(req, res, db, undo) {
  const { account, ids } = req.body || {};
  const list = (Array.isArray(ids) ? ids : []).filter((x) => /^[0-9a-f]+$/i.test(x)).slice(0, 200);
  if (!list.length) return res.status(400).json({ error: 'ids required' });
  const r = await pool(list, 6, (id) => gmail(db, String(account).toLowerCase(), `/threads/${id}/${undo ? 'untrash' : 'trash'}`, { method: 'POST' }));
  res.json({ ok: true, failed: r.filter((x) => x?.error).length });
}

const DRAFT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['needs_reply', 'draft'],
  properties: {
    needs_reply: { type: 'boolean', description: 'False if the last email needs no answer (receipt, notification, "thanks", newsletter).' },
    draft: { type: 'string', description: 'The reply body only (no subject line). Empty string if needs_reply is false.' },
  },
};
const DRAFT_RULES = `You draft email replies for Jude, owner of Hey Jude's Lawn Care in Rock Hill, SC (lawn mowing plans, one-time cleanups, Christmas lights installs). Jude reviews every draft before it sends.

How Jude emails: friendly, plain, short. Start with "Hi <first name>," on its own line. A few short sentences or short paragraphs. End with:
Thanks,
Jude

Rules:
- Say "clients", never "customers".
- Never invent prices, dates, times, or details that aren't in the thread. If the reply needs one, put a placeholder in brackets, e.g. [day] or [price], so Jude fills it in.
- Never promise things that might not stay true: no "same crew every time", "no commitment", "cancel anytime", guaranteed arrival times.
- Patios, walls, fire pits and other hardscaping: be interested and offer to take a look, but don't promise the work.
- Vendors, suppliers, and sales pitches: be polite and brief.`;

async function handleDraft(req, res) {
  const { messages, account } = req.body || {};
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: 'messages required' });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY is not set on the Hub server.' });
  const thread = messages.slice(-6).map((m) => {
    const when = new Date(m.at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return `--- ${m.mine ? 'Jude' : m.fromName} <${m.mine ? account : (m.from.match(/<([^>]+)>/)?.[1] || m.from)}>, ${when}\nSubject: ${m.subject}\n\n${String(m.text || '').slice(0, 4000)}`;
  }).join('\n\n');
  const today = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric' });
  const lastMine = messages[messages.length - 1]?.mine;
  const client = new Anthropic();
  try {
    const response = await client.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 4000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: DRAFT_SCHEMA } },
      system: DRAFT_RULES,
      messages: [{ role: 'user', content: `Today is ${today}. Email thread (oldest first):\n\n${thread}\n\n${lastMine ? "Jude sent the last email and hasn't heard back. Draft a short, friendly follow-up." : "Draft Jude's reply to the last email."}` }],
    });
    if (response.stop_reason === 'refusal') return res.status(422).json({ error: 'Claude declined to draft this one. Write it by hand.' });
    const text = response.content.find((b) => b.type === 'text')?.text;
    if (!text) return res.status(502).json({ error: 'No draft came back. Try again.' });
    return res.json(JSON.parse(text));
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return res.status(500).json({ error: 'The Claude API key on the Hub server is invalid.' });
    if (err instanceof Anthropic.RateLimitError) return res.status(429).json({ error: 'Too many drafts at once. Try again in a minute.' });
    if (err instanceof Anthropic.APIError) return res.status(502).json({ error: `Claude API error ${err.status}: ${err.message}` });
    console.error('[gmail draft]', err);
    return res.status(500).json({ error: err.message || 'Draft failed' });
  }
}

// RFC 2047 encode a header value if it has non-ASCII characters.
const encHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

async function handleSend(req, res, db) {
  const { account, threadId, to, subject, inReplyTo, references, content } = req.body || {};
  const acct = String(account || '').toLowerCase();
  const text = String(content || '').trim();
  if (!/^[0-9a-f]+$/i.test(String(threadId || ''))) return res.status(400).json({ error: 'Bad threadId' });
  if (!text) return res.status(400).json({ error: 'Message is empty' });
  if (!to || /[\r\n]/.test(to + subject + inReplyTo + references)) return res.status(400).json({ error: 'Bad headers' });
  const subj = /^re:/i.test(subject || '') ? subject : `Re: ${subject || ''}`;
  const lines = [
    `From: ${acct}`,
    `To: ${to}`,
    `Subject: ${encHeader(subj)}`,
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : null,
    inReplyTo ? `References: ${[references, inReplyTo].filter(Boolean).join(' ')}` : null,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(text, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n'),
  ].filter((l) => l !== null).join('\r\n');
  const raw = Buffer.from(lines, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sent = await gmail(db, acct, '/messages/send', { method: 'POST', body: JSON.stringify({ raw, threadId }) });
  res.json({ ok: true, id: sent.id });
}

// Receipt check for the P&L "Fix in QuickBooks" box: find the email receipt for each purchase
// (same amount, within a few days) in the work Gmail and pull out what was bought.
// Body: { items: [{ key, date: 'YYYY-MM-DD', amount }] } → { results: { [key]: { found, subject, from, date, items[], url } } }
async function handleReceiptCheck(req, res, db) {
  const { data } = await db.from('app_state').select('key').like('key', `${ACCT}%`);
  const accounts = (data || []).map((r) => r.key.slice(ACCT.length));
  const account = accounts.find((a) => !/gmail\.com$/i.test(a)) || accounts[0];
  if (!account) return res.status(400).json({ error: 'Connect your work Gmail in the Hub first (Connections).' });
  const items = (Array.isArray(req.body?.items) ? req.body.items : []).slice(0, 40);
  const day = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10).replace(/-/g, '/'); };
  const NAV = /^(TOOLS|BATHROOM|DAILY DEALS|APPLIANCES|MY ACCOUNT|CONTACT US|FIND A STORE|PRIVACY|ORDER|SUBTOTAL|TOTAL|TAX|PAYMENT|QTY|ITEM|SHIPPING|BILLING|RETURN)/i;
  const out = {};
  await pool(items, 4, async (it) => {
    const amt = Math.abs(Number(it.amount) || 0).toFixed(2);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(it.date)) || amt === '0.00') { out[it.key] = { found: false }; return; }
    const q = `"${amt}" after:${day(it.date, -4)} before:${day(it.date, 4)} -in:sent`;
    const { messages = [] } = await gmail(db, account, `/messages?maxResults=3&q=${encodeURIComponent(q)}`);
    if (!messages.length) { out[it.key] = { found: false }; return; }
    const m = await gmail(db, account, `/messages/${messages[0].id}?format=full`);
    const text = bodyText(m.payload) || '';
    const lines = text.split(/\n|\|/).map((l) => l.trim()).filter(Boolean);
    // Product lines: shouty item names (Lowe's/Home Depot style) or "Name × qty" (Shopify style).
    const prod = lines.filter((l) => (/^[A-Z0-9][A-Z0-9 \-'".&/,#]{6,60}$/.test(l) && /[A-Z]{3}/.test(l) && !NAV.test(l)) || /\s×\s\d/.test(l)).slice(0, 4);
    out[it.key] = { found: true, subject: header(m, 'Subject'), from: nameOf(header(m, 'From')), date: new Date(Number(m.internalDate)).toISOString().slice(0, 10), items: prod.map((x) => x.slice(0, 80)), url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${m.threadId}` };
  });
  res.json({ results: out });
}

// Lights supply orders in the work Gmail (Lights at Wholesale, Bulk Christmas Lights… Shopify order confirmations):
// order #, date, total and each "Item × qty" line. The Material page matches them to supplies and you add them.
// Shopify order / invoice email lines → [{ name, qty, price, added }]. "Item × 24", variant on the next line,
// then the prices: (-$x) is a discount, the last plain $ is what you paid for that line. "Added 8" = put on by an invoice.
function orderItems(lines) {
  const items = [];
  lines.forEach((l, i) => {
    const mm = /^(.{4,160}?)\s*[×x]\s*(\d{1,5})\s*$/.exec(l) || (/^[×x]\s*(\d{1,5})$/.test(l) && lines[i - 1] ? [null, lines[i - 1], l.replace(/\D/g, '')] : null);
    if (!mm) return;
    let name = mm[1].replace(/\s*[-–]\s*$/, '').trim();
    if (/^\(/.test(name) && lines[i - 1] && !/[$×]/.test(lines[i - 1])) name = `${lines[i - 1]} ${name}`; // title wrapped onto 2 lines
    if (/subtotal|total|shipping|tax|discount/i.test(name)) return;
    const variant = lines[i + 1] && !/[$×]/.test(lines[i + 1]) && lines[i + 1].length < 80 && /\//.test(lines[i + 1]) ? lines[i + 1] : '';
    const block = [];
    for (let k = i + 1; k < Math.min(lines.length, i + 8); k++) { if (/[×]\s*\d/.test(lines[k]) || /^(subtotal|shipping|total)/i.test(lines[k])) break; block.push(lines[k]); }
    const paid = block.filter((x) => /^\$\s?[\d,]+\.\d{2}$/.test(x)).pop() || (block.join(' ').match(/(?<!\(-?)\$\s?([\d,]+\.\d{2})/) || [])[0] || '';
    items.push({ name: variant ? `${name} — ${variant}` : name, qty: Number(mm[2]), price: Number(String(paid).replace(/[^\d.]/g, '')) || 0, added: block.some((x) => /^added\b/i.test(x)) });
  });
  return items;
}

export async function scanLightsOrders(db, days = 60) {
  const { data } = await db.from('app_state').select('key').like('key', `${ACCT}%`);
  const accounts = (data || []).map((r) => r.key.slice(ACCT.length));
  const account = accounts.find((a) => !/gmail\.com$/i.test(a)) || accounts[0];
  if (!account) throw Object.assign(new Error('Connect your work Gmail in the Hub first (Connections).'), { status: 400 });
  const q = `newer_than:${days}d -in:sent subject:(order OR invoice) (from:lightsatwholesale.com OR from:bulkchristmaslights.com OR "lights at wholesale" OR "bulk christmas lights")`;
  const { messages = [] } = await gmail(db, account, `/messages?maxResults=80&q=${encodeURIComponent(q)}`);
  // Subjects first (cheap): confirmations get read in full; shipping updates just set the order's delivery status.
  const heads = await pool(messages, 6, async ({ id }) => {
    const m = await gmail(db, account, `/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`);
    return { id, subject: header(m, 'Subject'), from: nameOf(header(m, 'From')), at: Number(m.internalDate) };
  });
  // Personal Gmail too (orders / delivery emails sometimes go there). Its messages come with their text.
  const personal = await imapSearch(`newer_than:${days}d subject:(order OR invoice) (from:lightsatwholesale.com OR from:bulkchristmaslights.com OR "lights at wholesale" OR "bulk christmas lights")`, 60).catch(() => []);
  heads.push(...personal.map((p) => ({ id: p.id, subject: p.subject, from: p.from, at: p.at, text: p.text, personal: true })));
  const ship = {}; // order # → { delivered, out, otw } shipment counts
  for (const h of heads) {
    if (!h || h.error) continue;
    const num = (h.subject.match(/#\s?([A-Z0-9-]{3,})/i) || [])[1]; if (!num) continue;
    const st = /delivered/i.test(h.subject) ? 'delivered' : /out for delivery/i.test(h.subject) ? 'out' : /shipment|on the way|shipped|on its way/i.test(h.subject) ? 'otw' : '';
    if (!st) continue;
    const s0 = ship[num] || (ship[num] = { delivered: 0, out: 0, otw: 0, at: 0 });
    s0[st] += 1; s0.at = Math.max(s0.at, h.at);
  }
  // Carrier emails (UPS/FedEx/USPS "Delivered") only carry a tracking number. ShipStation's "your order has shipped"
  // email links that tracking number to the order #, so: tracking → order → delivered.
  try {
    const cq = `newer_than:${days}d (from:shipstation.com OR from:ups.com OR from:fedex.com OR from:usps.com OR from:lightsatwholesale.com)`;
    const { messages: cm = [] } = await gmail(db, account, `/messages?maxResults=60&q=${encodeURIComponent(cq)}`);
    const full = await pool(cm, 6, async ({ id }) => {
      const m = await gmail(db, account, `/messages/${id}?format=full`);
      return { subject: header(m, 'Subject'), text: bodyText(m.payload) || '', at: Number(m.internalDate) };
    });
    const pers = await imapSearch(`newer_than:${days}d (from:shipstation.com OR from:ups.com OR from:fedex.com OR from:usps.com)`, 40).catch(() => []);
    const mails = [...full.filter((x) => x && !x.error), ...pers.map((p) => ({ subject: p.subject, text: String(p.text || ''), at: p.at }))];
    const TRK = /\b(1Z[0-9A-Z]{16}|\d{12}|\d{15}|\d{20,22}|9[234]\d{18,24})\b/g;
    const tracks = (t) => [...new Set((String(t).match(TRK) || []))];
    const byTrack = {};
    for (const m of mails) {
      const num = (`${m.subject} ${m.text}`.match(/order\s*\(?#\s?(\d{4,})/i) || [])[1];
      if (num && /shipped|on the way|shipment/i.test(`${m.subject} ${m.text.slice(0, 400)}`)) for (const t of tracks(m.text)) byTrack[t] = num;
    }
    for (const m of mails) {
      if (!/delivered/i.test(m.subject) || /out for delivery/i.test(m.subject)) continue;
      for (const t of tracks(`${m.subject} ${m.text}`)) {
        const num = byTrack[t]; if (!num) continue;
        const s0 = ship[num] || (ship[num] = { delivered: 0, out: 0, otw: 0, at: 0 });
        if (!s0.otw) s0.otw = 1;
        s0.delivered = Math.max(s0.delivered, 1); s0.at = Math.max(s0.at, m.at);
      }
    }
  } catch { /* carrier matching is a bonus; never break the order scan */ }
  const confirms = heads.filter((h) => h && !h.error && /confirm|thank you for your (order|purchase)|order #\S+ (placed|received)/i.test(h.subject) && !/^re:/i.test(h.subject));
  const found = await pool(confirms, 4, async ({ id, subject, from, at, text: ptext, personal: isP }) => {
    const m = isP ? { internalDate: at, threadId: '' } : await gmail(db, account, `/messages/${id}?format=full`);
    const text = isP ? String(ptext || '') : (bodyText(m.payload) || '');
    const lines = text.split(/\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const number = (subject.match(/#\s?([A-Z0-9-]{3,})/i) || text.match(/Order\s*#\s?([A-Z0-9-]{3,})/i) || [])[1] || '';
    // The grand total: the last "Total" line that isn't Subtotal.
    let total = '';
    lines.forEach((l, i) => {
      if (/^(order )?total\b/i.test(l) && !/sub/i.test(l)) {
        const mm = (`${l} ${lines[i + 1] || ''}`).match(/\$\s?([\d,]+\.\d{2})/);
        if (mm) total = mm[1].replace(/,/g, '');
      }
    });
    if (!total) total = ((text.match(/\bTotal\b[^\d$]{0,40}\$?\s?([\d,]+\.\d{2})/i) || [])[1] || '').replace(/,/g, '');
    const items = orderItems(lines);
    const store = /bulk/i.test(from + subject) ? 'Bulk Christmas Lights' : /wholesale/i.test(from + subject + text.slice(0, 400)) ? 'Lights at Wholesale' : from;
    const sh = ship[number] || null;
    // delivered = every shipment we heard about says delivered; partly = some did
    const delivery = !sh ? '' : sh.delivered && sh.delivered >= sh.otw ? 'delivered' : sh.delivered ? 'partly' : sh.out ? 'out' : 'otw'; // one "on the way" + one "delivered" email per shipment
    return { id, store, number, subject, date: new Date(Number(m.internalDate)).toISOString().slice(0, 10), total, items, delivery, url: isP ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(personalAccount()?.user || '')}#search/${encodeURIComponent(subject)}` : `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${m.threadId}` };
  });
  // Invoices for an order (#36664, not draft D-numbers): items put on after you ordered ("Added 8") + the updated total.
  const invHeads = heads.filter((h) => h && !h.error && /^invoice #\d+$/i.test(h.subject.trim()));
  const invoices = await pool(invHeads, 4, async ({ id, subject, at, text: ptext, personal: isP }) => {
    const text = isP ? String(ptext || '') : (bodyText((await gmail(db, account, `/messages/${id}?format=full`)).payload) || '');
    const lines = text.split(/\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    let total = '';
    lines.forEach((l, i) => { if (/^updated total$/i.test(l) || /^total$/i.test(l)) { const mm = (lines[i + 1] || '').match(/\$\s?([\d,]+\.\d{2})/); if (mm) total = mm[1].replace(/,/g, ''); } });
    return { number: subject.replace(/\D/g, ''), at, total, items: orderItems(lines) };
  });
  for (const inv of invoices.filter((x) => x && !x.error).sort((p, q) => p.at - q.at)) {
    const o = found.find((x) => x && !x.error && x.number === inv.number); if (!o) continue;
    const have = new Set(o.items.map((x) => x.name));
    const added = inv.items.filter((x) => x.added || !have.has(x.name));
    if (added.length) { o.items = [...o.items, ...added.filter((x) => !have.has(x.name))]; o.added = added; }
    if (inv.total && Number(inv.total) > Number(o.total || 0)) o.total = inv.total;
  }
  const seen = new Set();
  return found.filter((o) => o && !o.error && o.items.length && o.total)
    .filter((o) => { const k = `${o.store}#${o.number || o.id}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

// ── Subscription watch (AI Agents): free trials ending, renewals, new sign-ups, price changes ──
// Reads recent billing-ish emails in the work Gmail + personal Gmail, Claude pulls out each paid
// thing, and they're kept in app_state bills-watch = { items: { [key]: {...} }, lastScan }.
const BILLS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: { items: { type: 'array', items: {
    type: 'object', additionalProperties: false,
    required: ['msg', 'service', 'kind', 'amount', 'every', 'date', 'note'],
    properties: {
      msg: { type: 'string', description: 'id of the email it came from' },
      service: { type: 'string', description: 'company/product name, short (e.g. "LightIQ", "Amazon Prime Business")' },
      kind: { type: 'string', enum: ['trial_ending', 'renewal_coming', 'new_subscription', 'charged', 'price_change', 'canceled'] },
      amount: { type: 'string', description: 'e.g. "$99/mo", "$497", or "" if unknown' },
      every: { type: 'string', enum: ['month', 'year', 'once', 'unknown'] },
      date: { type: 'string', description: 'YYYY-MM-DD of the coming charge/trial end, or the charge date; "" if none' },
      note: { type: 'string', description: 'one short plain sentence for Jude, e.g. "Free trial turns into $99/mo on Dec 1."' },
    },
  } } },
};
export async function scanBills(db, days = 2) {
  const { data } = await db.from('app_state').select('key').like('key', `${ACCT}%`);
  const accounts = (data || []).map((r) => r.key.slice(ACCT.length));
  const account = accounts.find((a) => !/gmail\.com$/i.test(a)) || accounts[0];
  const words = '("free trial" OR "trial ends" OR "trial ending" OR renew OR renewal OR renews OR subscription OR "will be charged" OR "auto-renew" OR membership OR "your plan" OR "receipt" OR "payment received" OR "price increase")';
  const skip = '-from:(lightsatwholesale.com OR getjobber.com OR lowes.com OR homedepot.com OR harborfreight.com OR carolinafreshfarms.com OR quickbooks.com)';
  const q = `newer_than:${days}d -in:sent ${words} ${skip}`;
  const mails = [];
  if (account) {
    const { messages = [] } = await gmail(db, account, `/messages?maxResults=40&q=${encodeURIComponent(q)}`);
    const full = await pool(messages, 6, async ({ id }) => {
      const m = await gmail(db, account, `/messages/${id}?format=full`);
      return { id, subject: header(m, 'Subject'), from: nameOf(header(m, 'From')), at: Number(m.internalDate), text: bodyText(m.payload), url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${id}` };
    });
    mails.push(...full.filter((x) => x && !x.error));
  }
  const personal = await imapSearch(q, 30).catch(() => []);
  mails.push(...personal.map((p) => ({ ...p, personal: true, url: '' })));
  const { data: prevRow } = await db.from('app_state').select('value').eq('key', 'bills-watch').maybeSingle();
  const prev = prevRow?.value?.items || {};
  if (!mails.length) return { items: prev, fresh: [], scanned: 0 };
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const list = mails.map((m) => `[id ${m.id}] ${new Date(m.at).toISOString().slice(0, 10)} · From: ${m.from} · Subject: ${m.subject}${m.personal ? ' · (personal Gmail)' : ''}\n${String(m.text || '').replace(/https?:\S+/g, '').replace(/\s+/g, ' ').slice(0, 1500)}`).join('\n\n---\n\n');
  const client = new Anthropic();
  const response = await client.beta.messages.create({
    model: 'claude-opus-5-5', max_tokens: 4000,
    betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: BILLS_SCHEMA } },
    system: `You watch Jude's inbox (owner of Hey Jude's Lawn Care) for subscriptions and recurring charges he might not want: free trials about to turn paid, renewals coming up, new subscriptions he just signed up for, price increases, and recurring charges that went through. Today is ${today}.
Only include recurring/subscription things (software, memberships, apps, Prime, domains, courses that renew). Skip one-off store purchases, supplier orders, payroll, client payments, insurance policy docs and marketing emails that don't say he's signed up or will be charged. One item per email at most. If an email isn't one of these, leave it out.`,
    messages: [{ role: 'user', content: list }],
  });
  const text = response.content.find((b) => b.type === 'text')?.text || '{"items":[]}';
  const found = JSON.parse(text).items || [];
  const byId = Object.fromEntries(mails.map((m) => [String(m.id), m]));
  const items = { ...prev };
  const fresh = [];
  for (const f of found) {
    const k = f.service.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!k) continue;
    const m = byId[f.msg] || {};
    const old = items[k];
    const same = old && old.kind === f.kind && old.date === f.date && old.amount === f.amount;
    items[k] = { ...(old || {}), service: f.service, kind: f.kind, amount: f.amount, every: f.every, date: f.date, note: f.note, url: m.url || old?.url || '', from: m.from || '', seen: new Date().toISOString(), decision: old?.decision || '' };
    if (!same) fresh.push(items[k]);
  }
  const org = (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
  await db.from('app_state').upsert({ key: 'bills-watch', value: { items, lastScan: new Date().toISOString() }, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
  return { items, fresh, scanned: mails.length };
}

export default async function handler(req, res) {
  const db = getSupabaseAdmin();
  const isCallback = String(req.originalUrl || req.url || '').startsWith('/api/gmail-callback') || req.query?.action === 'callback';
  try {
    if (isCallback) return await handleCallback(req, res, db);

    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const { data: who } = token ? await db.auth.getUser(token) : { data: null };
    if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });

    const action = req.query?.action;
    const account = String(req.query?.account || req.body?.account || '').toLowerCase();
    if (['inbox', 'thread', 'archive', 'unarchive', 'trash', 'untrash', 'tag', 'send'].includes(action) && !/^[^@\s]+@[^@\s]+$/.test(account)) {
      return res.status(400).json({ error: 'account required' });
    }
    if (action === 'accounts' && req.method === 'GET') return await handleAccounts(req, res, db);
    if (action === 'tags') return await handleTags(req, res, db);
    if (action === 'unsubscribe' && req.method === 'POST') return await handleUnsubscribe(req, res, db);
    if (action === 'removed') return await handleRemoved(req, res, db);
    if (action === 'tag-counts') return await handleTagCounts(req, res, db);
    if (action === 'receipt-check' && req.method === 'POST') return await handleReceiptCheck(req, res, db);
    if (action === 'lights-orders' && req.method === 'GET') return res.json({ orders: await scanLightsOrders(db, Math.min(365, Number(req.query?.days) || 60)) });
    if (action === 'connect' && req.method === 'GET') return await handleConnect(req, res, db, who.user);
    if (isPersonal(account)) {
      if (action === 'inbox' && req.method === 'GET') {
        const want = String(req.query?.label || '').replace(/"/g, '');
        const search = String(req.query?.q || '').slice(0, 200);
        const subs = want && !search ? (await imapLabels().catch(() => [])).filter((n) => n.toLowerCase().startsWith(`${want.toLowerCase()}/`)) : [];
        const lq = want ? [want, ...subs].map((n) => `label:"${n.replace(/"/g, '')}"`).join(' OR ') : '';
        const [rows, shared] = await Promise.all([imapInbox(search || lq || (req.query?.all ? '' : 'in:inbox category:primary')) /* personal Gmail uses inbox tabs: plain inbox = Primary, like Gmail */, sharedTags(db)]);
        const sharedNames = shared.map((t) => t.name);
        const tags = tagObjs(sharedNames);
        const threads = rows.map((t) => { const b = bucket(t, account); const { labels, gl = [], ...rest } = t; return { ...rest, bucket: b, cat: (labels || []).length > 0, inInbox: !(want || search) || gl.some((n) => /^\\?Inbox$/i.test(n)), sub: want ? (gl.find((n) => n.toLowerCase().startsWith(`${want.toLowerCase()}/`)) || '').split('/').slice(1).join('/') : '', ...withTags(t, b, tags, gl.filter((n) => sharedNames.includes(n))) }; });
        return res.json({ threads, tags: sharedNames, failed: 0 });
      }
      if (action === 'thread' && req.method === 'GET') return res.json(await imapThread(String(req.query?.id || '')));
      if ((action === 'archive' || action === 'unarchive') && req.method === 'POST') return res.json(await imapArchive((req.body?.ids || []).map(String).slice(0, 200), action === 'unarchive'));
      if (action === 'tag' && req.method === 'POST') {
        const ids = (req.body?.ids || []).map(String).slice(0, 200);
        await imapMakeLabel(String(req.body?.name || '')).catch(() => {});
        const r = await imapTag(ids, String(req.body?.name || ''), !!req.body?.remove);
        if (!req.body?.remove && req.body?.move) await imapArchive(ids, false);
        return res.json(r);
      }
      if ((action === 'trash' || action === 'untrash') && req.method === 'POST') return res.json(await imapTrash((req.body?.ids || []).map(String).slice(0, 200), action === 'untrash'));
      if (action === 'send' && req.method === 'POST') {
        const { to, subject, inReplyTo, references, content } = req.body || {};
        if (!to || !String(content || '').trim() || /[\r\n]/.test(`${to}${subject}${inReplyTo}${references}`)) return res.status(400).json({ error: 'Bad message' });
        return res.json(await imapSend({ to, subject, inReplyTo, references, content: String(content).trim() }));
      }
    }
    if (action === 'inbox' && req.method === 'GET') return await handleInbox(req, res, db);
    if (action === 'thread' && req.method === 'GET') return await handleThread(req, res, db);
    if (action === 'archive' && req.method === 'POST') return await handleArchive(req, res, db, false);
    if (action === 'unarchive' && req.method === 'POST') return await handleArchive(req, res, db, true);
    if (action === 'tag' && req.method === 'POST') return await handleTag(req, res, db);
    if ((action === 'trash' || action === 'untrash') && req.method === 'POST') return await handleTrash(req, res, db, action === 'untrash');
    if (action === 'draft' && req.method === 'POST') return await handleDraft(req, res);
    if (action === 'send' && req.method === 'POST') return await handleSend(req, res, db);
    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error(`[gmail ${req.query?.action || 'callback'}]`, err.message);
    return res.status(err.status || 500).json({ error: err.message, setup: !!err.setup, reconnect: !!err.reconnect });
  }
}
