/* global process */
// Rough estimate for a qualified lights lead — ONE mockup of what they said they want + measured footage + a price range.
//   Qualified → this runs by itself: Claude measures the roofline feet + counts bushes/trees, gpt-image lights up
//   exactly what they asked for (roofline / bushes / trees / wreath, their color) → Jude gets a notification → taps Send.
//   Client page: /estimate/<token> (full lights landing page, their estimate at the bottom) → "Looks good" / "Something different".
// Storage: lo:<phone> = { token, status, want, feet, bushes, trees, est:{low,high,items}, pick } · lo-img:<phone>:<photo|mock> = { src }
import crypto from 'node:crypto';
import { getSupabaseAdmin } from './supabaseAdmin.js';

const ORG = async (db) => (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
const put = async (db, key, value) => { const org = await ORG(db); await db.from('app_state').upsert({ key, value, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' }); };
const get = async (db, key) => (await db.from('app_state').select('value').eq('key', key).maybeSingle()).data?.value || null;

export const RATES = { easy: 7, medium: 9, hard: 10, minimum: 600 };
export const ADDON = { bush: 80, tree: 200, wreath: 150 }; // per bush / per tree / wreath (Jude edits before sending)
const round = (n) => Math.round(n / 10) * 10;
const range = (est) => ({ low: round(est * 0.9), high: round(est * 1.1) });

// What they want, from the bot's notes ("roofline and the front bushes, warm white").
export function wantFrom(areas = '', color = '') {
  const a = String(areas).toLowerCase();
  const noRoof = /no roof|not the roof|without the roof|skip the roof/.test(a);
  return {
    roof: !noRoof, bushes: /bush|shrub|hedge/.test(a), trees: /tree/.test(a), wreath: /wreath/.test(a),
    color: /multi|colou?r(ed|ful)|rgb/.test(String(color).toLowerCase()) ? 'multicolor' : /cool|bright white|pure white/.test(String(color).toLowerCase()) ? 'cool white' : 'warm white',
    areas: String(areas), colorText: String(color),
  };
}
export function priceEstimate(o) {
  const w = o.want || { roof: true };
  const items = [];
  let total = 0;
  if (w.roof) {
    const ft = (o.feet?.easy || 0) + (o.feet?.medium || 0) + (o.feet?.hard || 0);
    const roof = (o.feet?.easy || 0) * RATES.easy + (o.feet?.medium || 0) * RATES.medium + (o.feet?.hard || 0) * RATES.hard;
    total += roof; items.push(`Roofline: about ${ft} ft of C9 ${w.color} bulbs`);
  }
  if (w.bushes && o.bushes) { total += o.bushes * (o.bushPrice ?? ADDON.bush); items.push(`${o.bushes} bush${o.bushes === 1 ? '' : 'es'} wrapped in ${w.color} mini lights`); }
  if (w.trees && o.trees) { total += o.trees * (o.treePrice ?? ADDON.tree); items.push(`${o.trees} tree${o.trees === 1 ? '' : 's'} wrapped`); }
  if (w.wreath) { total += o.wreathPrice ?? ADDON.wreath; items.push('Lit wreath'); }
  total = Math.max(RATES.minimum, total);
  const r = o.override || range(total);
  return { low: r.low, high: r.high, items };
}

// Measure: Claude reads the roofline feet (same reader as the Lights Estimate page) + counts front bushes / trees.
async function measure(photo) {
  const { default: handler } = await import('../api/lights-measure.js');
  const est = await new Promise((ok, bad) => handler({ method: 'POST', body: { mode: 'estimate', photo } }, { status() { return this; }, json: (d) => (d?.error ? bad(new Error(d.error)) : ok(d)), setHeader() {} }));
  const feet = { easy: 0, medium: 0, hard: 0 };
  for (const l of est.lines || []) if (feet[l.level] != null) feet[l.level] += Number(l.feet) || 0;
  const Anthropic = (await import('@anthropic-ai/sdk')).default;
  const m = /^data:(image\/[a-z]+);base64,(.+)$/s.exec(photo);
  const r = await new Anthropic().messages.create({
    model: 'claude-opus-5-5', max_tokens: 400,
    output_config: { format: { type: 'json_schema', schema: { type: 'object', additionalProperties: false, required: ['bushes', 'trees'], properties: { bushes: { type: 'integer' }, trees: { type: 'integer' } } } } },
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }, { type: 'text', text: 'Count the shrubs/bushes in the front beds of this house that would get Christmas lights, and the small/medium front-yard trees we could wrap (skip huge trees). JSON only.' }] }],
  });
  const c = JSON.parse(r.content.find((b) => b.type === 'text')?.text || '{}');
  return { feet, lines: est.lines || [], bushes: Math.min(20, c.bushes || 0), trees: Math.min(5, c.trees || 0), notes: est.notes || '' };
}

