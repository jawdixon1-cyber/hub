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
//   list_videos         → Instagram videos + numbers from the videos table (clients / teach account), newest first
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

// Real drive time from the shop to a lead: Census geocoder for the address, OSRM for the road route. Saved per lead (desk-drive:<phone>).
async function driveTime(db, L) {
  const j = (u) => fetch(u, { signal: AbortSignal.timeout(9000), headers: { 'User-Agent': 'heyjudes-hub/1.0' } }).then((x) => x.json()).catch(() => null);
  const tries = [[L.street, L.city, L.zip], [L.street, L.city, 'SC'], [L.street, L.city, 'NC']].filter((t) => t[0] && t[2]).map((t) => t.filter(Boolean).join(', '));
  let c = null;
  for (const addr of [...new Set(tries)]) {
    c = (await j(`https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=${encodeURIComponent(addr)}&benchmark=Public_AR_Current&format=json`))?.result?.addressMatches?.[0];
    if (c) break;
  }
  const out = { at: new Date().toISOString(), street: L.street || '' };
  if (!c) { out.why = 'address not found'; await put(db, `desk-drive:${L.phone}`, out); return out; }
  const { data: sc } = await db.from('app_state').select('value').like('key', '%schedColors').maybeSingle();
  const { data: bs } = await db.from('app_state').select('value').like('key', '%businessSettings').maybeSingle();
  const home = sc?.value?.home?.lat ? sc.value.home : bs?.value?.lat ? { lat: Number(bs.value.lat), lng: Number(bs.value.lon) } : null;
  if (!home) { out.why = 'no shop address saved'; return out; }
  const r = (await j(`https://router.project-osrm.org/route/v1/driving/${Number(home.lng)},${Number(home.lat)};${c.coordinates.x},${c.coordinates.y}?overview=false`))?.routes?.[0];
  if (!r) { out.why = 'no route'; return out; } // not saved, so it is tried again next time
  out.mins = Math.round(r.duration / 60); out.roadMiles = Math.round(r.distance / 160.934) / 10; out.matched = c.matchedAddress || '';
  await put(db, `desk-drive:${L.phone}`, out);
  return out;
}

