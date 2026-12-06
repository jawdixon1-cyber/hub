// AI Christmas-lights mockup. The browser sends the house photo with Jude's
// roofline lines painted on it in magenta; an image-editing model turns it into
// a night photo with C9 bulbs exactly on those lines and nowhere else.
// (Claude reads photos but doesn't generate images, so this uses OpenAI's
// image edit endpoint with the key the receipt scanner already uses.)

import { NIGHT_PROMPT, ROOF_DUSK_PROMPT, buildNightPrompt, buildShowImagePrompt, buildAddonPrompt, buildPrompt, buildShowPrompt, buildBushPrompt, buildBushGuidePrompt } from '../src/lib/lightsPrompt.js';
import fs from 'node:fs';
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
let STYLE = null; try { STYLE = fs.readFileSync(new URL('./assets/lights-style.jpg', import.meta.url)); } catch { STYLE = null; }

export const config = { api: { bodyParser: { sizeLimit: '12mb' } }, maxDuration: 180 };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const key = process.env.OPENAI_API_KEY;
  if (!key) return res.status(500).json({ error: 'OPENAI_API_KEY is not set on the Hub server.' });

  const { image, design, custom, mode, spacing, which, single, rows } = req.body || {};
  const m = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(image || '');
  if (!m) return res.status(400).json({ error: 'Send the photo as a data URL.' });

  const form = new FormData();
  const model = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2'; // 'chatgpt-image-latest' isn't an API model (404s)
  form.append('model', model);
  // mode 'show': plain photo, no guide lines — light every visible gutter/eave/gable edge (Lights Estimate page).
  // mode 'lit': image = night photo (or show photo), lines = same shot with Jude's green lines → lights only on the lines.
  const lm = mode === 'lit' || mode === 'addonlines' || mode === 'allon' ? /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(req.body?.lines || '') : null;
  if ((mode === 'lit' || mode === 'addonlines' || mode === 'allon') && !lm) return res.status(400).json({ error: 'Draw where the lights go first.' });
  const addonLines = () => `${buildAddonPrompt({ label: String(req.body?.label || '').slice(0, 80), sub: String(req.body?.sub || '').slice(0, 160) }, true)}

${(() => { const ft = Number(req.body?.ft) || 0; const c = Array.isArray(req.body?.counts) ? req.body.counts.map(Number).filter((n) => n > 0).slice(0, 40) : []; return ft > 0 ? `EXACT COUNT: this run is ${ft} feet with one bulb every 12 inches, so there are ${c.reduce((a, b) => a + b, 0) || ft} bulbs in total, spaced evenly and close together (about 12 inches apart, so they look much tighter than you'd guess). Do NOT use fewer bulbs with big gaps.\n\n` : ''; })()}${req.body?.roof ? `ORANGE lines are the house's main ROOFLINE lights (not this upsell): along each orange line put big warm-white C9 bulbs about 12 inches apart, clipped right on the roof edge or gutter, matching a professional roofline install. These are bigger and farther apart than the upsell's lights. Green lines get the upsell's lights only.\n\n` : ''}Put a light ONLY where a green${req.body?.roof ? ' or orange' : ''} line is. A light with no line under it is wrong (the only exception: roof edges already lit in the master photo), so never add a lone extra bulb anywhere.

THE #1 RULE: this is the SAME photo with only new lights added. Do not change anything else. Same driveway shape and width, same walkway path and edges, same curb, grass, mulch beds, bushes, trees, house, door, wreath, windows, decorations, camera angle, framing, colors and brightness. Do not straighten, widen, redraw, move, clean up or "improve" anything. Do not remove anything. If you overlay the result on the original, everything except the new lights and their glow must line up exactly.

I'm attaching two photos of the same shot: the first is the photo you edit; the second (lines) has bright green lines drawn exactly where these new lights go. Put the new lights ONLY along the green lines, from one end of each line to the other — nowhere else. Keep every light already in the photo exactly as it is. No green lines in the result. Make exactly ONE image.

Make the lights look like a REAL photo of real mini lights at night, not tiny flat dots: each bulb is a bright warm-white point with a soft glowing halo around it, and the lights cast a warm golden glow onto everything right next to them (the door, trim, wall, brick, siding and ground nearby get noticeably lit up). Bulbs closer to the camera look a bit bigger and brighter. The glow is natural and cozy, like a photo taken with a phone in front of a house with real Christmas lights on.${/walk|path|drive|stake/i.test(String(req.body?.label || '')) ? `

These are C9 pathway stakes: short black stakes pushed into the ground about every 12 inches, each holding ONE big warm-white C9 bulb (a large faceted, strawberry-shaped bulb about 1 inch wide) roughly 8 to 10 inches off the ground, connected by a thin green wire lying in the grass. Each bulb throws a small warm pool of light onto the ground and walkway edge right around it. Follow the green lines exactly, keep the spacing even, and make the bulbs nearest the camera look bigger.` : ''}`;
  const allOnPrompt = () => {
    const runs = (Array.isArray(req.body?.runs) ? req.body.runs : []).slice(0, 6).map((r) => ({ color: String(r.color || '').slice(0, 10), label: String(r.label || '').slice(0, 60), ft: Number(r.ft) || 0 }));
    const what = (r) => /walk|path|drive|stake/i.test(r.label)
      ? `C9 pathway stakes: short black stakes in the ground, each holding ONE big warm-white C9 bulb about 8–10 inches up, one bulb every 12 inches${r.ft ? ` (${r.ft} feet = ${r.ft} bulbs total, close together)` : ''}, each throwing a small warm pool of light on the ground`
      : `warm-white mini string lights (small bulbs about 4 inches apart) mounted right on the trim${r.ft ? ` (${r.ft} feet of lights)` : ''}`;
    return `Edit the FIRST photo (their house at night with the roofline already lit). The SECOND photo is the same shot with colored lines drawn where NEW lights go. Add these lights ONLY along their colored lines, from one end of each line to the other:
${runs.map((r) => `- ${r.color} lines = ${r.label}: ${what(r)}.`).join('\n')}

Every bulb sits exactly on its colored line. No light anywhere without a line under it, and never a lone extra bulb. No colored lines in the result. Keep every light already in the photo (the roofline) exactly as it is.

Make the new lights look like a REAL photo of real lights at night: bright warm points with a soft halo, casting a warm glow on the trim, brick, door, siding and ground right next to them.

THE #1 RULE: same photo, only new lights added. Do not change anything else: same driveway shape and width, same walkway path and edges, same curb, grass, beds, bushes, house, door, wreath, windows, camera angle, framing, colors and brightness. Do not move, straighten, redraw, smooth, or clean up anything. Keep it sharp and clean, with no added grain or noise and the same detail as the original. Make exactly ONE image.`;
  };
  form.append('prompt', mode === 'allon' ? allOnPrompt() : mode === 'addonlines' ? addonLines() + (req.body?.master ? `\n\nThe LAST photo is the MASTER: the same house from the street with every light finished. This close-up is a zoomed-in view of part of that same house, so it must match the master exactly. Any roof edge, gutter, trim or bush that is lit in the master gets the SAME lights here (same bulb type, size, spacing, warm color and brightness). Anything dark in the master stays dark here. Do not invent lights the master doesn't have.${req.body?.roof ? '' : ' If a lit roof edge from the master is visible in this close-up, light it with the same C9 roofline bulbs even though there is no line on it.'}` : '') + (STYLE || req.body?.example ? '\n\nThe THIRD photo is a real photo of lights we installed. Make the new lights look exactly like the lights in that photo: same bulb size, brightness, warm color and glow on the surfaces around them. Use it ONLY for how the lights look. Do not copy anything else from it (not its house, door or anything).' : '') : mode === 'lit' ? buildShowImagePrompt(design, custom, 1, [], [], { traced: true, night: !!req.body?.night }) : mode === 'nightshow' ? buildNightPrompt() : mode === 'addon' ? buildAddonPrompt({ label: String(req.body?.label || '').slice(0, 80), sub: String(req.body?.sub || '').slice(0, 160) }, true) : mode === 'roofdusk' ? ROOF_DUSK_PROMPT : mode === 'bushes-guided' ? buildBushGuidePrompt(design, rows) : mode === 'bushes' ? buildBushPrompt(design, spacing, which, !!single, rows) : mode === 'night' ? NIGHT_PROMPT : mode === 'show' ? buildShowPrompt(design, custom, 1) : buildPrompt(design, custom));
  if (lm) {
    form.append('image[]', new Blob([Buffer.from(m[2], 'base64')], { type: m[1] }), `${req.body?.night ? 'night-show-photo' : 'show-photo'}.${m[1].split('/')[1]}`);
    form.append('image[]', new Blob([Buffer.from(lm[2], 'base64')], { type: lm[1] }), `lines-show-photo.${lm[1].split('/')[1]}`);
    // Style example: a real job photo of Jude's (api/assets/lights-style.jpg) — how real lights look.
    const ex = mode === 'addonlines' ? /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(req.body?.example || '') : null;
    if (ex) form.append('image[]', new Blob([Buffer.from(ex[2], 'base64')], { type: ex[1] }), `style-example.${ex[1].split('/')[1]}`);
    else if (mode === 'addonlines' && STYLE) form.append('image[]', new Blob([STYLE], { type: 'image/jpeg' }), 'style-example.jpg');
    const ms = mode === 'addonlines' ? /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(req.body?.master || '') : null;
    if (ms) form.append('image[]', new Blob([Buffer.from(ms[2], 'base64')], { type: ms[1] }), `master-house.${ms[1].split('/')[1]}`);
  } else form.append('image', new Blob([Buffer.from(m[2], 'base64')], { type: m[1] }), `house.${m[1].split('/')[1]}`);
  form.append('size', 'auto');
  form.append('quality', req.body?.quality === 'high' ? 'high' : (process.env.OPENAI_IMAGE_QUALITY || 'medium'));
  if (/^gpt-image-1/.test(model)) form.append('input_fidelity', 'high'); // gpt-image-2 keeps the photo on its own
  form.append('n', '1');

  try {
    const r = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = body?.error?.message || `OpenAI error ${r.status}`;
      return res.status(502).json({ error: msg });
    }
    const b64 = body?.data?.[0]?.b64_json;
    if (!b64) return res.status(502).json({ error: 'No image came back. Try again.' });
    await logSpend(body?.usage, mode, req.body?.quoteId).catch((e) => console.warn('[ai-spend]', e.message));
    return res.status(200).json({ image: `data:image/png;base64,${b64}` });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Mockup failed.' });
  }
}

