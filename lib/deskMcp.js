/* global process, Buffer */
// Hub connector for Claude (MCP over plain HTTP POST, no session). Lets Jude's Desk artifact and the Claude chat
// read the Christmas-lights Facebook leads and make a lead's mockup + landing page, without a Hub login.
//
//   POST /api/mcp?k=<DESK_MCP_KEY>   (or Authorization: Bearer <DESK_MCP_KEY>)
//
// Locked: with no DESK_MCP_KEY set on the server every request is refused.
// Only two tools send a text: start_bot_demo (Jude's own test phone only) and approve_bot_draft (sends the draft Jude OKs).
// Tools:
//   list_lights_leads   → the Facebook lights leads: form answers, miles, bot status, mockup status + links
//   get_house_photo     → the lead's Street View photo (finds and saves it the first time)
//   make_lights_mockup  → measure + mockup + landing page for what they want (runs ~1–2 min in the background)
//   get_lights_mockup   → mockup status, the picture, price range and the landing page link
//   start_bot_demo      → same as the Hub's "Pretend I filled out the form": the bot texts Jude's own test phone
//   get_bot_chat        → one lead's bot conversation: texts so far, the draft waiting for Jude, status
//   approve_bot_draft   → send the waiting draft (edited text if given)
import crypto from 'node:crypto';
import { getSupabaseAdmin } from './supabaseAdmin.js';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const e164 = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length === 10 ? `+1${d}` : d.length === 11 && d[0] === '1' ? `+${d}` : ''; };
const get = async (db, key) => (await db.from('app_state').select('value').eq('key', key).maybeSingle()).data?.value || null;
const put = async (db, key, value) => {
  const org = (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
  await db.from('app_state').upsert({ key, value, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
};
const pretty = (v) => String(v || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();

// Form answers come in as "question: answer" lines (lib/metaLeads.js readFields → extra).
export function answerFor(extra = [], re, notRe) {
  for (const line of extra) {
    const i = String(line).indexOf(':'); if (i < 0) continue;
    const q = line.slice(0, i); if (!re.test(q) || (notRe && notRe.test(q))) continue;
    return pretty(line.slice(i + 1));
  }
  return '';
}
export function botLabel(c) {
  if (!c) return 'Not texted';
  if (c.status === 'skipped') return 'Skipped';
  if (c.queued) return 'Queued';
  if (c.paused) return 'Stopped';
  if (c.draft) return 'Draft waiting on you';
  if (c.status === 'handoff') return 'Needs you';
  if (c.status === 'qualified') return 'Qualified';
  if (c.status === 'asking') return 'Texting';
  return c.status ? pretty(c.status) : 'Texting';
}

async function fbLightsLeads(db, days) {
  const { data } = await db.from('app_state').select('key, value').like('key', 'fb-lead:%').order('updated_at', { ascending: false }).limit(300);
  const since = Date.now() - days * 86400000;
  const seen = new Set(); const out = [];
  const rows = (data || []).map((r) => ({ id: r.key.slice('fb-lead:'.length), ...r.value })).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  for (const L of rows) {
    if (!/light|christmas|wreath/i.test(L.form || '')) continue;
    if (new Date(L.at || 0).getTime() < since) continue;
    const phone = e164(L.phone); if (!phone || seen.has(phone)) continue;
    seen.add(phone); out.push({ ...L, phone });
  }
  return out;
}

async function listLeads(args) {
  const db = getSupabaseAdmin();
  const days = Math.min(60, Math.max(1, Number(args?.days) || 14));
  const O = await import('./lightsOptions.js');
  const [leads, live, opts, imgs, geos] = await Promise.all([
    fbLightsLeads(db, days),
    db.from('app_state').select('key, value').like('key', 'lights-live:%'),
    db.from('app_state').select('key, value').like('key', 'lo:%'),
    db.from('app_state').select('key').like('key', 'lo-img:%:photo'),
    db.from('app_state').select('key, value').like('key', 'desk-geo:%'),
  ]);
  const by = (res, prefix) => Object.fromEntries((res.data || []).map((r) => [r.key.slice(prefix.length), r.value]));
  const liveBy = by(live, 'lights-live:'); const optBy = by(opts, 'lo:'); const geoBy = by(geos, 'desk-geo:');
  const hasImg = new Set((imgs.data || []).map((r) => r.key.slice('lo-img:'.length, -':photo'.length)));
  return {
    count: leads.length,
    leads: leads.map((L) => {
      const c = liveBy[L.phone]; const o = optBy[L.phone]; const g = geoBy[L.phone];
      const miles = Number.isFinite(c?.lead?.miles) ? c.lead.miles : Number.isFinite(g?.miles) ? g.miles : null;
      return {
        id: L.id, phone: L.phone, name: `${L.first || ''} ${L.last || ''}`.trim() || 'New lead', at: L.at, form: L.form || '',
        budget: answerFor(L.extra, /budget|spend|invest|price/i),
        wants: answerFor(L.extra, /lit|light|want|interest|looking/i, /budget|spend|invest|price/i),
        answers: L.extra || [],
        street: L.street || '', city: L.city || '', zip: L.zip || '', address: [L.street, L.city].filter(Boolean).join(', '),
        jobberUrl: L.requestUrl || '', miles,
        bot: botLabel(c), botNote: c?.note || '', hasPhoto: hasImg.has(L.phone), photoChecked: !!g,
        mockup: o ? { status: o.status, step: o.step || '', error: o.error || '', want: o.want || null, installBy: o.installBy || '',
          low: o.est?.low ?? null, high: o.est?.high ?? null, pageUrl: o.token && o.status === 'ready' ? O.optionsUrl(o.token) : '', pictureUrl: o.token && o.status === 'ready' ? O.mockupUrl(o.token) : '' } : null,
      };
    }),
  };
}

async function shrink(src, width, quality) {
  const m = /^data:image\/[a-z]+;base64,(.+)$/s.exec(src || ''); if (!m) return '';
  const sharp = (await import('sharp')).default;
  const buf = await sharp(Buffer.from(m[1], 'base64')).rotate().resize({ width, withoutEnlargement: true }).jpeg({ quality }).toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

// The saved house photo, or (first time) find the house on Google the same way the bot does and save it.
async function ensurePhoto(db, phone, refresh = false) {
  let src = (await get(db, `lo-img:${phone}:photo`))?.src || '';
  let g = await get(db, `desk-geo:${phone}`);
  if (src && !refresh) return { src, geo: g };
  const K = !!process.env.GOOGLE_MAPS_SERVER_KEY; // without it the Hub can't look at Street View at all
  if (g && !g.found && !refresh && (g.keyed || !K)) return { src: '', geo: K ? g : { ...g, why: "The Hub server has no Google Maps key (GOOGLE_MAPS_SERVER_KEY), so it can't get house photos yet" } };
  const L = (await fbLightsLeads(db, 60)).find((x) => x.phone === phone);
  if (!L) return { src, geo: g, error: 'No such lead' };
  if (!L.street) { g = { found: false, why: 'No address on the form', at: new Date().toISOString() }; await put(db, `desk-geo:${phone}`, g); return { src: '', geo: g }; }
  const { handleLightsBot } = await import('./lightsBot.js');
  const addr = [L.street, L.city || 'Rock Hill', 'SC', L.zip].filter(Boolean).join(', ');
  const geo = await new Promise((ok) => handleLightsBot({ query: { addr }, method: 'GET' }, { json: ok, status() { return this; } }, db, 'lightsbot-geo').catch(() => ok({ notFound: true })));
  if (geo.streetClean) { const { saveGooglePhoto } = await import('./lightsOptions.js'); await saveGooglePhoto(phone, geo.streetClean); src = geo.streetClean; }
  g = { found: !!geo.streetClean, keyed: K, miles: Number.isFinite(geo.miles) ? geo.miles : null, short: geo.short || '', photoDate: geo.streetDate || '',
    why: geo.streetClean ? '' : !K ? "The Hub server has no Google Maps key (GOOGLE_MAPS_SERVER_KEY), so it can't get house photos yet" : geo.notFound || !geo.lat ? "Couldn't find the address on Google" : 'No Street View photo there', at: new Date().toISOString() };
  await put(db, `desk-geo:${phone}`, g);
  return { src, geo: g };
}

async function housePhoto(args) {
  const phone = e164(args?.phone); if (!phone) throw new Error('phone is required');
  const db = getSupabaseAdmin();
  const { src, geo, error } = await ensurePhoto(db, phone, !!args?.refresh);
  if (error) throw new Error(error);
  if (!src) return { phone, found: false, why: geo?.why || 'No photo', miles: geo?.miles ?? null };
  return { phone, found: true, miles: geo?.miles ?? null, photoDate: geo?.photoDate || '', src: await shrink(src, Math.min(960, Math.max(160, Number(args?.width) || 480)), 74) };
}

const COLORS = ['warm white', 'multicolor', 'cool white'];
async function makeMockup(args) {
  const phone = e164(args?.phone); if (!phone) throw new Error('phone is required');
  const db = getSupabaseAdmin();
  const O = await import('./lightsOptions.js');
  const prev = (await O.getOptions(phone)) || {};
  if (prev.status === 'working' && Date.now() - new Date(prev.at || 0).getTime() < 240000) return { ok: true, phone, status: 'working', step: prev.step || '', already: true };
  const { src, geo, error } = await ensurePhoto(db, phone);
  if (error) throw new Error(error);
  if (!src) throw new Error(`No house photo for this lead (${geo?.why || 'not found'}). Upload one in the Hub first.`);
  const where = String(args?.where || '').slice(0, 200);
  const color = COLORS.includes(String(args?.color || '').toLowerCase()) ? String(args.color).toLowerCase() : 'warm white';
  const want = { roof: args?.roof !== false, bushes: !!args?.bushes, trees: !!args?.trees, wreath: !!args?.wreath, color,
    areas: where || [args?.roof !== false && 'roofline', args?.bushes && 'bushes', args?.trees && 'trees', args?.wreath && 'wreath'].filter(Boolean).join(', '), colorText: color };
  if (!want.roof && !want.bushes && !want.trees && !want.wreath) throw new Error('Pick at least one thing to light.');
  const installBy = String(args?.install_by || '').slice(0, 60);
  const note = [where && `Where they want lights: ${where}.`, String(args?.note || '').slice(0, 240)].filter(Boolean).join(' ');
  if (installBy !== (prev.installBy || '')) await put(db, `lo:${phone}`, { ...prev, installBy });
  const job = O.makeOptions(phone, '', want, note);
  try { const { waitUntil } = await import('@vercel/functions'); waitUntil(job); } catch { /* local */ }
  await new Promise((r) => setTimeout(r, 600)); // let the "working" row land before the first status check
  return { ok: true, phone, status: 'working', want, installBy };
}

async function getMockup(args) {
  const phone = e164(args?.phone); if (!phone) throw new Error('phone is required');
  const db = getSupabaseAdmin();
  const O = await import('./lightsOptions.js');
  const o = await O.getOptions(phone);
  if (!o) return { phone, status: 'none' };
  const ready = o.status === 'ready';
  const out = { phone, status: o.status, step: o.step || '', error: o.error || '', want: o.want || null, installBy: o.installBy || '',
    feet: o.feet || null, bushes: o.bushes ?? null, trees: o.trees ?? null, low: o.est?.low ?? null, high: o.est?.high ?? null, items: o.est?.items || [],
    pageUrl: ready && o.token ? O.optionsUrl(o.token) : '', pictureUrl: ready && o.token ? O.mockupUrl(o.token) : '',
    sentDesignAt: o.designSentAt || '', sentPriceAt: o.priceSentAt || '' };
  if (ready && args?.image !== false) out.src = await shrink((await get(db, `lo-img:${phone}:mock`))?.src, Math.min(1280, Math.max(240, Number(args?.width) || 720)), 76);
  return out;
}

// The Hub's own owner actions (lib/lightsLive.js handleLiveOwner), called the way the Hub page calls them.
async function owner(action, body = {}, query = {}) {
  const { handleLiveOwner } = await import('./lightsLive.js');
  return new Promise((ok, bad) => {
    let code = 200;
    const res = { status(c) { code = c; return res; }, json(d) { if (code >= 400) bad(new Error(d?.error || `Hub error ${code}`)); else ok(d); return res; } };
    handleLiveOwner(action, { method: 'POST', body, query }, res, getSupabaseAdmin()).catch(bad);
  });
}
const testPhone = async (db) => (await get(db, 'lights-bot-config'))?.testPhones?.[0] || '+18034878656';

async function startDemo() {
  if (!process.env.QUO_API_KEY) throw new Error('QUO_API_KEY is not set on the Hub server.');
  const db = getSupabaseAdmin();
  const phone = await testPhone(db);
  await db.from('app_state').delete().eq('key', `lights-live-lock:${phone}`); // a cut-off earlier run can leave its lock behind
  // Wipes the old test chat and starts over. fast = skip the "real person" minute so the first text goes out right away.
  const out = await owner('lightsbot-live-test', { fast: true });
  if (out?.skipped) throw new Error(`The bot didn't start: ${out.skipped}.`);
  if (out?.busy) throw new Error('The bot is still busy with the last demo. Try again in a minute.');
  const chat = await botChat({ phone });
  return { ...chat, ok: true, note: out?.queued ? "It's outside 8 AM to 7 PM, so the first text goes out at 8 AM." : 'Demo started. The first text is on its way to the test phone.' };
}

async function botChat(args) {
  const db = getSupabaseAdmin();
  const phone = e164(args?.phone) || (await testPhone(db));
  const c = await get(db, `lights-live:${phone}`);
  if (!c) return { found: false, phone };
  const L = c.lead || c.raw || {};
  return { found: true, phone, name: `${L.first || ''} ${L.last || ''}`.trim() || phone, test: !!c.test, status: botLabel(c), stage: c.stage || '', paused: !!c.paused, queued: !!c.queued,
    note: c.note || '', facts: c.facts || null, startedAt: c.startedAt || '', at: c.at || '',
    history: (c.history || []).slice(-40).map((m) => ({ from: m.from, text: m.text, at: m.at || '' })),
    draft: c.draft ? { text: c.draft.text || '', note: c.draft.note || '', at: c.draft.at || '' } : null };
}

async function approveDraft(args) {
  const phone = e164(args?.phone); if (!phone) throw new Error('phone is required');
  const body = { phone }; if (typeof args?.text === 'string' && args.text.trim()) body.text = args.text;
  await owner('lightsbot-live-approve', body);
  return botChat({ phone });
}

const PHONE = { type: 'string', description: "The lead's phone number, as list_lights_leads returns it (+1XXXXXXXXXX)." };
export const TOOLS = [
  { name: 'list_lights_leads', run: listLeads, readOnly: true,
    description: "List the Facebook Christmas-lights leads in Hey Jude's Hub, newest first: name, phone, address, when they came in, which ad form, their form answers (budget, what they want lit), miles from home base, whether the bot has texted them, and their mockup / landing page status and links.",
    inputSchema: { type: 'object', additionalProperties: false, properties: { days: { type: 'integer', minimum: 1, maximum: 60, description: 'How many days back to look (default 14).' } } } },
  { name: 'get_house_photo', run: housePhoto, readOnly: true,
    description: "Get the Street View photo of a lead's house as a JPEG data URL (field src). The first call for a lead finds the house on Google and saves the photo, which can take 10 to 20 seconds; later calls are quick. Also returns miles from home base.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['phone'], properties: { phone: PHONE, width: { type: 'integer', minimum: 160, maximum: 960, description: 'Picture width in pixels (default 480).' }, refresh: { type: 'boolean', description: 'Look the house up again even if a photo is saved.' } } } },
  { name: 'make_lights_mockup', run: makeMockup, readOnly: false,
    description: "Make (or remake) a lead's Christmas-lights mockup and landing page: measures the roofline, lights up exactly what you pick on their house photo, and works out a rough price range. Runs in the background for about one to two minutes; check get_lights_mockup for the result. Does not text the lead.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['phone'], properties: { phone: PHONE,
      roof: { type: 'boolean', description: 'Light the front roofline (default true).' }, bushes: { type: 'boolean' }, trees: { type: 'boolean' }, wreath: { type: 'boolean' },
      color: { type: 'string', enum: COLORS, description: 'Bulb color (default warm white).' },
      where: { type: 'string', description: 'In plain words, where they want the lights, e.g. "front roofline and the two porch columns".' },
      install_by: { type: 'string', description: 'The date they want the lights up by, e.g. "Dec 12".' },
      note: { type: 'string', description: 'Anything else the picture should follow.' } } } },
  { name: 'get_lights_mockup', run: getMockup, readOnly: true,
    description: "Check a lead's mockup: status (none, working, ready, error), the lit-up picture as a JPEG data URL (field src), the measured feet, the rough price range, and the landing page link to send them.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['phone'], properties: { phone: PHONE, image: { type: 'boolean', description: 'Set false to skip the picture.' }, width: { type: 'integer', minimum: 240, maximum: 1280, description: 'Picture width in pixels (default 720).' } } } },
  { name: 'start_bot_demo', run: startDemo, readOnly: false,
    description: "Run the lights text bot demo: the same as the Hub's \"Pretend I filled out the form\" button. Wipes the previous test chat and has the bot text Jude's OWN test phone as if he were a new Facebook lead. The first text arrives after about a minute. Never texts a real lead.",
    inputSchema: { type: 'object', additionalProperties: false, properties: {} } },
  { name: 'get_bot_chat', run: botChat, readOnly: true,
    description: "Read one lead's conversation with the lights text bot: every text so far (from bot, lead or jude), the draft the bot wants to send next if one is waiting for Jude's OK, and the status. With no phone it reads the demo chat on Jude's test phone.",
    inputSchema: { type: 'object', additionalProperties: false, properties: { phone: PHONE } } },
  { name: 'approve_bot_draft', run: approveDraft, readOnly: false,
    description: "Send the text the bot has drafted for this lead (this TEXTS them from the business line). Pass text to send an edited version instead. Fails if no draft is waiting.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['phone'], properties: { phone: PHONE, text: { type: 'string', description: 'Edited text to send instead of the draft.' } } } },
];

const safeEqual = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export async function rpc(m, tools = TOOLS) {
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
  if (m.id === undefined || m.id === null) return null; // notification: nothing to answer
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') {
    const asked = m.params?.protocolVersion;
    return ok({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "Hey Jude's Hub", version: '1.0.0' },
      instructions: "Hey Jude's Hub: Christmas-lights Facebook leads, their house photos, their mockup + landing page, and the lights text bot. Only start_bot_demo (Jude's own test phone) and approve_bot_draft send a text." });
  }
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') return ok({ tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: t.readOnly, openWorldHint: false } })) });
  if (m.method === 'tools/call') {
    const t = tools.find((x) => x.name === m.params?.name);
    if (!t) return { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `Unknown tool: ${m.params?.name}` } };
    try {
      const data = await t.run(m.params?.arguments || {});
      return ok({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false });
    } catch (e) {
      return ok({ content: [{ type: 'text', text: String(e?.message || e).slice(0, 400) }], isError: true });
    }
  }
  return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } };
}

export async function handleMcp(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const KEY = process.env.DESK_MCP_KEY || '';
  if (KEY.length < 24) return res.status(503).json({ error: 'DESK_MCP_KEY is not set on the Hub server.' });
  const given = String(req.query?.k || '') || String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '');
  if (!given || !safeEqual(given, KEY)) return res.status(401).json({ error: 'unauthorized' });
  if (req.method === 'DELETE') return res.status(200).end();
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'POST only' }); }
  const body = req.body;
  const batch = Array.isArray(body);
  const out = [];
  for (const m of batch ? body.slice(0, 20) : [body]) { const r = await rpc(m); if (r) out.push(r); }
  if (!out.length) return res.status(202).end();
  res.setHeader('Content-Type', 'application/json');
  return res.status(200).send(JSON.stringify(batch ? out : out[0]));
}
