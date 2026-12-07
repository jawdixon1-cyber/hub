/* global process */
// Lights bot, LIVE: texts Facebook lights leads from the Holiday Lights Quo line, answers their replies,
// pings Jude when he's needed, steps back when Jude texts them himself, and follows up when they go quiet.
//
// Safety: config `lights-bot-config` → testOnly (default true) = ONLY the numbers in testPhones get texts.
// Real leads need testOnly:false AND that ad form switched on.
//
// Ways in:
//   startLive(L)                                  ← lib/metaLeads.js when a Facebook lead lands
//   POST /api/quo?action=lightsbot-hook&k=<key>   ← Quo webhook (message.received / message.delivered)
//   GET  /api/quo?action=lightsbot-cron           ← Vercel cron, every 10 min: queued starts, waiting replies, follow-ups
// Each lead = app_state `lights-live:<+1phone>`.
import { getSupabaseAdmin } from './supabaseAdmin.js';
import { botTurn, inOfficeHours, handleLightsBot } from './lightsBot.js';

export const LINE = 'PNO89qVGYy'; // Biz # (803) 902-7447 (was Holiday Lights PNgOGqiE1H, (803) 843-0699)
const TEST_PHONES = ['+18034878656'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const e164 = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length === 10 ? `+1${d}` : d.length === 11 && d[0] === '1' ? `+${d}` : ''; };
const keyFor = (phone) => `lights-live:${phone}`;

async function cfg(db) {
  const { data } = await db.from('app_state').select('value').eq('key', 'lights-bot-config').maybeSingle();
  const v = data?.value || {};
  return { on: v.on || {}, minValue: v.minValue ?? 100000, nextOpen: v.nextOpen || '', maxMiles: v.maxMiles ?? 15,
    testOnly: v.testOnly !== false, testPhones: v.testPhones || TEST_PHONES, hookKey: v.hookKey || '', approve: v.approve !== false };
}
const rules = async (db) => (await db.from('app_state').select('value').eq('key', 'lights-bot-rules').maybeSingle()).data?.value?.rules || '';

async function load(db, phone) {
  const { data } = await db.from('app_state').select('value').eq('key', keyFor(phone)).maybeSingle();
  return data?.value || null;
}
// One worker per lead at a time (the webhook, the cron and the Hub page can all fire at once).
// A lock row is inserted (fails if it exists); stale locks (>5 min) are cleared.
async function withLock(db, phone, fn) {
  const key = `lights-live-lock:${phone}`;
  const { data: old } = await db.from('app_state').select('updated_at').eq('key', key).maybeSingle();
  if (old && Date.now() - new Date(old.updated_at).getTime() > 300000) await db.from('app_state').delete().eq('key', key);
  const { data: orgRow } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
  const { error } = await db.from('app_state').insert({ key, value: { at: new Date().toISOString() }, updated_at: new Date().toISOString(), ...(orgRow?.org_id ? { org_id: orgRow.org_id } : {}) });
  if (error) return { busy: true };
  try { return await fn(); } finally { await db.from('app_state').delete().eq('key', key); }
}