// 💸 Spend tracker: every AI picture → app_state 'ai-image-log' (estimated $ from OpenAI's token counts).
// Rates per 1M tokens (gpt-image pricing; override with env if they change).
const RATE = { textIn: Number(process.env.AI_IMG_TEXT_IN) || 5, imageIn: Number(process.env.AI_IMG_IMAGE_IN) || 10, out: Number(process.env.AI_IMG_OUT) || 40 };
async function logSpend(usage, mode, quoteId) {
  const d = usage?.input_tokens_details || {};
  const textIn = Number(d.text_tokens) || 0; const imageIn = Number(d.image_tokens) || Math.max(0, (Number(usage?.input_tokens) || 0) - textIn);
  const out = Number(usage?.output_tokens) || 0;
  const cost = usage ? (textIn * RATE.textIn + imageIn * RATE.imageIn + out * RATE.out) / 1e6 : 0.07;
  const db = getSupabaseAdmin();
  const { data: row } = await db.from('app_state').select('value, org_id').eq('key', 'ai-image-log').maybeSingle();
  let org = row?.org_id;
  if (!org && quoteId) org = (await db.from('app_state').select('org_id').eq('key', `lq-ba:${quoteId}`).maybeSingle()).data?.org_id;
  if (!org) org = (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
  const list = Array.isArray(row?.value) ? row.value : [];
  list.push({ t: Date.now(), mode: String(mode || 'roof').slice(0, 20), q: String(quoteId || '').slice(0, 40), cost: Math.round(cost * 10000) / 10000 });
  const payload = { key: 'ai-image-log', value: list.slice(-3000) };
  if (org) payload.org_id = org;
  const { error } = await db.from('app_state').upsert(payload);
  if (error) throw error;
}