async function listLeads(args) {
  const db = getSupabaseAdmin();
  const days = Math.min(60, Math.max(1, Number(args?.days) || 14));
  const O = await import('./lightsOptions.js');
  const [leads, live, opts, imgs, geos, drives] = await Promise.all([
    fbLightsLeads(db, days),
    db.from('app_state').select('key, value').like('key', 'lights-live:%'),
    db.from('app_state').select('key, value').like('key', 'lo:%'),
    db.from('app_state').select('key').like('key', 'lo-img:%:photo'),
    db.from('app_state').select('key, value').like('key', 'desk-geo:%'),
    db.from('app_state').select('key, value').like('key', 'desk-drive:%'),
  ]);
  const by = (res, prefix) => Object.fromEntries((res.data || []).map((r) => [r.key.slice(prefix.length), r.value]));
  const liveBy = by(live, 'lights-live:'); const optBy = by(opts, 'lo:'); const geoBy = by(geos, 'desk-geo:');
  const hasImg = new Set((imgs.data || []).map((r) => r.key.slice('lo-img:'.length, -':photo'.length)));
  const driveBy = by(drives, 'desk-drive:');
  // Work out drive time for up to 4 leads that have none yet (or whose address changed); they show on the next refresh.
  const todo = leads.filter((L) => L.street && (!driveBy[L.phone] || driveBy[L.phone].street !== L.street)).slice(0, 4);
  if (todo.length) { const job = (async () => { for (const L of todo) await driveTime(db, L).catch(() => null); })(); try { const { waitUntil } = await import('@vercel/functions'); waitUntil(job); } catch { /* local */ } }
  return {
    count: leads.length,
    leads: leads.map((L) => {
      const c = liveBy[L.phone]; const o = optBy[L.phone]; const g = geoBy[L.phone];
      const miles = Number.isFinite(c?.lead?.miles) ? c.lead.miles : Number.isFinite(g?.miles) ? g.miles : null;
      return {
        id: L.id, phone: L.phone, name: `${L.first || ''} ${L.last || ''}`.trim() || 'New lead', at: L.at, form: L.form || '',
        email: String(L.email || '').trim(),
        budget: answerFor(L.extra, /budget|spend|invest|price/i),
        wants: answerFor(L.extra, /lit|light|want|interest|looking/i, /budget|spend|invest|price/i),
        answers: L.extra || [],
        street: L.street || '', city: L.city || '', zip: L.zip || '', address: [L.street, L.city].filter(Boolean).join(', '),
        jobberUrl: L.requestUrl || '', miles,
        driveMin: Number.isFinite(driveBy[L.phone]?.mins) ? driveBy[L.phone].mins : null,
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
  const K = !!(process.env.GOOGLE_MAPS_SERVER_KEY || process.env.GOOGLE_PLACES_API_KEY || process.env.GOOGLE_PLACES_KEY); // without a Google key the Hub can't look at Street View at all
  const fresh = g && new Date(g.at || 0).getTime() > Date.parse('2026-12-07T19:50:00Z') && !/Google said/.test(g.why || ''); // "not found" answers from before the Maps key worked don't count
  if (g && !g.found && !refresh && fresh && (g.keyed || !K)) return { src: '', geo: K ? g : { ...g, why: "The Hub server has no Google Maps key (GOOGLE_MAPS_SERVER_KEY), so it can't get house photos yet" } };
  const L = (await fbLightsLeads(db, 60)).find((x) => x.phone === phone);
  if (!L) return { src, geo: g, error: 'No such lead' };
  if (!L.street) { g = { found: false, why: 'No address on the form', at: new Date().toISOString() }; await put(db, `desk-geo:${phone}`, g); return { src: '', geo: g }; }
  const { handleLightsBot } = await import('./lightsBot.js');
  const addr = (L.zip ? [L.street, L.city, L.zip] : [L.street, L.city || 'Rock Hill', 'SC']).filter(Boolean).join(', '); // with a ZIP, don't force SC (Charlotte leads are NC)
  const geo = await new Promise((ok) => handleLightsBot({ query: { addr }, method: 'GET' }, { json: ok, status() { return this; } }, db, 'lightsbot-geo').catch(() => ok({ notFound: true })));
  if (geo.streetClean) { const { saveGooglePhoto } = await import('./lightsOptions.js'); await saveGooglePhoto(phone, geo.streetClean); src = geo.streetClean; }
  g = { found: !!geo.streetClean, keyed: K, miles: Number.isFinite(geo.miles) ? geo.miles : null, short: geo.short || '', photoDate: geo.streetDate || '',
    why: geo.streetClean ? '' : !K ? "The Hub server has no Google Maps key (GOOGLE_MAPS_SERVER_KEY), so it can't get house photos yet" : geo.notFound || !geo.lat ? "Couldn't find the address on Google" : `No Street View photo there${geo.sv && geo.sv !== 'ZERO_RESULTS' ? ` (Google said: ${geo.sv}${geo.svMsg ? ', ' + geo.svMsg : ''})` : ''}`, at: new Date().toISOString() };
  await put(db, `desk-geo:${phone}`, g);
  return { src, geo: g };
}

async function housePhoto(args) {
  const phone = e164(args?.phone); if (!phone) throw new Error('phone is required');
  const db = getSupabaseAdmin();
  // saved_only: just the photo already on file (no Google lookup). mine = Jude put this photo in himself on the Desk.
  const { src, geo, error } = args?.saved_only
    ? { src: (await get(db, `lo-img:${phone}:photo`))?.src || '', geo: await get(db, `desk-geo:${phone}`) }
    : await ensurePhoto(db, phone, !!args?.refresh);
  if (error) throw new Error(error);
  if (!src) return { phone, found: false, why: geo?.why || 'No photo', miles: geo?.miles ?? null };
  return { phone, found: true, mine: !!geo?.mine, miles: geo?.miles ?? null, photoDate: geo?.photoDate || '', src: await shrink(src, Math.min(960, Math.max(160, Number(args?.width) || 480)), 74) };
}

// Bulb colors Jude can pick → the design names api/lights-mockup.js knows (src/lib/lightsPrompt.js DESIGNS).
const DESIGN = { 'warm white': 'warm', 'cool white': 'cool', multicolor: 'multi', 'red & white': 'redwhite', 'red & green': 'redgreen' };
const COLORS = Object.keys(DESIGN);
const IMG = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/s;

// Roofline lines Jude drew on the photo: [[[x,y],[x,y],…],…] with x,y from 0 to 1 across the picture.
function cleanLines(lines) {
  const n = (v) => Math.min(1, Math.max(0, Number(v)));
  return (Array.isArray(lines) ? lines : []).slice(0, 40)
    .map((l) => (Array.isArray(l) ? l : []).slice(0, 80).filter((q) => Array.isArray(q) && Number.isFinite(Number(q[0])) && Number.isFinite(Number(q[1]))).map((q) => [n(q[0]), n(q[1])]))
    .filter((l) => l.length > 1);
}
async function paintLines(src, lines) {
  const sharp = (await import('sharp')).default;
  const buf = Buffer.from(IMG.exec(src)[2], 'base64');
  const { width: W, height: H } = await sharp(buf).metadata();
  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg"><g fill="none" stroke="#ff00ff" stroke-width="${Math.max(6, Math.round(W / 130))}" stroke-linecap="round" stroke-linejoin="round">${lines.map((l) => `<polyline points="${l.map(([x, y]) => `${(x * W).toFixed(1)},${(y * H).toFixed(1)}`).join(' ')}"/>`).join('')}</g></svg>`;
  return `data:image/jpeg;base64,${(await sharp(buf).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).jpeg({ quality: 90 }).toBuffer()).toString('base64')}`;
}
// The photo the measurer wants: Jude's lines numbered and colored, plus a 0-1000 magenta grid (api/lights-measure.js measureDrawn).
const RUN_COLORS = ['#00e5ff', '#ffe600', '#39ff14', '#ff7a00', '#ffffff', '#ff3d7f'];
async function markForMeasure(src, lines) {
  const sharp = (await import('sharp')).default;
  const buf = Buffer.from(IMG.exec(src)[2], 'base64');
  const { width: W, height: H } = await sharp(buf).metadata();
  const fs = Math.max(12, Math.round(W / 55)); const sw = Math.max(4, Math.round(W / 180));
  let g = '';
  for (let i = 0; i <= 10; i++) {
    const x = ((i * W) / 10).toFixed(1); const y = ((i * H) / 10).toFixed(1);
    g += `<line x1="${x}" y1="0" x2="${x}" y2="${H}"/><line x1="0" y1="${y}" x2="${W}" y2="${y}"/>`;
    g += `<text x="${Math.min(W - fs * 2.4, Number(x) + 3)}" y="${fs}" stroke="none" fill="#ff00ff" font-size="${fs}" font-family="sans-serif">${i * 100}</text>`;
    if (i) g += `<text x="3" y="${Math.min(H - 3, Number(y) - 3)}" stroke="none" fill="#ff00ff" font-size="${fs}" font-family="sans-serif">${i * 100}</text>`;
  }
  const runs = lines.map((l, i) => {
    const mid = l[Math.floor((l.length - 1) / 2)]; const nxt = l[Math.floor((l.length - 1) / 2) + 1] || mid;
    const mx = ((mid[0] + nxt[0]) / 2) * W; const my = ((mid[1] + nxt[1]) / 2) * H;
    return `<polyline points="${l.map(([x, y]) => `${(x * W).toFixed(1)},${(y * H).toFixed(1)}`).join(' ')}" fill="none" stroke="${RUN_COLORS[i % RUN_COLORS.length]}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`
      + `<circle cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="${fs * 0.8}" fill="#000"/><text x="${mx.toFixed(1)}" y="${(my + fs * 0.36).toFixed(1)}" text-anchor="middle" fill="#fff" font-size="${fs}" font-family="sans-serif" font-weight="bold">${i + 1}</text>`;
  }).join('');
  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg"><g stroke="#ff00ff" stroke-width="${Math.max(1, Math.round(W / 900))}" stroke-opacity="0.75">${g}</g>${runs}</svg>`;
  return `data:image/jpeg;base64,${(await sharp(buf).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).jpeg({ quality: 88 }).toBuffer()).toString('base64')}`;
}
// Feet for each line Jude drew, sized by Claude against doors, garage doors and story heights.
async function measureLines(src, lines) {
  const { default: measure } = await import('../api/lights-measure.js');
  const drawn = lines.map((l) => ({ points: l.map(([x, y]) => ({ x: x * 1000, y: y * 1000 })) }));
  const out = await callHandler(measure, { mode: 'estimate', photo: await markForMeasure(src, lines), drawn });
  const feet = { easy: 0, medium: 0, hard: 0 };
  const measured = (out.lines || []).map((l) => ({ n: l.n, label: String(l.label || '').slice(0, 80), feet: Math.max(0, Math.round(Number(l.feet) || 0)), level: feet[l.level] != null ? l.level : 'easy' }));
  for (const l of measured) feet[l.level] += l.feet;
  if (!(feet.easy + feet.medium + feet.hard)) throw new Error("Couldn't measure those lines. Try drawing them again.");
  return { feet, measured, confidence: out.confidence || '' };
}

// Call one of the Hub's own API handlers the way the browser would.
const callHandler = (handler, body) => new Promise((ok, bad) => {
  let code = 200;
  const res = { status(c) { code = c; return res; }, json(d) { if (code >= 400 || d?.error) bad(new Error(d?.error || `Hub error ${code}`)); else ok(d); return res; }, setHeader() {} };
  Promise.resolve(handler({ method: 'POST', body, query: {}, headers: {} }, res)).catch(bad);
});
async function openaiEdit(src, prompt) {
  const m = IMG.exec(src);
  const form = new FormData();
  form.append('model', process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2');
  form.append('prompt', prompt);
  form.append('image', new Blob([Buffer.from(m[2], 'base64')], { type: m[1] }), `house.${m[1].split('/')[1]}`);
  form.append('size', 'auto'); form.append('quality', process.env.OPENAI_IMAGE_QUALITY || 'medium'); form.append('n', '1');
  const r = await fetch('https://api.openai.com/v1/images/edits', { method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: form });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j?.data?.[0]?.b64_json) throw new Error(j?.error?.message || `Image error ${r.status}`);
  return `data:image/png;base64,${j.data[0].b64_json}`;
}
function extrasPrompt(w) {
  const bulbs = w.color === 'multicolor' ? 'multicolor (red, green, blue, orange, yellow repeating)' : w.color;
  const parts = [];
  if (w.bushes) parts.push(`${bulbs} mini lights wrapped neatly over every bush in the front beds (an even net-like glow)`);
  if (w.trees) parts.push(`${bulbs} mini lights wrapped up the trunks and branches of the small and medium front-yard trees (not the huge ones)`);
  if (w.wreath) parts.push('a big lit green Christmas wreath with a red bow on or above the front door');
  return `This is a night photo of a house that already has Christmas lights on its roofline. Keep every light already in the photo exactly as it is. Add ONLY these:\n- ${parts.join('\n- ')}\n\nNo other new lights anywhere.\n\nTHE #1 RULE: this is the SAME photo with only those lights added. Keep the house, roof, existing lights, windows, door, driveway, yard, cars, sky, camera angle and framing exactly the same. Make exactly ONE image.`;
}

// Jude drew the lines himself: lights go exactly on his lines (the Quoter's picture maker), extras in a second pass,
// price from the feet he typed (or Claude's measure when he left feet blank).
async function linedJob(db, phone, o, src, lines) {
  const O = await import('./lightsOptions.js');
  try {
    await put(db, `lo-img:${phone}:photo`, { src });
    if (!o.feet) Object.assign(o, await measureLines(src, lines)); // { feet, measured, confidence }
    o.step = 'Making their mockup…'; await put(db, `lo:${phone}`, o);
    const { default: mockup } = await import('../api/lights-mockup.js');
    let mock = (await callHandler(mockup, { image: await paintLines(src, lines), design: DESIGN[o.want.color] || 'warm' })).image;
    if (o.want.bushes || o.want.trees || o.want.wreath) {
      o.step = 'Adding the bushes, trees and wreath…'; await put(db, `lo:${phone}`, o);
      mock = await openaiEdit(mock, extrasPrompt(o.want) + (o.note ? `\n\nAlso (Jude's note, follow it exactly): ${o.note}` : ''));
    }
    await put(db, `lo-img:${phone}:mock`, { src: await shrink(mock, 1280, 80) });
    Object.assign(o, { status: 'ready', step: '', imgStamp: Date.now(), est: O.priceEstimate(o) });
  } catch (e) { Object.assign(o, { status: 'error', step: '', error: String(e.message || e).slice(0, 300) }); }
  await put(db, `lo:${phone}`, o);
  return o;
}

// A photo from a link (https only, pictures only, 8 MB at most).
async function fetchPhoto(url) {
  let u; try { u = new URL(url); } catch { throw new Error('photo_url is not a link.'); }
  if (u.protocol !== 'https:' || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[)/i.test(u.hostname)) throw new Error('photo_url must be a public https link.');
  const r = await fetch(u, { signal: AbortSignal.timeout(15000), redirect: 'follow' }).catch(() => null);
  const type = String(r?.headers.get('content-type') || '').split(';')[0].trim();
  if (!r?.ok || !/^image\/(png|jpeg|webp)$/.test(type)) throw new Error("Couldn't get a picture from that link.");
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 8e6) throw new Error('That picture is too big.');
  return `data:${type};base64,${buf.toString('base64')}`;
}

async function makeMockup(args) {
  const phone = e164(args?.phone); if (!phone) throw new Error('phone is required');
  const db = getSupabaseAdmin();
  const O = await import('./lightsOptions.js');
  const prev = (await O.getOptions(phone)) || {};
  // Price only: Jude changed feet, difficulty or his prices on the Desk. Update the page's range, keep the picture.
  if (args?.price_only) {
    if (prev.status !== 'ready') return { priced: false, phone, status: prev.status || 'none' };
    const pl = Math.round(Number(args?.price_low) || 0); const ph = Math.round(Number(args?.price_high) || 0);
    if (!(pl > 0 && ph >= pl && ph < 100000)) throw new Error('price_low and price_high are required.');
    const o = { ...prev, override: { low: pl, high: ph } };
    if (Array.isArray(args?.line_feet) && args.line_feet.length) {
      const lf = args.line_feet.slice(0, 40).map((x, i) => ({ n: i + 1, label: String(x?.label || '').slice(0, 80), feet: Math.max(0, Math.min(2000, Math.round(Number(x?.feet) || 0))), level: ['easy', 'medium', 'hard'].includes(x?.level) ? x.level : 'easy' }));
      const f = lf.reduce((t, x) => ({ ...t, [x.level]: t[x.level] + x.feet }), { easy: 0, medium: 0, hard: 0 });
      if (f.easy + f.medium + f.hard) { o.feet = f; o.measured = lf; }
    }
    o.est = O.priceEstimate(o);
    await put(db, `lo:${phone}`, o);
    return { priced: true, phone, low: o.est?.low ?? pl, high: o.est?.high ?? ph, items: o.est?.items || [] };
  }
  if (!args?.estimate_only && prev.status === 'working' && Date.now() - new Date(prev.at || 0).getTime() < 240000) return { ok: true, phone, status: 'working', step: prev.step || '', already: true };
  // The photo: one Jude sent with this call, else the saved one, else find the house on Google.
  let src = '';
  if (!args?.photo && args?.photo_url) args = { ...args, photo: await fetchPhoto(String(args.photo_url)) };
  if (args?.photo) {
    const m = IMG.exec(String(args.photo));
    if (!m) throw new Error('photo must be a PNG, JPEG or WebP data URL.');
    const sharp = (await import('sharp')).default;
    src = `data:image/jpeg;base64,${(await sharp(Buffer.from(m[2], 'base64')).rotate().resize({ width: 1600, withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()).toString('base64')}`;
    // A photo Jude put in himself is kept on the lead right away, so it is still there when he comes back.
    await put(db, `lo-img:${phone}:photo`, { src });
    await put(db, `desk-geo:${phone}`, { ...((await get(db, `desk-geo:${phone}`)) || {}), found: true, mine: true, at: new Date().toISOString() });
    if (args?.save_photo_only) return { saved: true, phone };
  } else {
    const got = await ensurePhoto(db, phone);
    if (!got.src) throw new Error(`No house photo for this lead (${got.geo?.why || got.error || 'not found'}). Add a photo first.`);
    src = got.src;
  }
  // Estimate only: measure the lines Jude drew and hand back the feet per line (nothing is saved, no picture is made).
  if (args?.estimate_only) {
    const ls = cleanLines(args?.lines);
    if (!ls.length) throw new Error('Draw at least one line along the roofline first.');
    return { estimate: true, phone, ...(await measureLines(src, ls)), rates: O.RATES, addon: O.ADDON };
  }
  const num = (v) => (v === true ? 1 : Math.max(0, Math.min(40, Math.round(Number(v) || 0))));
  const bushes = num(args?.bushes); const trees = num(args?.trees);
  const where = String(args?.where || '').slice(0, 200);
  const color = COLORS.includes(String(args?.color || '').toLowerCase()) ? String(args.color).toLowerCase() : 'warm white';
  const want = { roof: args?.roof !== false, bushes: bushes > 0, trees: trees > 0, wreath: !!args?.wreath, color,
    areas: where || [args?.roof !== false && 'roofline', bushes > 0 && 'bushes', trees > 0 && 'trees', args?.wreath && 'wreath'].filter(Boolean).join(', '), colorText: color };
  if (!want.roof && !want.bushes && !want.trees && !want.wreath) throw new Error('Pick at least one thing to light.');
  const installBy = String(args?.install_by || '').slice(0, 60);
  const note = [where && `Where they want lights: ${where}.`, String(args?.note || '').slice(0, 240)].filter(Boolean).join(' ');
  const L = (await fbLightsLeads(db, 60)).find((x) => x.phone === phone);
  const lead = { first: String(args?.name || L?.first || '').split(/\s+/)[0].slice(0, 40), houseAddr: String(args?.address || L?.street || '').slice(0, 120) };
  const lines = cleanLines(args?.lines);
  let job;
  if (lines.length) {
    const feet = Math.max(0, Math.min(2000, Math.round(Number(args?.feet) || 0)));
    const level = ['easy', 'medium', 'hard'].includes(args?.level) ? args.level : 'easy';
    // Feet per line as Jude approved them on the Desk (after "Estimate the lines"), so nothing is measured again.
    const lf = Array.isArray(args?.line_feet) && args.line_feet.length ? args.line_feet.slice(0, 40).map((x, i) => ({ n: i + 1, label: String(x?.label || '').slice(0, 80), feet: Math.max(0, Math.min(2000, Math.round(Number(x?.feet) || 0))), level: ['easy', 'medium', 'hard'].includes(x?.level) ? x.level : 'easy' })) : null;
    // Jude's own quote from the Desk (his per-foot prices), shown on the page instead of the built-in rates.
    const pl = Math.round(Number(args?.price_low) || 0); const ph = Math.round(Number(args?.price_high) || 0);
    const ov = pl > 0 && ph >= pl && ph < 100000 ? { low: pl, high: ph } : null;
    const lfFeet = lf ? lf.reduce((t, x) => ({ ...t, [x.level]: t[x.level] + x.feet }), { easy: 0, medium: 0, hard: 0 }) : null;
    const o = { ...prev, want, lead, installBy, note, drawn: lines, token: prev.token || crypto.randomBytes(18).toString('base64url'), status: 'working', step: feet ? 'Making their mockup…' : 'Measuring your lines…', error: '', measured: null, confidence: '',
      pick: null, design: null, designSentAt: null, priceSentAt: null, override: ov, feet: lfFeet && (lfFeet.easy + lfFeet.medium + lfFeet.hard) ? lfFeet : feet ? { easy: 0, medium: 0, hard: 0, [level]: feet } : null, bushes, trees, at: new Date().toISOString() };
    if (o.feet && lf) { o.measured = lf; o.step = 'Making their mockup…'; }
    await put(db, `lo:${phone}`, o);
    job = linedJob(db, phone, o, src, lines);
  } else {
    await put(db, `lo:${phone}`, { ...prev, installBy, lead });
    job = O.makeOptions(phone, args?.photo ? src : '', want, note);
  }
  try { const { waitUntil } = await import('@vercel/functions'); waitUntil(job.catch(() => null)); } catch { /* local */ }
  await new Promise((r) => setTimeout(r, 600)); // let the "working" row land before the first status check
  return { ok: true, phone, status: 'working', want, installBy, drawnLines: lines.length };
}

async function getMockup(args) {
  const phone = e164(args?.phone); if (!phone) throw new Error('phone is required');
  const db = getSupabaseAdmin();
  const O = await import('./lightsOptions.js');
  const o = await O.getOptions(phone);
  if (!o) return { phone, status: 'none' };
  const ready = o.status === 'ready';
  const out = { phone, status: o.status, step: o.step || '', error: o.error || '', want: o.want || null, installBy: o.installBy || '',
    feet: o.feet || null, measured: o.measured || null, confidence: o.confidence || '', bushes: o.bushes ?? null, trees: o.trees ?? null, low: o.est?.low ?? null, high: o.est?.high ?? null, items: o.est?.items || [],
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

// Everything the bot runs on, laid out for the Desk: who gets texted, when, the follow-ups, the questions, plus Jude's own rules.
async function botSettings(db) {
  const c = (await get(db, 'lights-bot-config')) || {};
  const rules = (await get(db, 'lights-bot-rules'))?.rules || '';
  const { data: leads } = await db.from('app_state').select('value').like('key', 'fb-lead:%').order('updated_at', { ascending: false }).limit(300);
  const forms = [...new Set((leads || []).map((l) => l.value?.form).filter(Boolean))];
  const on = c.on || {}; const B = await import('./lightsBot.js');
  const testOnly = c.testOnly !== false; const approve = c.approve !== false;
  const minValue = c.minValue ?? 100000; const maxMiles = c.maxMiles ?? 15;
  return { settings: true, rules, nextOpen: c.nextOpen || '', forms, testOnly, approve,
    sections: [
      { title: 'Who gets a text', lines: [
        testOnly ? 'TEST MODE is on: the bot only texts your own test phone. Real leads are not texted.' : 'LIVE: the bot texts real leads from the forms switched on below.',
        ...forms.map((f) => `${on[f] ? 'ON' : 'OFF'} · ${f}${B.offerFor(f) ? ` · offer: ${B.offerFor(f)}` : ''}`),
        'Sends from (803) 902-7447.',
      ] },
      { title: 'When it texts', lines: [
        'First text goes out about a minute after they fill out the form.',
        'Only between 8 AM and 7 PM. A lead that comes in at night gets texted at 8 AM.',
        approve ? 'APPROVE MODE is on: every text waits for your OK before it sends.' : 'Approve mode is off: texts send on their own.',
      ] },
      { title: 'Who it skips', lines: [
        `Home worth under $${Number(minValue).toLocaleString('en-US')}.`,
        `More than ${maxMiles} miles away: it confirms the address, then tells them kindly that they are outside the area this season.`,
        "House not found on Google: no text, you reach out yourself.",
      ] },
      { title: 'What it asks, in order', lines: [
        '1. Greeting, their offer, and "Is [address] the right address for the lights?"',
        '2. What they want lit (roofline, bushes, trees...)',
        '3. Color',
        '4. When they want them up' + (c.nextOpen ? ` (it tells them the next opening is around ${c.nextOpen})` : ' (no next opening is set, so it gives no dates)'),
        '5. "Give me a few minutes to put together a mockup of your house" and it hands them to you. It never gives a price.',
      ] },
      { title: 'Follow-ups when they go quiet', lines: [
        'After 1 quiet hour: their open question again, short.',
        'After 2 more: "Did you still want a ballpark for the lights?"',
        'After 4 more: "Hey [name], still want the Christmas lights up?"',
        'After 8 more: "No worries if now\'s not a good time. Want me to close this out?"',
        'Then it stops. Only office hours (8 AM to 7 PM) count.',
      ] },
      { title: 'Hands them to you when', lines: [
        'They want an exact price, a call, or a set install date.',
        'The install date you have open does not work for them.',
        'They are upset, or ask something it has no answer for.',
        'They ask if it is a bot: it says it is your assistant and you will jump in.',
        'They say stop or not interested: it stops and sends nothing.',
      ] },
    ] };
}

// Practice chat on the Desk: runs the same bot brain on a made-up thread. Nothing is texted and no lead is touched.
async function simTurn(args) {
  const db = getSupabaseAdmin();
  const B = await import('./lightsBot.js');
  const c = (await get(db, 'lights-bot-config')) || {};
  const L = args?.lead || {};
  const lead = { first: String(L.first || 'Sarah').slice(0, 40), last: String(L.last || '').slice(0, 40), street: String(L.street || '832 Wren Dr').slice(0, 120), city: String(L.city || 'Rock Hill').slice(0, 60),
    houseAddr: String(L.street || '832 Wren Dr').split(',')[0].slice(0, 120), housePhoto: true, miles: Number.isFinite(Number(L.miles)) ? Number(L.miles) : 5, form: String(L.form || '').slice(0, 160),
    extra: Array.isArray(L.extra) ? L.extra.slice(0, 8).map((x) => String(x).slice(0, 200)) : [] };
  const history = (Array.isArray(args?.history) ? args.history : []).slice(-30).map((m) => ({ from: m?.from === 'bot' ? 'bot' : 'lead', text: String(m?.text || '').slice(0, 1200) })).filter((m) => m.text);
  const mode = ['start', 'reply', 'nudge'].includes(args?.mode) ? args.mode : history.length ? 'reply' : 'start';
  if (mode === 'nudge' && history.filter((m, i) => i >= history.length - 5).every((m) => m.from === 'bot') && history.length >= 5) return { sim: true, reply: '', status: 'stop', note: 'No reply after 4 follow-ups. Stopped.' };
  const out = await B.botTurn({ lead, history, mode, rules: (await get(db, 'lights-bot-rules'))?.rules || '', nextOpen: c.nextOpen || '', maxMiles: c.maxMiles ?? 15 });
  return { sim: true, reply: out.reply || '', status: out.status || '', note: out.note || '', facts: out.facts || null };
}

async function saveBotSettings(args) {
  const db = getSupabaseAdmin();
  const { data: org } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
  const extra = org?.org_id ? { org_id: org.org_id } : {};
  if (typeof args?.set_rules === 'string') await db.from('app_state').upsert({ key: 'lights-bot-rules', value: { rules: args.set_rules.slice(0, 4000), at: new Date().toISOString() }, ...extra }, { onConflict: 'key' });
  if (typeof args?.set_next_open === 'string') { const prev = (await get(db, 'lights-bot-config')) || {}; await db.from('app_state').upsert({ key: 'lights-bot-config', value: { ...prev, nextOpen: args.set_next_open.slice(0, 60), at: new Date().toISOString() }, ...extra }, { onConflict: 'key' }); }
  return botSettings(db);
}

async function startDemo(args) {
  if (args?.sim) return simTurn(args);
  if (typeof args?.set_rules === 'string' || typeof args?.set_next_open === 'string') return saveBotSettings(args);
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
  if (args?.settings) return botSettings(db);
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

// Instagram videos from the videos table. Syncs from Instagram first when the last sync is over 6 hours old.
async function listVideos({ account, days = 90 } = {}) {
  const db = getSupabaseAdmin();
  const last = (await db.from('videos').select('synced_at').order('synced_at', { ascending: false }).limit(1).maybeSingle()).data?.synced_at;
  if (!last || Date.now() - new Date(last).getTime() > 6 * 3600e3) {
    const S = await import('./social.js');
    await S.refreshVideos().catch((e) => console.error('[mcp] video sync', e.message));
  }
  const since = new Date(Date.now() - Math.min(Math.max(Number(days) || 90, 1), 3650) * 86400000).toISOString();
  let q = db.from('videos').select('account, posted_at, caption, url, views, likes, comments, shares, saves, hook_type')
    .gte('posted_at', since).order('posted_at', { ascending: false }).limit(500);
  if (account) q = q.eq('account', account);
  const { data, error } = await q;
  if (error) throw new Error(/does not exist|schema cache/i.test(error.message) ? 'The videos table is not set up yet: run supabase/migrations/018_videos.sql in Supabase.' : error.message);
  const videos = (data || []).map((v) => ({ account: v.account, post_date: v.posted_at, caption: v.caption, link: v.url,
    views: v.views, likes: v.likes, comments: v.comments, shares: v.shares, saves: v.saves, hook_type: v.hook_type }));
  return { count: videos.length, videos };
}

// What people typed on a Jobber request form (what they need, how they heard). Read only.
// Takes the number from a request's Jobber link, or the API id. Photos are not included.
export async function requestAnswers({ request_ids: ids } = {}, query) {
  const list = (Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean);
  if (!list.length || list.length > 10) throw new Error('Give 1 to 10 request_ids.');
  const encoded = list.map((x) => {
    const num = x.match(/^(?:https:\/\/secure\.getjobber\.com\/(?:work_)?requests\/)?(\d{1,15})$/)?.[1];
    if (num) return Buffer.from(`gid://Jobber/Request/${num}`).toString('base64');
    if (/^[A-Za-z0-9+/]{20,120}={0,2}$/.test(x)) return x;
    throw new Error(`Not a Jobber request id or link: ${x.slice(0, 60)}`);
  });
  const run = query || (await import('./jobberClient.js')).jobberQuery;
  const params = encoded.map((_, i) => `$id${i}: EncodedId!`).join(', ');
  const body = encoded.map((_, i) => `r${i}: request(id: $id${i}) { createdAt title jobberWebUri source client { name }
    requestDetails { form { sections(first: 6) { nodes { items(first: 15) { nodes { label ... on FormTextInput { answer } } } } } } } }`).join('\n');
  const data = await run(`query(${params}) { ${body} }`, Object.fromEntries(encoded.map((id, i) => [`id${i}`, id])));
  return { requests: list.map((asked, i) => {
    const r = data?.[`r${i}`];
    if (!r) return { asked, found: false };
    const answers = (r.requestDetails?.form?.sections?.nodes || []).flatMap((s) => s.items?.nodes || [])
      .map((it) => ({ question: it.label || '', answer: String(it.answer ?? '').trim() })).filter((a) => a.question && a.answer);
    return { asked, found: true, client: r.client?.name || '', created_at: r.createdAt, title: r.title || '', source: r.source || '', url: r.jobberWebUri, answers };
  }) };
}

const PHONE = { type: 'string', description: "The lead's phone number, as list_lights_leads returns it (+1XXXXXXXXXX)." };
export const TOOLS = [
  { name: 'list_lights_leads', run: listLeads, readOnly: true,
    description: "List the Facebook Christmas-lights leads in Hey Jude's Hub, newest first: name, phone, address, when they came in, which ad form, their form answers (budget, what they want lit), miles from home base, whether the bot has texted them, and their mockup / landing page status and links.",
    inputSchema: { type: 'object', additionalProperties: false, properties: { days: { type: 'integer', minimum: 1, maximum: 60, description: 'How many days back to look (default 14).' } } } },
  { name: 'get_house_photo', run: housePhoto, readOnly: true,
    description: "Get the Street View photo of a lead's house as a JPEG data URL (field src). The first call for a lead finds the house on Google and saves the photo, which can take 10 to 20 seconds; later calls are quick. Also returns miles from home base.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['phone'], properties: { phone: PHONE, width: { type: 'integer', minimum: 160, maximum: 960, description: 'Picture width in pixels (default 480).' }, refresh: { type: 'boolean', description: 'Look the house up again even if a photo is saved.' }, saved_only: { type: 'boolean', description: 'Only return a photo already saved on the lead (no Google lookup). mine in the answer = Jude put it in himself.' } } } },
  { name: 'make_lights_mockup', run: makeMockup, readOnly: false,
    description: "Make (or remake) a lead's Christmas-lights mockup and landing page. With lines (roofline lines drawn on the photo) the lights go exactly on those lines and, with feet given, no measuring is needed; without lines the roofline is found and measured automatically. Works out a rough price range. Runs in the background for about one to two minutes; check get_lights_mockup for the result. Does not text the lead.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['phone'], properties: { phone: PHONE,
      photo: { type: 'string', description: 'A house photo to use, as a PNG/JPEG/WebP data URL. Leave out to use the saved Street View photo.' },
      photo_url: { type: 'string', description: 'Or a public https link to a house photo (PNG/JPEG/WebP).' },
      save_photo_only: { type: 'boolean', description: 'True = just keep the given photo on this lead and stop. Nothing is measured or made.' },
      price_only: { type: 'boolean', description: 'True = only update the price range on a finished mockup page (price_low, price_high, optional line_feet). The picture is kept. Nothing is texted.' },
      estimate_only: { type: 'boolean', description: 'True = only measure the drawn lines and return the feet for each one (plus the per-foot rates). Nothing is saved and no picture is made.' },
      price_low: { type: 'number', description: 'Low end of the quote to show on the page (when Jude priced it himself).' },
      price_high: { type: 'number', description: 'High end of the quote to show on the page.' },
      line_feet: { type: 'array', description: 'Feet for each drawn line, in order, as approved after an estimate: [{ feet, level, label }]. When given, nothing is measured again.', items: { type: 'object', properties: { feet: { type: 'number' }, level: { type: 'string', enum: ['easy', 'medium', 'hard'] }, label: { type: 'string' } } } },
      lines: { type: 'array', description: 'Roofline lines drawn on the photo: a list of lines, each a list of [x, y] points, x and y from 0 to 1 across the picture.', items: { type: 'array', items: { type: 'array', items: { type: 'number' } } } },
      feet: { type: 'number', description: 'Roofline feet. Leave out to measure automatically.' },
      level: { type: 'string', enum: ['easy', 'medium', 'hard'], description: 'How hard the roofline is (sets the per-foot rate). Default easy.' },
      roof: { type: 'boolean', description: 'Light the front roofline (default true).' },
      bushes: { type: ['integer', 'boolean'], description: 'How many bushes to wrap (0 or false for none).' },
      trees: { type: ['integer', 'boolean'], description: 'How many trees to wrap (0 or false for none).' },
      wreath: { type: 'boolean' },
      color: { type: 'string', enum: COLORS, description: 'Bulb color (default warm white).' },
      where: { type: 'string', description: 'In plain words, where they want the lights, e.g. "front roofline and the two porch columns".' },
      install_by: { type: 'string', description: 'The date they want the lights up by, e.g. "Dec 12".' },
      name: { type: 'string', description: "The lead's first name, for the landing page (only needed if they are not a Facebook lead)." },
      address: { type: 'string', description: 'Their street address, for the landing page (only needed if they are not a Facebook lead).' },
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
  { name: 'list_videos', run: listVideos, readOnly: true,
    description: "List Hey Jude's Instagram videos, newest first, with each one's account (clients = @heyjudeslawncare, teach = Jude's teaching account), post date, caption, link, views, likes, comments, shares, saves and hook type (empty until one is set). Numbers come from the Hub's Instagram sync, refreshed when over 6 hours old.",
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      account: { type: 'string', enum: ['clients', 'teach'], description: 'Only this account. Leave out for both.' },
      days: { type: 'integer', minimum: 1, maximum: 3650, description: 'How many days back to look (default 90).' } } } },
  { name: 'get_request_answers', run: (a) => requestAnswers(a), readOnly: true,
    description: "Read what people typed on their Jobber request forms (for example \"What do you need done?\" and \"How did you hear about us?\"), which the Jobber connector does not return. Give the request numbers from their Jobber links or their API ids, up to 10 at a time. Only text answers come back: a question missing from the list was left blank or is a kind this tool cannot read, such as photos.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['request_ids'], properties: {
      request_ids: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string' }, description: 'Request numbers (e.g. "36798367"), request links, or API ids.' } } } },
];

const safeEqual = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export async function rpc(m, tools = TOOLS) {
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
  if (m.id === undefined || m.id === null) return null; // notification: nothing to answer
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') {
    const asked = m.params?.protocolVersion;
    return ok({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "Hey Jude's Hub", version: '1.0.0' },
      instructions: "Hey Jude's Hub: Christmas-lights Facebook leads, their house photos, their mockup + landing page, and the lights text bot. Instagram videos and their numbers (list_videos). Jobber request form answers (get_request_answers). Only start_bot_demo (Jude's own test phone) and approve_bot_draft send a text." });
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
