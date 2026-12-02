// Hub "AI Agents": small automations Jude can switch on/off, run now, and see the last result of.
// Settings: app_state ai-agents = { [id]: { on } }. Log: app_state ai-agents-log = [{ id, at, ok, text }].
import { getSupabaseAdmin } from './supabaseAdmin.js';
import { sendPush } from './push.js';

const orgOf = async (db) => (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;

export async function agentSettings(db = getSupabaseAdmin()) {
  const { data } = await db.from('app_state').select('value').eq('key', 'ai-agents').maybeSingle();
  return data?.value && typeof data.value === 'object' ? data.value : {};
}
export async function isAgentOn(id) {
  const s = await agentSettings();
  const a = AGENTS.find((x) => x.id === id);
  return s[id]?.on ?? a?.defaultOn ?? true;
}
export async function logAgent(id, ok, text) {
  try {
    const db = getSupabaseAdmin();
    const { data } = await db.from('app_state').select('value').eq('key', 'ai-agents-log').maybeSingle();
    const list = [{ id, at: new Date().toISOString(), ok, text: String(text).slice(0, 300) }, ...(Array.isArray(data?.value) ? data.value : [])].slice(0, 100);
    const org = await orgOf(db);
    await db.from('app_state').upsert({ key: 'ai-agents-log', value: list, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
  } catch { /* logging never breaks an agent */ }
}

// Tomorrow's Rock Hill weather → work or not. Judged on 8 AM–5 PM rain, overnight rain is a heads-up.
async function weatherReport() {
  const u = 'https://api.open-meteo.com/v1/forecast?latitude=34.92&longitude=-81.03&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max&hourly=precipitation_probability,precipitation&temperature_unit=fahrenheit&precipitation_unit=inch&wind_speed_unit=mph&timezone=America%2FNew_York&forecast_days=2';
  const w = await (await fetch(u, { signal: AbortSignal.timeout(8000) })).json();
  const d = w.daily; const day = d.time[1];
  const hrs = w.hourly.time.map((t, k) => ({ h: +t.slice(11, 13), day: t.slice(0, 10), p: w.hourly.precipitation_probability[k], mm: w.hourly.precipitation[k] }));
  const work = hrs.filter((x) => x.day === day && x.h >= 8 && x.h <= 17);
  const workPop = Math.max(0, ...work.map((x) => x.p));
  const workIn = work.reduce((t, x) => t + (x.mm || 0), 0);
  const overnight = hrs.filter((x) => (x.day === d.time[0] && x.h >= 18) || (x.day === day && x.h < 8)).reduce((t, x) => t + (x.mm || 0), 0);
  const verdict = workPop < 40 && workIn < 0.1 ? '✅ Work day' : workPop < 70 && workIn < 0.3 ? '⚠️ Maybe: watch the radar' : '❌ Rain day';
  const dayName = new Date(`${day}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long' });
  const title = `${verdict} ${dayName}`;
  const body = `High ${Math.round(d.temperature_2m_max[1])}° / low ${Math.round(d.temperature_2m_min[1])}° · ${workPop}% rain 8a–5p${workIn >= 0.01 ? ` (${workIn.toFixed(2)}")` : ''}${overnight >= 0.05 ? ` · ${overnight.toFixed(2)}" overnight, wet grass early` : ''} · wind ${Math.round(d.wind_speed_10m_max[1])} mph`;
  const r = await sendPush({ title, body, url: '/', tag: `wx-${day}` });
  return `${title}: ${body}${r.sent ? '' : ' (no phone got it)'}`;
}

// Subscription watch: trials ending / renewals / new sign-ups in both Gmails → ping before the charge.
async function billsWatch() {
  const db = getSupabaseAdmin();
  const { data } = await db.from('app_state').select('value').eq('key', 'bills-watch').maybeSingle();
  const { scanBills } = await import('../api/gmail.js');
  const { fresh, scanned } = await scanBills(db, data?.value?.lastScan ? 3 : 90); // first run looks back 90 days
  const soon = (d) => d && (new Date(`${d}T12:00:00`) - Date.now()) / 864e5 <= 7;
  const ping = fresh.filter((x) => x.decision !== 'keep' && x.kind !== 'canceled' && (['trial_ending', 'new_subscription', 'price_change'].includes(x.kind) || (x.kind === 'renewal_coming' && soon(x.date))));
  if (ping.length) {
    await sendPush({ title: `💸 ${ping.length === 1 ? `${ping[0].service}: ${ping[0].amount || 'charge'} coming` : `${ping.length} charges to check`}`, body: ping.map((x) => x.note).join(' · ').slice(0, 180), url: '/ai-agents', tag: `bills-${Date.now()}` });
  }
  return `Read ${scanned} billing emails · ${fresh.length} new/changed${ping.length ? ` · pinged you about ${ping.map((x) => x.service).join(', ')}` : ''}`;
}

// Inbox sweeper: archives marketing mail from senders Jude said to get rid of (app_state mail-blocklist =
// [{ q, label, any }]). Only mail with an unsubscribe header is archived, so receipts/orders from the same
// company stay — unless any: true (pure-marketing senders).
const BLOCK_DEFAULT = [
  { label: 'WordPress.com promos', q: 'from:hello@wordpress.com' }, { label: 'Shop app', q: 'from:email.shop.app', any: true },
  { label: 'First Citizens marketing', q: 'from:fcdirect@emails.firstcitizens.com' }, { label: 'The Pitch Hopper', q: 'from:thepitchhopper.com' },
  { label: 'Launch My GHL', q: 'from:launchmyghl.com', any: true }, { label: '1000Bulbs', q: 'from:email.1000bulbs.com', any: true },
  { label: 'Walmart Business', q: 'from:em.business.walmart.com', any: true }, { label: 'Intuit marketing', q: 'from:mkt.intuit.com', any: true },
  { label: 'Office Depot', q: 'from:em.officedepot.com', any: true }, { label: 'UZ Marketing', q: 'from:uzmarketing.com' },
  { label: 'HighLevel sales', q: 'from:alysa@gohighlevel.com', any: true }, { label: 'HighLevel updates', q: 'from:team@gohighlevel.com' }, { label: 'HighLevel promos', q: 'from:noreply@mailbox.gohighlevel.com' },
  { label: 'Mavis', q: '(from:e.mavis.com OR from:email.mavis.com)', any: true }, { label: 'Zoom marketing', q: 'from:e.zoom.us', any: true },
  { label: 'Lights at Wholesale promos', q: 'from:lightsatwholesale.com' },
];
const PERSONAL_BLOCK = ['em.target.com', 'e.ray-ban.com', 'mail.sixflags.com', 'e.zoro.com', 'm1.panerabread.com', 'offer.capitalone.com', 'email.capitalone.com', 'e.zoom.us', 'xteink.com', 'mail.creditkarma.com', 'notifications.creditkarma.com', 'marketing.metamail.com', 'crownclub.regmovies.com', 'email.shop.app', 'arlingtonpower.com'];
async function inboxSweep() {
  const db = getSupabaseAdmin();
  const { data } = await db.from('app_state').select('value').eq('key', 'mail-blocklist').maybeSingle();
  // Plus everyone you removed from the Mail page (app_state mail-removed).
  const { data: rm } = await db.from('app_state').select('value').eq('key', 'mail-removed').maybeSingle();
  const removed = Array.isArray(rm?.value) ? rm.value : [];
  const list = [...(Array.isArray(data?.value) ? data.value : BLOCK_DEFAULT), ...removed.filter((x) => !/gmail\.com$/i.test(x.account)).map((x) => ({ q: `from:${x.from}`, label: x.name || x.from, any: true }))];
  const { gmail } = await import('../api/gmail.js');
  const acct = (await db.from('app_state').select('key').like('key', 'gmail-acct:%')).data?.map((r) => r.key.slice(11)).find((a) => !/gmail\.com$/i.test(a));
  if (!acct) return 'Work Gmail not connected';
  const done = [];
  for (const b of list) {
    const { messages = [] } = await gmail(db, acct, `/messages?maxResults=50&q=${encodeURIComponent(`in:inbox ${b.q}`)}`);
    let n = 0;
    for (const { id } of messages) {
      if (!b.any) {
        const m = await gmail(db, acct, `/messages/${id}?format=metadata&metadataHeaders=List-Unsubscribe`);
        if (!(m.payload?.headers || []).some((h) => /^list-unsubscribe$/i.test(h.name))) continue;
      }
      await gmail(db, acct, `/messages/${id}/modify`, { method: 'POST', body: JSON.stringify({ removeLabelIds: ['INBOX'] }) });
      n += 1;
    }
    if (n) done.push(`${b.label} ${n}`);
  }
  // Personal Gmail (IMAP app password): pure-promo senders Jude got rid of 12-01.
  try {
    const { personalAccount } = await import('./gmailImap.js');
    const acc = personalAccount();
    if (acc) {
      const { ImapFlow } = await import('imapflow');
      const c = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: acc.user, pass: acc.pass }, logger: false });
      await c.connect();
      const lock = await c.getMailboxLock('INBOX');
      try {
        const q = [...PERSONAL_BLOCK, ...removed.filter((x) => /gmail\.com$/i.test(x.account)).map((x) => x.from)].map((d) => `from:${d}`).join(' OR ');
        const uids = (await c.search({ gmraw: `(${q})` }, { uid: true })) || [];
        if (uids.length) { await c.messageMove(uids, '[Gmail]/All Mail', { uid: true }); done.push(`personal ${uids.length}`); }
      } finally { lock.release(); await c.logout().catch(() => {}); }
    }
  } catch (e) { done.push(`personal failed: ${e.message}`); }
  return done.length ? `Archived ${done.join(', ')}` : 'Inbox clean: nothing from your blocked senders';
}

// ⚡ Speed check (runs when you press Run): what the Hub downloads at startup, how fast the live site and
// API answer, real load times from your devices, and app errors. Saves app_state speed-report for the AI Agents page.
const HUB = process.env.HUB_ORIGIN || 'https://hub.heyjudeslawncare.com';
const median = (a) => { const s = a.filter((x) => x != null).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const secs = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`);
async function timed(url, opts = {}) {
  const t = Date.now();
  try {
    const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(20000) });
    const buf = await r.arrayBuffer();
    return { ok: r.ok, status: r.status, ms: Date.now() - t, kb: Math.round(buf.byteLength / 1024), text: opts.text ? new TextDecoder().decode(buf) : '' };
  } catch (e) { return { ok: false, status: 0, ms: Date.now() - t, err: e.message }; }
}
async function speedCheck() {
  const db = getSupabaseAdmin();
  const findings = []; // { level: 'bad'|'warn'|'ok', text, fix }
  // 1) Startup data: every greenteam-* row loads when the Hub opens.
  const t0 = Date.now();
  const { data: rows } = await db.from('app_state').select('key, value').like('key', 'greenteam-%');
  const dbMs = Date.now() - t0;
  const sizes = (rows || []).map((r) => ({ key: r.key.replace('greenteam-', ''), kb: Math.round(JSON.stringify(r.value ?? null).length / 1024) })).sort((a, b) => b.kb - a.kb);
  const totalKb = sizes.reduce((t, x) => t + x.kb, 0);
  const photoHeavy = (rows || []).filter((r) => /data:image\//.test(JSON.stringify(r.value ?? '').slice(0, 5e6))).map((r) => r.key.replace('greenteam-', ''));
  if (totalKb > 1500) findings.push({ level: 'bad', text: `The Hub downloads ${(totalKb / 1024).toFixed(1)} MB of data every time it opens (goal: under 1 MB).`, fix: `Biggest: ${sizes.slice(0, 3).map((x) => `${x.key} ${x.kb >= 1024 ? `${(x.kb / 1024).toFixed(1)} MB` : `${x.kb} KB`}`).join(', ')}.` });
  for (const x of sizes.filter((y) => y.kb >= 200)) {
    if (photoHeavy.includes(x.key)) findings.push({ level: 'bad', text: `${x.key} is ${x.kb} KB because it has photos stored inside it.`, fix: 'Move the photos to their own storage and load them only when you open them (ask Claude: "move photos out of ' + x.key + '").' });
    else findings.push({ level: 'warn', text: `${x.key} is ${x.kb} KB and loads at startup.`, fix: 'Load it only on the page that uses it.' });
  }
  // 2) Live site + app code.
  const home = await timed(`${HUB}/`, { text: true });
  const entry = (home.text?.match(/src="(\/assets\/index-[^"]+\.js)"/) || [])[1];
  const js = entry ? await timed(`${HUB}${entry}`, { headers: { 'Accept-Encoding': 'gzip' } }) : null;
  if (!home.ok) findings.push({ level: 'bad', text: `The live Hub didn't answer (${home.status || home.err}).`, fix: 'Check Vercel.' });
  if (js && js.kb > 400) findings.push({ level: 'warn', text: `Main app code is ${js.kb} KB.`, fix: 'Split big pages out of the first download.' });
  // 3) API checks (public ones, no login needed).
  const checks = [
    ['Push key', `${HUB}/api/app-state?key=push-key`],
    ['Lights form page', `${HUB}/lights-start`],
  ];
  const api = [];
  for (const [name, url] of checks) { const r = await timed(url); api.push({ name, ok: r.ok, status: r.status, ms: r.ms }); if (!r.ok) findings.push({ level: 'bad', text: `${name} is broken (${r.status || r.err}).`, fix: 'Ask Claude to look at it.' }); else if (r.ms > 3000) findings.push({ level: 'warn', text: `${name} took ${secs(r.ms)}.`, fix: 'Server is slow to start (cold start).' }); }
  // 4) Real devices (last 7 days) + errors.
  const { data: pl } = await db.from('app_state').select('value').eq('key', 'perf-log').maybeSingle();
  const since = Date.now() - 7 * 864e5;
  const loads = (pl?.value?.loads || []).filter((x) => new Date(x.at) > since);
  const phone = loads.filter((x) => x.phone); const desk = loads.filter((x) => !x.phone);
  const real = { count: loads.length, phone: median(phone.map((x) => x.data)), desk: median(desk.map((x) => x.data)), worst: Math.max(0, ...loads.map((x) => x.data || 30000)), stuck: loads.filter((x) => x.data == null).length, kb: median(loads.map((x) => x.kb)) };
  if (real.phone != null && real.phone > 4000) findings.push({ level: 'bad', text: `On phones the Hub takes ${secs(real.phone)} to load (typical; goal under 3s).`, fix: 'Shrink the startup data above.' });
  if (real.stuck) findings.push({ level: 'warn', text: `${real.stuck} time(s) the Hub's data took over 30 seconds.`, fix: 'Usually bad signal + big startup data.' });
  const errs = (pl?.value?.errors || []).filter((x) => new Date(x.at) > since);
  const byMsg = {};
  for (const e of errs) { const k = e.msg.slice(0, 120); (byMsg[k] ||= { msg: k, n: 0, page: e.page, where: e.where, last: e.at }).n++; }
  const errors = Object.values(byMsg).sort((a, b) => b.n - a.n).slice(0, 10);
  if (errors.length) findings.push({ level: 'warn', text: `${errs.length} app error(s) this week (${errors.length} different).`, fix: 'Tap the list below and send it to Claude.' });
  if (!loads.length) findings.push({ level: 'ok', text: 'No real-device timings yet. They start coming in after the next push, every time someone opens the Hub.', fix: '' });
  if (!findings.some((f) => f.level !== 'ok')) findings.push({ level: 'ok', text: 'All good. Nothing slow or broken found.', fix: '' });
  const report = { at: new Date().toISOString(), totalKb, dbMs, sizes: sizes.slice(0, 10), site: { ms: home.ms, ok: home.ok }, js: js ? { kb: js.kb, ms: js.ms } : null, api, real, errors, findings };
  const org = await orgOf(db);
  await db.from('app_state').upsert({ key: 'speed-report', value: report, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
  const bad = findings.filter((f) => f.level === 'bad').length;
  return `Startup data ${(totalKb / 1024).toFixed(1)} MB · site ${secs(home.ms)}${real.phone != null ? ` · phones ${secs(real.phone)}` : ''} · ${bad} big problem${bad === 1 ? '' : 's'}, ${errors.length} error type${errors.length === 1 ? '' : 's'}`;
}

// id, emoji, name, what it does, when it runs, run() for scheduled ones (event ones fire from their webhook).
export const AGENTS = [
  { id: 'weather', emoji: '🌦️', name: 'Weather report', what: 'Tomorrow’s Rock Hill forecast and whether to work: rain chance during work hours (8–5), overnight rain, temps and wind.', when: 'Every evening at 5 PM', run: weatherReport, defaultOn: true },
  { id: 'bills', emoji: '💸', name: 'Subscription watch', what: 'Reads your work + personal Gmail for free trials about to turn paid, renewals coming up, new subscriptions and price increases. Pings you before you get charged; mark each Keep or Cancel below.', when: 'Every evening at 5 PM', run: billsWatch, defaultOn: true },
  { id: 'inbox-sweep', emoji: '🧹', name: 'Inbox sweeper', what: 'Archives promo emails from the senders you got rid of, in your work Gmail (WordPress sales, Walmart, Intuit webinars, Mavis, Lights at Wholesale promos…) and personal Gmail (Target, Ray-Ban, Zoro, Panera, Capital One offers, Credit Karma…). Receipts, orders and invoices stay.', when: 'Every evening at 5 PM', run: inboxSweep, defaultOn: true },
  { id: 'speed', emoji: '⚡', name: 'Speed check', what: 'Checks what slows the Hub down: how much data it downloads when it opens, how fast the live site and server answer, real load times from your phones, and any app errors. Tells you the biggest fix first.', when: 'When you press Run now', run: speedCheck, manual: true, defaultOn: true },
  { id: 'new-lead', emoji: '🆕', name: 'New lead alert', what: 'Pings your phone the moment a new request lands in Jobber (website form, lights form, or added by hand).', when: 'Instantly, on every new request', defaultOn: true },
  { id: 'estimate-alerts', emoji: '👀', name: 'Estimate alerts', what: 'Pings you when a client opens their price range page, and when they tap Yes / More than expected / Not right now.', when: 'Instantly, when they open or answer', defaultOn: true },
];

export async function runAgent(id, why = 'manual') {
  const a = AGENTS.find((x) => x.id === id);
  if (!a?.run) return { ok: false, text: 'This one runs on its own when something happens.' };
  try { const text = await a.run(); await logAgent(id, true, `${why === 'cron' ? '' : 'Run now · '}${text}`); return { ok: true, text }; }
  catch (e) { await logAgent(id, false, e.message); return { ok: false, text: e.message }; }
}