const KEEP = `THE #1 RULE: this is the SAME photo with only lights added. Keep the house, roof, windows, door, driveway, yard, bushes, trees, cars, camera angle and framing exactly the same. Make it a real-looking photo at dusk with a deep blue sky. No porch, garage or window lights turned on. Remove any map/Street View labels.`;
// One prompt for exactly what they asked for.
function mockPrompt(w) {
  const bulbs = w.color === 'multicolor' ? 'multicolor (red, green, blue, orange, yellow repeating)' : w.color;
  const parts = [];
  if (w.roof) parts.push(`${bulbs} C9 LED bulbs (big strawberry-shaped bulbs, 12 inches apart) along every visible gutter, eave and gable edge of the front roofline`);
  if (w.bushes) parts.push(`${bulbs} mini lights wrapped neatly over every bush in the front beds (an even net-like glow)`);
  if (w.trees) parts.push(`${bulbs} mini lights wrapped up the trunks and branches of the small and medium front-yard trees (not the huge ones)`);
  if (w.wreath) parts.push('a big lit green Christmas wreath with a red bow on or above the front door');
  return `Edit this house photo into a photorealistic dusk photo of a professional Christmas light install with ONLY these lights:\n- ${parts.join('\n- ')}\n\nEverything else stays dark: no lights on anything not listed above.\n\n${KEEP}`;
}
async function editImage(src, prompt) {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/s.exec(src);
  const form = new FormData();
  form.append('model', process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2');
  form.append('prompt', prompt);
  form.append('image', new Blob([Buffer.from(m[2], 'base64')], { type: m[1] }), `house.${m[1].split('/')[1]}`);
  form.append('size', 'auto'); form.append('quality', 'medium'); form.append('n', '1');
  const r = await fetch('https://api.openai.com/v1/images/edits', { method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: form });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j?.data?.[0]?.b64_json) throw new Error(j?.error?.message || `Image error ${r.status}`);
  // Shrink to JPEG so rows stay small.
  const sharp = (await import('sharp')).default;
  const jpg = await sharp(Buffer.from(j.data[0].b64_json, 'base64')).resize({ width: 1280, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  return `data:image/jpeg;base64,${jpg.toString('base64')}`;
}

// Make (or remake) the estimate. photo = data URL Jude uploaded, or the saved Google photo. want = wantFrom(...)
export async function makeOptions(phone, photo, want, note = '') {
  const db = getSupabaseAdmin();
  const prev = (await get(db, `lo:${phone}`)) || {};
  const o = { ...prev, want: want || prev.want || wantFrom(''), token: prev.token || crypto.randomBytes(18).toString('base64url'), status: 'working', step: 'Measuring their house…', error: '', pick: null, design: null, designSentAt: null, priceSentAt: null, override: null, note: note || prev.note || '', at: new Date().toISOString() };
  await put(db, `lo:${phone}`, o);
  try {
    let src = photo || (await get(db, `lo-img:${phone}:photo`))?.src;
    if (!src) throw new Error('No house photo yet. Upload one.');
    if (photo) { const sharp = (await import('sharp')).default; const m = /^data:image\/[a-z]+;base64,(.+)$/s.exec(photo); src = `data:image/jpeg;base64,${(await sharp(Buffer.from(m[1], 'base64')).rotate().resize({ width: 1600, withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()).toString('base64')}`; }
    await put(db, `lo-img:${phone}:photo`, { src });
    Object.assign(o, await measure(src));
    o.step = 'Making their mockup…'; await put(db, `lo:${phone}`, o);
    await put(db, `lo-img:${phone}:mock`, { src: await editImage(src, mockPrompt(o.want) + (o.note ? `\n\nAlso (Jude's note, follow it exactly): ${o.note}` : '')) });
    Object.assign(o, { status: 'ready', step: '', imgStamp: Date.now(), est: priceEstimate(o) });
  } catch (e) { Object.assign(o, { status: 'error', step: '', error: String(e.message || e).slice(0, 300) }); }
  await put(db, `lo:${phone}`, o);
  return o;
}

export async function saveGooglePhoto(phone, src) { if (src) await put(getSupabaseAdmin(), `lo-img:${phone}:photo`, { src }); }
export async function getOptions(phone) { return get(getSupabaseAdmin(), `lo:${phone}`); }
// Jude fixes the measurements (feet by level, bush / tree count) and/or types his own range.
export async function setPrices(phone, body) {
  const db = getSupabaseAdmin(); const o = await get(db, `lo:${phone}`); if (!o) return null;
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  if (body.feet) o.feet = { easy: n(body.feet.easy), medium: n(body.feet.medium), hard: n(body.feet.hard) };
  if (body.bushes != null) o.bushes = n(body.bushes);
  if (body.trees != null) o.trees = n(body.trees);
  o.override = body.low ? { low: n(body.low), high: n(body.high) } : null;
  o.est = priceEstimate(o); await put(db, `lo:${phone}`, o); return o;
}
export async function setDesign(phone, k, note) {
  const db = getSupabaseAdmin(); const o = await get(db, `lo:${phone}`); if (!o) return;
  o.design = { k, note: String(note || '').slice(0, 300), at: new Date().toISOString() }; await put(db, `lo:${phone}`, o);
}
export async function markSent(phone, what) {
  const db = getSupabaseAdmin(); const o = await get(db, `lo:${phone}`); if (!o) return;
  o[what === 'price' ? 'priceSentAt' : 'designSentAt'] = new Date().toISOString();
  if (what !== 'price') o.design = null; // resent → waiting on their answer again
  await put(db, `lo:${phone}`, o);
}
export const optionsUrl = (token) => `https://hub.heyjudeslawncare.com/estimate/${token}`; // full landing page with their 3 options at the bottom (api/app-state.js handleEstimatePage)
export const mockupUrl = (token) => `https://hub.heyjudeslawncare.com/mockup/${token}`; // just their picture (link preview shows it in iMessage)
export const imgUrl = (phone, k, stamp) => `/api/quo?action=lightsbot-live-img&phone=${encodeURIComponent(phone)}&k=${k}&v=${stamp || ''}`;

// ── Client page /options/<token> (no login) ──
async function findByToken(db, token) {
  const { data } = await db.from('app_state').select('key, value').like('key', 'lo:%').eq('value->>token', token).maybeSingle();
  return data ? { phone: data.key.slice(3), o: data.value } : null;
}

export async function handleOptionsPage(req, res) {
  const db = getSupabaseAdmin();
  const token = String(req.query.token || '');
  if (!/^[\w-]{20,}$/.test(token)) return res.status(404).send('Not found');
  const f = await findByToken(db, token);
  if (!f || f.o.status !== 'ready') return res.status(404).send('Not found');
  const { phone, o } = f;
  if (req.query.img) {
    const k = String(req.query.img); if (!['mock', 'good', 'better', 'best'].includes(k)) return res.status(404).end();
    const m = /^data:(image\/[a-z]+);base64,(.+)$/s.exec((await get(db, `lo-img:${phone}:${k}`))?.src || '');
    if (!m) return res.status(404).end();
    res.setHeader('Content-Type', m[1]); res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.status(200).send(Buffer.from(m[2], 'base64'));
  }
  if (req.method === 'POST') {
    const design = ['yes', 'change'].includes(req.body?.design) ? req.body.design : '';
    const pick = ['yes', 'none'].includes(req.body?.pick) ? req.body.pick : '';
    if (!design && !pick) return res.status(400).json({ error: 'tap' });
    if (design) o.design = { k: design, at: new Date().toISOString() }; else o.pick = { k: pick, at: new Date().toISOString() };
    await put(db, `lo:${phone}`, o);
    const { onPicked } = await import('./lightsLive.js');
    await onPicked(phone, design ? `design:${design}` : `pick:${pick}`, o).catch(() => null);
    return res.json({ ok: true });
  }
  if (req.query.view === 'mockup') { // just their house, lit up (like a photo). The link preview shows the picture too.
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'hub.heyjudeslawncare.com';
    const proto = /^localhost|^127\./.test(host) ? 'http' : 'https';
    const img = `${proto}://${host}/api/quo?action=lightsbot-options&token=${token}&img=mock&v=${o.imgStamp || ''}`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Your house, lit up 🎄</title><meta property="og:title" content="Your house, lit up 🎄"><meta property="og:image" content="${img}"><meta property="og:image:width" content="1280"><meta property="og:image:height" content="960"><meta name="twitter:card" content="summary_large_image">
<style>html,body{margin:0;height:100%;background:#000}body{display:flex;align-items:center;justify-content:center}img{max-width:100%;max-height:100%;display:block}</style></head>
<body><img src="${img}" alt="Your house lit up for Christmas"></body></html>`);
  }
  return res.redirect(302, `/estimate/${token}`);
}