async function save(db, phone, c) {
  const { data: orgRow } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
  await db.from('app_state').upsert({ key: keyFor(phone), value: { ...c, at: new Date().toISOString() }, ...(orgRow?.org_id ? { org_id: orgRow.org_id } : {}) }, { onConflict: 'key' });
}
// Activity log for the Automations tab (newest first, last 300).
export async function logEvent(db, phone, name, what) {
  try {
    const { data } = await db.from('app_state').select('value').eq('key', 'lights-bot-log').maybeSingle();
    const list = [{ at: new Date().toISOString(), phone, name, what }, ...(data?.value?.list || [])].slice(0, 300);
    const { data: orgRow } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
    await db.from('app_state').upsert({ key: 'lights-bot-log', value: { list }, ...(orgRow?.org_id ? { org_id: orgRow.org_id } : {}) }, { onConflict: 'key' });
  } catch { /* never block */ }
}
const who = (c) => `${c.lead?.first || c.raw?.first || ''} ${c.lead?.last || c.raw?.last || ''}`.trim() || c.phone;
const KIND = { start: 'first text', reply: 'reply', nudge: 'follow-up' };
const PICK = { yes: "Sounds good, let's set a time", none: 'More than I wanted to spend' };
// What the bot is going for after qualifying (added to Jude's rules for that turn).
const STAGE = {
  design: () => 'STAGE NOW: you texted them a link to a picture of their house lit up the way they asked (no price yet) and asked if it is what they had in mind. If they say yes / love it: reply "Awesome! Let me put your price together." and set status "handoff" with note starting "YES:". If they want something changed: find out exactly what (one short question if unclear), reply "Got it, I\'ll redo it and send it back over." and set status "handoff" with note starting "CHANGE:" + exactly what to change. Never give a price.',
  change: () => 'STAGE NOW: they tapped "change something" on their mockup. Ask what they want changed (short, one question). Once they say, reply "Got it, I\'ll redo it and send it back over." and set status "handoff" with exactly what to change in note.',
  designok: () => 'STAGE NOW: they said the mockup is what they want. Jude is putting their price together and will send it. If they text, answer briefly; never give a price.',
  price: (c) => `STAGE NOW: you texted them their rough price range${c.picked ? ` and on their page they tapped "${PICK[c.picked] || ''}"` : ''}. Your goal: set a day and time for Jude to come by and lock everything in. If the price is too much for them, ask what budget they had in mind, then status "handoff". Once they give a day/time, reply short (e.g. "Perfect, see you then!") and set status "handoff" with the day/time in note.`,
};

async function ping(title, body, phone) {
  try { const { sendPush } = await import('./push.js'); await sendPush({ title, body: String(body || '').slice(0, 180), url: '/lights-bot', tag: `lb-${phone}` }); } catch { /* best effort */ }
}
async function send(phone, text) {
  const { quo } = await import('../api/quo.js');
  const { data } = await quo('/messages', { method: 'POST', body: JSON.stringify({ content: text, from: LINE, to: [phone] }) });
  return data?.id || '';
}

// Run one bot turn. Approve mode (default, until Jude trusts it): save it as a DRAFT and ping Jude to approve.
// Otherwise send it. `extra` = Jude's "try again" instruction.
async function turn(db, phone, c, mode, extra = '') {
  const k = await cfg(db);
  const r0 = await rules(db);
  const r = r0 + (STAGE[c.stage] ? `\n${STAGE[c.stage](c)}` : '');
  // Follow-ups after the options link went out: fixed short lines, no AI.
  if (mode === 'nudge' && (c.stage === 'design' || c.stage === 'price')) {
    const f = c.lead?.first || '';
    const L = c.stage === 'design'
      ? [`Hey ${f}, did you get a chance to look at it?`, 'Does that look like what you want?', `Hey ${f}, still want the Christmas lights up?`, "No worries if now's not a good time. Want me to close this out?"]
      : [`Hey ${f}, what day works for me to swing by?`, 'Does later this week work?', `Hey ${f}, still want the Christmas lights up?`, "No worries if now's not a good time. Want me to close this out?"];
    const out = { reply: L[Math.min(c.nudges || 0, 3)].replace(/ ,/, ','), status: 'asking', facts: c.facts, note: c.note };
    if (k.approve) { c.draft = { text: out.reply, mode, status: out.status, facts: out.facts, note: out.note, at: new Date().toISOString() }; await save(db, phone, c); await ping(`✍️ Approve text to ${who(c)}`, out.reply, phone); return out; }
    return applyOut(db, phone, c, mode, out);
  }
  const out = await botTurn({ lead: c.lead, history: c.history.map(({ from, text }) => ({ from, text })), mode, rules: extra ? `${r}\nFor THIS text only, Jude says: ${extra}` : r, nextOpen: k.nextOpen, maxMiles: k.maxMiles });
  // The first text always goes out by itself; everything after waits for Jude while approve mode is on.
  if (k.approve && mode !== 'start') {
    c.draft = { text: out.reply || '', mode, status: out.status, facts: out.facts, note: out.note, at: new Date().toISOString() };
    c.pendingReply = false;
    await save(db, phone, c);
    const name = `${c.lead.first || ''} ${c.lead.last || ''}`.trim() || phone;
    await ping(`✍️ Approve text to ${name}`, out.reply || out.note, phone);
    await logEvent(db, phone, name, `✍️ Wrote a ${KIND[mode] || 'text'}${mode === 'nudge' ? ` #${(c.nudges || 0) + 1}` : ''}, waiting for your OK: "${out.reply}"`);
    return out;
  }
  return applyOut(db, phone, c, mode, out);
}

// Send a turn's text and apply its status (used right away in auto mode, or when Jude approves a draft).
async function applyOut(db, phone, c, mode, out) {
  const before = c.status;
  if (out.reply) {
    const id = await send(phone, out.reply);
    c.history.push({ from: 'bot', text: out.reply, id, at: new Date().toISOString() });
    c.sentIds = [...(c.sentIds || []), id].slice(-60);
  }
  Object.assign(c, { status: out.status, facts: out.facts || c.facts, note: out.note || c.note, pendingReply: false, lastBotAt: new Date().toISOString(), draft: null });
  if (mode === 'nudge') c.nudges = (c.nudges || 0) + 1;
  await save(db, phone, c);
  if (out.reply) await logEvent(db, phone, who(c), `📤 Sent ${KIND[mode] || 'text'}${mode === 'nudge' ? ` #${c.nudges}` : ''}: "${out.reply}"`);
  if (out.status !== before && out.status !== 'asking') await logEvent(db, phone, who(c), `${{ qualified: '✅ Qualified', handoff: '🙋 Handed to you', stop: '🛑 Stopped' }[out.status] || out.status}${out.note ? `: ${out.note}` : ''}`);
  const name = `${c.lead.first || ''} ${c.lead.last || ''}`.trim() || phone;
  // Their answer to the mockup ("is this what you had in mind?") → Jude: send the price, or remake it.
  if (c.stage === 'design' && out.status === 'handoff') {
    const yes = /^\s*YES/i.test(out.note || '');
    const O = await import('./lightsOptions.js'); await O.setDesign(phone, yes ? 'yes' : 'change', out.note);
    c.stage = yes ? 'designok' : 'change'; await save(db, phone, c);
    await ping(yes ? `👍 ${name} likes the mockup` : `✏️ ${name} wants the mockup changed`, yes ? 'Check the footage and send the price' : String(out.note || '').replace(/^\s*CHANGE:\s*/i, ''), phone);
    await logEvent(db, phone, name, yes ? '👍 Likes the mockup, waiting on you to send the price' : `✏️ Wants a change: ${String(out.note || '').replace(/^\s*CHANGE:\s*/i, '')}`);
    return out;
  }
  if (out.status === 'qualified' && !c.stage) {
    c.stage = 'qualified'; c.options = 'making'; await save(db, phone, c);
    await logEvent(db, phone, name, '📏 Qualified. Measuring their house + making their mockup');
    // Measure + mockup of exactly what they asked for (about a minute, runs in the background), then tell Jude it's ready.
    const job = autoEstimate(db, phone, name, out.facts?.areas || c.facts?.areas, out.facts?.color || c.facts?.color).catch(() => null);
    try { const { waitUntil } = await import('@vercel/functions'); waitUntil(job); } catch { /* local: just runs */ }
  }
  if (out.status !== before || mode === 'start') {
    if (out.status === 'qualified' && c.stage !== 'qualified') await ping(`✅ ${name} is qualified`, out.note || '', phone);
    else if (out.status === 'handoff') await ping(`🙋 ${name} needs you`, out.note, phone);
    else if (out.status === 'stop') await ping(`🛑 ${name}: bot stopped`, out.note, phone);
  }
  return out;
}

async function autoEstimate(db, phone, name, areas, color) {
  const O = await import('./lightsOptions.js');
  const o = await O.makeOptions(phone, '', O.wantFrom(areas, color));
  const f2 = await load(db, phone); if (f2) { f2.options = 'needed'; await save(db, phone, f2); }
  if (o.status === 'ready') {
    const ft = (o.feet?.easy || 0) + (o.feet?.medium || 0) + (o.feet?.hard || 0);
    await ping(`🖼️ ${name}'s mockup is ready`, `${o.want?.areas || 'Roofline'} · tap to check it and send`, phone);
    await logEvent(db, phone, name, `🖼️ Mockup ready (measured ${ft} ft), waiting for you to send it`);
  } else await ping(`⚠️ ${name}'s mockup didn't work`, o.error || 'Open it and make it again', phone);
}

// A Facebook lead just landed (after Jobber + the new-lead ping).
export async function startLive(L, opts = {}) {
  const db = getSupabaseAdmin();
  const phone = e164(L.phone);
  if (!phone) return { skipped: 'no phone' };
  const k = await cfg(db);
  const allowed = k.testOnly ? k.testPhones.includes(phone) : !!k.on[L.form];
  if (!allowed) return { skipped: k.testOnly ? 'test mode: not a test number' : 'form switched off' };
  if (await load(db, phone)) return { skipped: 'already texting them' };
  // Save them first (so a cut-off server still finishes them on the next run), then do the slow work.
  await save(db, phone, { raw: L, phone, history: [], status: 'asking', nudges: 0, sentIds: [], queued: true, startedAt: new Date().toISOString(), test: k.testOnly, ...(opts.fast ? { fast: true } : {}) });
  await logEvent(db, phone, `${L.first || ''} ${L.last || ''}`.trim(), `🆕 New lead from ${L.form || 'Facebook'}`);
  return proceed(db, phone);
}

// Find their house (Google), skip if not found / under the home-value minimum, then send (or draft) text #1 if it's 8–7.
async function proceed(db, phone) { return withLock(db, phone, () => proceedLocked(db, phone)); }
async function proceedLocked(db, phone) {
  const k = await cfg(db);
  const c = await load(db, phone);
  if (!c?.queued) return { skipped: 'not queued' };
  const L = c.raw || {};
  const name = `${L.first || ''} ${L.last || ''}`.trim() || phone;
  if (!c.lead) {
    const addr = [L.street, L.city || 'Rock Hill', 'SC', L.zip].filter(Boolean).join(', ');
    const geo = L.street ? await new Promise((ok) => handleLightsBot({ query: { addr }, method: 'GET' }, { json: ok, status() { return this; } }, db, 'lightsbot-geo').catch(() => ok({ notFound: true }))) : { notFound: true };
    if (geo.streetClean) { const { saveGooglePhoto } = await import('./lightsOptions.js'); await saveGooglePhoto(phone, geo.streetClean).catch(() => null); }
    c.lead = { first: L.first, last: L.last, street: L.street, city: L.city, form: L.form, extra: L.extra || [], housePhoto: false, houseAddr: geo.short || L.street, miles: geo.miles, homeValue: L.homeValue };
    if (!L.street || geo.notFound || !geo.lat) {
      Object.assign(c, { queued: false, status: 'skipped', note: `Not texted: couldn't find their house on Google (${L.street || 'no address'}). Check it and reach out yourself.` });
      await save(db, phone, c); await ping(`⏭️ ${name}: not texted`, c.note, phone); await logEvent(db, phone, name, `⏭️ ${c.note}`); return { skipped: 'house not found' };
    }
    if (L.homeValue && L.homeValue < k.minValue) {
      Object.assign(c, { queued: false, status: 'skipped', note: `Not texted: home worth about $${Math.round(L.homeValue / 1000)}k, under your $${Math.round(k.minValue / 1000)}k minimum.` });
      await save(db, phone, c); await ping(`⏭️ ${name}: not texted`, c.note, phone); await logEvent(db, phone, name, `⏭️ ${c.note}`); return { skipped: 'home value' };
    }
    await save(db, phone, c);
  }
  if (!inOfficeHours()) { if (!c.loggedQueue) { c.loggedQueue = true; await save(db, phone, c); await logEvent(db, phone, name, '⏰ Came in after hours, first text goes out at 8 AM'); } return { queued: true }; } // 8 AM run picks it up
  c.queued = false;
  if (!process.env.LIGHTS_FAST && !c.fast) await sleep(45000 + Math.random() * 45000); // a real person takes a minute or so to text back (demo runs skip the wait)
  await turn(db, phone, c, 'start');
  return { started: true };
}

// Quo webhook. No login (Quo calls it); the URL carries the secret saved in lights-bot-config.hookKey.
export async function handleLiveHook(req, res, db, waitUntil) {
  const k = await cfg(db);
  if (!k.hookKey || req.query?.k !== k.hookKey) return res.status(401).json({ error: 'bad key' });
  const type = req.body?.type || ''; const o = req.body?.data?.object || {};
  if (o.phoneNumberId && o.phoneNumberId !== LINE) return res.json({ ok: true, skip: 'other line' });
  const incoming = o.direction === 'incoming' || type === 'message.received';
  const phone = e164(incoming ? o.from : (Array.isArray(o.to) ? o.to[0] : o.to));
  const c = phone ? await load(db, phone) : null;
  if (!c) return res.json({ ok: true, skip: 'not a bot lead' });
  const name = `${c.lead.first || ''} ${c.lead.last || ''}`.trim() || phone;

  // Jude texted them himself (an outgoing text the bot didn't send) → bot steps back for good.
  if (!incoming) {
    if (o.id && !(c.sentIds || []).includes(o.id) && !c.paused) {
      Object.assign(c, { paused: true, status: c.status === 'asking' ? 'handoff' : c.status, note: c.note || 'You took over.' });
      c.history.push({ from: 'jude', text: String(o.text ?? o.body ?? ''), id: o.id, at: new Date().toISOString() });
      await save(db, phone, c);
      await logEvent(db, phone, name, '✋ You texted them yourself, bot stepped back');
    }
    return res.json({ ok: true, outgoing: true });
  }

  const text = String(o.text ?? o.body ?? '').trim();
  if (!o.id || c.history.some((m) => m.id === o.id)) return res.json({ ok: true, skip: 'dup' });
  c.history.push({ from: 'lead', text, id: o.id, at: o.createdAt || new Date().toISOString() });
  c.nudges = 0;
  await logEvent(db, phone, name, `💬 They texted: "${text}"`);
  // Bot's done (qualified / handed off / you took over / stopped): just tell Jude they texted.
  if (c.paused || c.status !== 'asking') {
    await save(db, phone, c);
    await ping(`💬 ${name} texted back`, text, phone);
    return res.json({ ok: true, told: 'jude' });
  }
  c.pendingReply = true; c.lastLeadId = o.id;
  await save(db, phone, c);
  if (!inOfficeHours()) return res.json({ ok: true, queued: true }); // the 8 AM cron answers it
  // Answer like a person: wait 30–60 s; if they send more meanwhile, the newest webhook answers all of it.
  waitUntil((async () => {
    if (!(await cfg(db)).approve) await sleep(30000 + Math.random() * 30000);
    await withLock(db, phone, async () => {
      const fresh = await load(db, phone);
      if (!fresh || fresh.paused || fresh.lastLeadId !== o.id || !fresh.pendingReply) return;
      await turn(db, phone, fresh, 'reply');
    });
  })().catch(() => null));
  return res.json({ ok: true, replying: true });
}

// Hourly (8 AM–7 PM): start leads that came in overnight, answer replies that came in overnight,
// and follow up with quiet leads: 1, 2, 4, then 8 office hours of quiet (8 AM–7 PM only), then stop.
function officeHoursSince(iso) {
  if (process.env.LIGHTS_FAST) return (Date.now() - new Date(iso).getTime()) / 60000; // test run: minutes count as hours
  let t = new Date(iso).getTime(); let h = 0; const now = Date.now();
  for (; t < now; t += 300000) { // count 5-minute steps that fall inside 8 AM–7 PM Eastern
    const hr = Number(new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }));
    if (hr >= 8 && hr < 19) h += 1 / 12;
  }
  return h;
}
export async function runLiveCron() {
  if (!inOfficeHours()) return { off: 'outside 8–7' };
  const db = getSupabaseAdmin();
  const { data } = await db.from('app_state').select('key,value').like('key', 'lights-live:%');
  const done = [];
  for (const row of data || []) {
    const c = row.value; const phone = c.phone;
    if (!c || c.paused || c.draft) continue;
    try {
      if (c.queued) { done.push(`${phone} ${JSON.stringify(await proceed(db, phone))}`); continue; }
      if (c.status !== 'asking' || c.stage === 'designok' || c.stage === 'qualified') continue;
      if (c.pendingReply) { await withLock(db, phone, async () => { const f = await load(db, phone); if (f?.pendingReply && !f.draft && !f.paused) await turn(db, phone, f, 'reply'); }); done.push(`${phone} replied`); continue; }
      const last = c.history[c.history.length - 1];
      if (!last || last.from !== 'bot') continue;
      const quietH = officeHoursSince(last.at || c.lastBotAt);
      const need = [1, 2, 4, 8][c.nudges || 0]; // office hours of quiet before follow-up 1 / 2 / 3 / 4
      if (need == null) { c.status = 'stop'; c.note = 'No reply after 4 follow-ups. Stopped.'; await save(db, phone, c); await logEvent(db, phone, who(c), '🛑 No reply after 4 follow-ups, stopped'); continue; }
      if (quietH >= need) { await withLock(db, phone, async () => { const f = await load(db, phone); const l = f?.history?.at(-1); if (f && !f.draft && !f.paused && f.status === 'asking' && l?.from === 'bot' && (f.nudges || 0) === (c.nudges || 0)) await turn(db, phone, f, 'nudge'); }); done.push(`${phone} nudged`); }
    } catch (e) { done.push(`${phone} error: ${e.message}`); }
  }
  return { done };
}

// Client tapped a button on their page.
//   design: 'yes' (mockup is what they want) | 'change'   ·   pick (after the price): 'yes' (set a time) | 'none' (too much)
export async function onPicked(phone, tap, o) {
  const db = getSupabaseAdmin();
  const c = await load(db, phone); if (!c) return;
  const name = who(c); const est = o.est || {};
  const [stage, title, body, said] = {
    'design:yes': ['designok', `👍 ${name} likes the mockup`, 'Check their footage and send the price', 'Yes, that\'s it 👍'],
    'design:change': ['change', `✏️ ${name} wants to change the mockup`, 'Bot is asking what to change', 'I want to change something'],
    'pick:yes': ['price', `🎯 ${name} is good with $${est.low}–$${est.high}`, 'Bot is setting a time for you to come by', PICK.yes],
    'pick:none': ['price', `💸 ${name} says it's more than they wanted`, 'Bot is asking their budget', PICK.none],
  }[tap] || [];
  if (!stage) return;
  await ping(title, body, phone);
  await logEvent(db, phone, name, `${title.split(' ')[0]} Tapped "${said}"`);
  if (c.paused) return;
  await withLock(db, phone, async () => {
    const f = await load(db, phone);
    Object.assign(f, { stage, status: 'asking', nudges: 0, ...(tap.startsWith('pick') ? { picked: tap.slice(5) } : {}) });
    f.history.push({ from: 'lead', text: `(tapped "${said}" on their page)`, at: new Date().toISOString() });
    await save(db, phone, f);
    if (tap === 'design:yes') { // fixed short reply, no AI
      const out = { reply: "Awesome! Let me put your price together.", status: 'asking', facts: f.facts, note: f.note };
      if ((await cfg(db)).approve) { f.draft = { text: out.reply, mode: 'reply', status: 'asking', facts: f.facts, note: f.note, at: new Date().toISOString() }; await save(db, phone, f); await ping(`✍️ Approve text to ${name}`, out.reply, phone); }
      else await applyOut(db, phone, f, 'reply', out);
      return;
    }
    if (inOfficeHours()) await turn(db, phone, f, 'reply'); else { f.pendingReply = true; await save(db, phone, f); }
  });
}

// Owner actions from the Lights bot page.
//   lightsbot-live            GET  → every live lead (newest first)
//   lightsbot-live-approve    POST { phone, text? } → send the draft (edited text if given)
//   lightsbot-live-redo       POST { phone, say } → rewrite the draft with Jude's note
//   lightsbot-live-skip       POST { phone } → throw the draft away, bot waits
//   lightsbot-live-pause      POST { phone, paused } → stop / resume the bot for this lead
//   lightsbot-live-test       POST {} → pretend Jude's own number just filled out the form
export async function handleLiveOwner(action, req, res, db) {
  const phone = e164(req.body?.phone);
  if (action === 'lightsbot-live') {
    const { data } = await db.from('app_state').select('value').like('key', 'lights-live:%');
    const list = (data || []).map((r) => r.value).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return res.json({ list, cfg: await cfg(db) });
  }
  if (action === 'lightsbot-live-log') {
    const { data } = await db.from('app_state').select('value').eq('key', 'lights-bot-log').maybeSingle();
    return res.json({ list: data?.value?.list || [], cfg: await cfg(db) });
  }
  if (action === 'lightsbot-live-settings') {
    const { data: prev } = await db.from('app_state').select('value,org_id').eq('key', 'lights-bot-config').maybeSingle();
    const v = { ...(prev?.value || {}) };
    if (typeof req.body?.approve === 'boolean') v.approve = req.body.approve;
    await db.from('app_state').upsert({ key: 'lights-bot-config', value: v, ...(prev?.org_id ? { org_id: prev.org_id } : {}) }, { onConflict: 'key' });
    return res.json({ ok: true, cfg: await cfg(db) });
  }
  if (action === 'lightsbot-live-options') { // GET ?phone= → options + pictures
    const ph = e164(req.query?.phone);
    const O = await import('./lightsOptions.js');
    const o = await O.getOptions(ph);
    const imgs = {};
    for (const k of ['photo', 'mock']) imgs[k] = (await db.from('app_state').select('value').eq('key', `lo-img:${ph}:${k}`).maybeSingle()).data?.value?.src || '';
    return res.json({ o, imgs, url: o?.token ? O.optionsUrl(o.token) : '' });
  }
  if (action === 'lightsbot-live-make') {
    const O = await import('./lightsOptions.js');
    const photo = /^data:image\//.test(req.body?.photo || '') ? req.body.photo : '';
    const c9 = await load(db, phone);
    const job = O.makeOptions(phone, photo, req.body?.want || O.wantFrom(c9?.facts?.areas, c9?.facts?.color), String(req.body?.note || '').slice(0, 300));
    try { const { waitUntil } = await import('@vercel/functions'); waitUntil(job); } catch { /* local */ }
    await logEvent(db, phone, who(c9 || { phone }), `🎨 Remaking their mockup${req.body?.note ? `: ${String(req.body.note).slice(0, 80)}` : ''}`);
    return res.json({ ok: true });
  }
  if (action === 'lightsbot-live-prices') { const O = await import('./lightsOptions.js'); return res.json({ o: await O.setPrices(phone, req.body || {}) }); }
  // Step 1: the mockup, no price ("does this look like what you want?").  Step 2: the price (same link, now shows the range).
  if (action === 'lightsbot-live-senddesign' || action === 'lightsbot-live-sendprice') {
    const O = await import('./lightsOptions.js');
    const isPrice = action === 'lightsbot-live-sendprice';
    const o = await O.getOptions(phone); const c0 = await load(db, phone);
    if (!o?.token || o.status !== 'ready' || !c0) return res.status(400).json({ error: 'Estimate not ready' });
    const url = O.optionsUrl(o.token);
    const text = String(req.body?.text || (isPrice
      ? `Perfect! Your rough price is $${o.est.low.toLocaleString()}–$${o.est.high.toLocaleString()}. It's all on your page: ${url}\n\nWhat day works for me to swing by and lock it in?`
      : `Here's your house lit up 🎄 ${O.mockupUrl(o.token)}\n\nIs this what you had in mind?`)).slice(0, 1000);
    await O.markSent(phone, isPrice ? 'price' : 'design');
    await withLock(db, phone, async () => {
      const c1 = await load(db, phone);
      Object.assign(c1, { stage: isPrice ? 'price' : 'design', options: isPrice ? 'priced' : 'sent', status: 'asking', nudges: 0, draft: null, paused: false });
      await save(db, phone, c1);
      await applyOut(db, phone, c1, 'reply', { reply: text, status: 'asking', facts: c1.facts, note: c1.note });
    });
    await logEvent(db, phone, who(c0), isPrice ? `💲 Sent their price ($${o.est.low}–$${o.est.high})` : '🖼️ Sent their mockup');
    return res.json({ ok: true });
  }
  if (action === 'lightsbot-live-test') {
    const k = await cfg(db);
    const p0 = k.testPhones[0];
    await db.from('app_state').delete().eq('key', keyFor(p0));
    const out = await startLive({ first: 'Jude', last: 'Wilson', phone: p0, street: '1678 Saybrook Ct', city: 'Rock Hill', zip: '29732', form: 'Lights - $150 off (Dec 202)', extra: ['what would you like lit up: go_all_out'], homeValue: 671000 }, { fast: !!req.body?.fast });
    return res.json(out);
  }
  const c = phone ? await load(db, phone) : null;
  if (!c) return res.status(404).json({ error: 'No such lead' });
  if (action === 'lightsbot-live-approve') {
    if (!c.draft) return res.status(400).json({ error: 'Nothing to approve' });
    const d = c.draft; const text = String(req.body?.text ?? d.text).trim().slice(0, 1500);
    await applyOut(db, phone, c, d.mode, { reply: text, status: d.status, facts: d.facts, note: d.note });
    return res.json({ ok: true, c: await load(db, phone) });
  }
  if (action === 'lightsbot-live-redo') {
    const d = c.draft; if (!d) return res.status(400).json({ error: 'Nothing to redo' });
    await turn(db, phone, c, d.mode, String(req.body?.say || '').slice(0, 500));
    return res.json({ ok: true, c: await load(db, phone) });
  }
  if (action === 'lightsbot-live-skip') { c.draft = null; await save(db, phone, c); return res.json({ ok: true, c }); }
  if (action === 'lightsbot-live-pause') { c.paused = !!req.body?.paused; if (c.paused) c.draft = null; await save(db, phone, c); await logEvent(db, phone, who(c), c.paused ? '✋ You stopped the bot' : '▶️ You turned the bot back on'); return res.json({ ok: true, c }); }
  return res.status(400).json({ error: 'Unknown action' });
}

export const liveEnv = () => !!process.env.QUO_API_KEY;
