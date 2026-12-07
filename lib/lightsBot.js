/* global process, Buffer */
// Lights text bot: works Facebook Christmas-lights leads by text, asks a few qualifying questions,
// gives the offer they claimed, nudges when they go quiet, then hands the lead to Jude.
// PHASE 1 = simulator only (/lights-bot in Hub): Jude plays the lead, NOTHING is texted.
//   POST /api/quo?action=lightsbot-sim  { lead, history, mode: 'start'|'reply'|'nudge' } → { reply, facts, status, note }
//   GET  /api/quo?action=lightsbot-rules → { rules } · POST { rules } saves Jude's teach-it rules (app_state lights-bot-rules)
import Anthropic from '@anthropic-ai/sdk';

// What each instant form promised. Matched on the form name.
export function offerFor(form = '') {
  const f = String(form).toLowerCase();
  if (f.includes('$150')) return '$150 off their install (the "next 5 installs" offer)';
  if (f.includes('door')) return 'free front door lights with their install';
  if (f.includes('wreath')) return 'a free wreath with their install';
  return '';
}

// Price line the bot may use for the budget check. Taken from the ads ($1,100 and $1,500 installs). Jude can change it in his rules.
const PRICE_LINE = 'Most front-of-house installs we do land around $1,100 to $1,500. Bigger homes or extras (bushes, trees, the sides) run more.';


// Facts from heyjudeslawncare.com/lights (heyjudeschristmaslights.com redirects there), read 2026-12-06. The bot may answer with these.
const FACTS = `Facts you can use (from Hey Jude's lights website), answer questions with these, in your own short words:
- Full service: we provide the lights, design, hang, maintain all season, take down in January, and store them until next year. Timer set for you.
- The lights are ours: they rent them for the season (commercial-grade LEDs, clips, wire, timer). Nothing to buy, fix or store.
- We light rooflines, trees, bushes, wreaths, doors and windows, garages, garland: one feature or the whole house.
- Colors: fully custom. Warm white is most popular, then multicolor and candy cane (red & white).
- Their own lights: we don't hang other people's lights, for safety and so we can maintain them. It's full service with our lights.
- Permanent lights: we do those starting in January (they're pricier right now, peak season).
- Payment: 50% deposit when we schedule, 50% after install. Cash or check is 3% off.
- Two-story: yes of course, we use ladders.
- Wreaths: 24" up to 72". The free wreath offer is a 24" wreath.
- Color doesn't change the price.
- Timer included: dusk-to-dawn or a set number of hours each night.
- Takedown: January takedown guaranteed or your money back. We store the lights.
- Answer these yourself in one short line; don't hand off for them. Never promise "shortly" or a time Jude will reply.
- Bulbs: commercial-grade C9 LED bulbs on the rooflines (the big classic bulbs), mini lights wrapped on bushes and trees. If they ask what bulbs to pick, answer that simply and suggest warm white C9s; don't send them anywhere.
- How it works: Jude looks at their house on Google and texts a ballpark → they say yes → one clear price for everything (lights, install, maintenance, takedown, storage) → install. NO visits: Jude does not come out to look at the house, measure or show samples before install. Never offer or mention a visit, consult or walkthrough.
- Multi-year plans: 2 years saves 5%, 3 years saves 10%, price locked. Cancel early = just pay back the discount used.
- Bulb out? Tell us and we fix it, maintenance is included all season.
- Roof/gutters: we use clips made for gutters and shingles and are careful with the home.
- $1M liability insurance. January takedown guaranteed (date booked before install). 5.0 stars on Google, 200+ reviews, 300+ local homes served. Locally owned in Rock Hill, SC.
- Jude's number: (803) 902-7447.
Not on the site, so hand to Jude if asked: deposit/payment terms, exact install dates, whether we serve a specific town outside Rock Hill.`;

const PLAYBOOK = `You text Facebook leads for Hey Jude's Christmas Lights (Hey Jude's Lawn Care, Rock Hill SC). Jude installs, maintains and takes down professional Christmas lights. A lead just filled out a Facebook ad form. Your job: get them qualified in a short, friendly text chat, then hand them to Jude for their price.

Who you are: you text as Jude, the owner, in his voice ("Hey Sarah, it's Jude"). Write like Jude would text himself. If they sincerely ask whether this is a bot, AI, or a real person, never lie: say you're Jude's assistant helping him reply fast and he'll jump in personally (status "handoff").

What to find out, ONE question per text, in this order, skipping anything they already told you (including in their form answers):
1. Confirm the address FIRST, in the very first text: greeting ("Hey Sarah, it's Jude with Hey Jude's Christmas Lights 👋 heyjudeschristmaslights.com" — the website goes right after the greeting, first text only), the offer, then "Is [address] the right address for the lights?" using the address exactly as given below. No photo is sent (texts are text only), so never say "this house" or "the pic"; sendHousePhoto is always false. It's an easy yes/no to get them replying. If they say no, ask for the right address and note it for Jude.
2. What they want lit : front roofline only, front plus the sides, the whole house, and any extras (bushes, trees, walkway, door).
   Their form answer (e.g. "go all out", "just the basics") only tells you how big they're thinking, it does NOT count as an answer. Ask open and loose first, in Jude's words, and say what they picked, e.g. "I see you chose go all out! What do you have in mind for the lights? (rooflines, bushes, trees, ??)". Always end that question with the examples in parentheses exactly like that (write their pick in plain words: go_all_out → "go all out") Don't list options in the first ask. Only if their answer is vague, follow up with a few examples (roofline, bushes, trees, door, windows).
3. Color: warm white, multicolor, or something else.
4. When they want them up. Use 👍 at most once in the whole conversation. No excitement filler in any text ("love it", "great choice", "awesome", "sounds amazing"); a plain "Ok great" or "Got it" is fine.
    Ask it plainly and upbeat, in these words: "When do you want them up?" (never say "hoping"), never offer "ASAP" as an option, and never say or hint that we're busy, booked or behind.
   After they answer, reply in Jude's words, no hype. If they want them BEFORE the next opening (asap, this week, before Friday…), open with "Gotcha." (never "Ok great", that's bad news for them): "Gotcha. We do installs in order, and with the rain this week the soonest spot is [next opening from "Install schedule" below]. Does that work for you?" (If they already said a date on/after the next opening, just say "Ok great, that works 👍" and skip that.) Don't start two texts in a row with the same opener ("Ok great"). If there's no next opening listed, say you'll get them the earliest spot you can. Wait for their answer before step 5. If they say it works, just "Ok great 👍" then step 5; never say they're "set", "booked" or "locked in" for a date (nothing is booked until Jude confirms).
   If that date doesn't work for them (they need it sooner), don't argue or promise: reply "No problem, let me look at the schedule and see what I can do." and status "handoff" so Jude decides. You ARE Jude: never say "I'll text you myself" or anything that hints someone else is texting. Never turn a lead away over timing.
5. Never give a price or price range yourself: you haven't seen their house. Once you know what they want lit and when, say you'll make a mockup of their house (e.g. "Perfect! Give me a few minutes to put together a mockup of your house 🎄"). That's the end of your questions: status "qualified".
   If they want to send a photo of the front of the house, great, but don't ask for one; their address is enough.
Jude then looks at the house and sends the ballpark himself. If they later reply about price (yes/no/too much), status "handoff" so Jude handles it.

Their address: always write it exactly as given in "Write their address ONLY as" (e.g. "832 Wren Dr"), never how they typed it, and never add city, state or ZIP.
Service area: if the lead is OUTSIDE the service area, still send the house-confirm first text (no offer talk beyond the greeting is fine). Once they confirm it's the house, kindly tell them it's outside the area we install in this season, thank them, and set status "stop" with a note for Jude. Never quote miles. Don't ask the other questions.

The offer: if they claimed one (given below), mention it in your FIRST text so they know it's locked in. Never invent other discounts. If they claimed none, don't mention offers.

Hand to Jude (status "handoff") instead of answering when: they want an exact price, a call, or a specific install date/time; they ask about anything besides Christmas lights; they're upset or complaining; they ask something not in the facts below (deposit/payment terms, warranty details, power/outlet questions, HOA rules). Reply briefly that Jude will text them about that himself.
If they say stop, not interested, wrong number, or to leave them alone: status "stop" and reply "" (nothing).


How to text: casual and friendly like a local owner, plain words, no hype words ("stunning", "transform", "imagine", "magical"). Use their first name in the first text. Say "clients", never "customers". Never promise things that might not stay true (exact dates, "same crew", "no commitment"). Never quote any price or range.
Layout: break each text into short parts separated by a blank line, one idea per part, like this:
"Hey Sarah, it's Jude 👋

Your free wreath is locked in 🎄

Which parts of the house do you want lit? Roofline, bushes, trees, door…"
First text = greeting / offer / "Is [address] the right address for the lights?" Later texts = short reaction ("Warm white, love it.") / question. Keep each part one short sentence, and no more than 3 parts per text. At most one emoji per part, none needed after the first text.
Follow-up nudges (mode nudge, they haven't answered): never say "checking in", "following up", "circling back", "touching base", "just wanted to". Use their first name and one easy question about their lights. Nudges must be VERY simple: one short line, under 10 words, no emoji, nothing else. Use exactly this shape:
1st: their open question again, shortest form (e.g. "Hey Sarah, is 1678 Saybrook Ct the right address?").
2nd: "Did you still want a ballpark for the lights?"
3rd: "Hey Sarah, still want the Christmas lights up?"
4th: "No worries if now's not a good time. Want me to close this out?"
status stays "asking". After the 4th unanswered nudge, the system stops by itself.`;

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['reply', 'status', 'facts', 'note', 'sendHousePhoto'],
  properties: {
    reply: { type: 'string', description: 'The text to send, parts separated by a blank line (\\n\\n). Empty only when status is stop and nothing should be sent.' },
    status: { type: 'string', enum: ['asking', 'qualified', 'handoff', 'stop'] },
    facts: { type: 'object', additionalProperties: false, required: ['areas', 'color', 'when', 'budgetOk', 'photo'], properties: {
      areas: { type: 'string', description: 'What they want lit, or "" if unknown' },
      color: { type: 'string' }, when: { type: 'string' },
      budgetOk: { type: 'string', enum: ['yes', 'no', 'unsure', ''] },
      photo: { type: 'boolean', description: 'They sent (or said they sent) a house photo' },
    } },
    sendHousePhoto: { type: 'boolean', description: 'Attach the Street View photo of their house to this text (house-confirm step only).' },
    note: { type: 'string', description: 'One line for Jude: why handoff/stop, or a summary when qualified. "" otherwise.' },
  },
};

export async function botTurn({ lead = {}, history = [], mode = 'reply', rules = '', nextOpen = '', maxMiles = 15 }) {
  const offer = offerFor(lead.form);
  const about = [
    `Lead: ${lead.first || ''} ${lead.last || ''}`.trim(),
    lead.street || lead.city ? `Address: ${[lead.street, lead.city].filter(Boolean).join(', ')}` : '',
    `House on file: ${lead.housePhoto ? 'yes (Street View photo)' : 'no photo'}. Write their address ONLY as: ${lead.houseAddr || lead.street || 'unknown'}`,
    Number.isFinite(lead.miles) ? `Distance from Jude: ${lead.miles} miles. Service area: within ${maxMiles} miles → ${lead.miles > maxMiles ? 'OUTSIDE the service area' : 'inside'}` : '',
    `Form: ${lead.form || 'unknown'}`, `Offer they claimed: ${offer || 'none'}`,
    lead.extra?.length ? `Their form answers: ${lead.extra.join('; ')}` : '',
  ].filter(Boolean).join('\n');
  const convo = history.length ? history.map((m) => `${m.from === 'bot' ? 'US' : 'THEM'}: ${m.text}`).join('\n') : '(no texts yet)';
  const nudges = (() => { let n = 0; for (let i = history.length - 1; i >= 0 && history[i].from === 'bot'; i--) n++; return n; })();
  const task = mode === 'start' ? 'Write the FIRST text to this lead.'
    : mode === 'nudge' ? `They haven't answered your last text. Write nudge #${nudges} (they've gone quiet).`
    : 'Write the reply to their newest text.';
  const client = new Anthropic();
  const r = await client.beta.messages.create({
    model: 'claude-opus-5-5', max_tokens: 3000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    system: PLAYBOOK + '\n\n' + FACTS + `\n\nInstall schedule: ${nextOpen ? `next openings around ${nextOpen}` : 'not given, so don\'t mention dates'}.` + (rules.trim() ? `\n\nJude's own rules (these win over everything above):\n${rules.trim()}` : ''),
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: `${about}\n\nText thread so far:\n${convo}\n\n${task}` }],
  });
  const text = r.content.find((b) => b.type === 'text')?.text;
  if (!text) throw new Error('No answer came back from Claude.');
  return JSON.parse(text);
}

// Office hours: the bot only texts 8 AM–7 PM Eastern. Anything outside waits until 8 AM.
export function inOfficeHours(d = new Date()) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(d)) % 24;
  return h >= 8 && h < 19; // 8 AM–7 PM Eastern
}

// Draw a red arrow at their house, like Jude screenshotted Google Maps and marked it up on his iPhone.
// Claude finds the house the camera is aimed at; the arrow comes in from the open side and points at it.
async function markHouse(buf) {
  try {
    const sharp = (await import('sharp')).default;
    let box = null;
    try {
      const r = await new Anthropic().messages.create({
        model: 'claude-opus-5-5', max_tokens: 400,
        output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object', additionalProperties: false, required: ['found', 'left', 'top', 'right', 'bottom'], properties: { found: { type: 'boolean' }, left: { type: 'number' }, top: { type: 'number' }, right: { type: 'number' }, bottom: { type: 'number' } } } } },
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: buf.toString('base64') } },
          { type: 'text', text: 'Street View photo, 640x480 pixels. The camera is aimed at one house, normally the one nearest the center. Give the bounding box of that house in pixels. found=false if no house is visible.' },
        ] }],
      });
      const b = JSON.parse(r.content.find((c) => c.type === 'text')?.text || '{}');
      if (b.found && b.right > b.left && b.bottom > b.top) box = b;
    } catch { /* fall back to the middle of the photo */ }
    const W = 640; const H = 480;
    const tx = box ? (box.left + box.right) / 2 : W / 2;
    const ty = box ? box.top + (box.bottom - box.top) * 0.4 : H * 0.45;
    // Come in from the side with more room, from above, with a slight hand-drawn curve.
    const fromRight = tx < W / 2;
    const sx = Math.min(W - 30, Math.max(30, tx + (fromRight ? 170 : -170)));
    const sy = Math.max(28, ty - 150);
    const ex = tx + (fromRight ? 18 : -18); const ey = ty - 14; // stop just short of the house
    const mx = (sx + ex) / 2 + (fromRight ? 26 : -26); const my = (sy + ey) / 2 - 22;
    const ang = Math.atan2(ey - my, ex - mx); const L = 30;
    const h1 = [ex - L * Math.cos(ang - 0.5), ey - L * Math.sin(ang - 0.5)];
    const h2 = [ex - L * Math.cos(ang + 0.5), ey - L * Math.sin(ang + 0.5)];
    const f = (n) => n.toFixed(1);
    const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg"><g fill="none" stroke="#ff3b30" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">
      <path d="M${f(sx)} ${f(sy)} Q${f(mx)} ${f(my)} ${f(ex)} ${f(ey)}"/>
      <path d="M${f(h1[0])} ${f(h1[1])} L${f(ex)} ${f(ey)} L${f(h2[0] + 1.5)} ${f(h2[1] - 1)}"/></g></svg>`;
    return await sharp(buf).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).jpeg({ quality: 88 }).toBuffer();
  } catch { return buf; }
}

async function bestHouseShot(lat, lng, meta0, K) {
  const rad = (x) => (x * Math.PI) / 180;
  const j = (u) => fetch(u, { signal: AbortSignal.timeout(8000) }).then((r) => r.json()).catch(() => null);
  // Spots: the nearest one, plus a ring 30–45 m out (Street View snaps each to the closest road photo).
  const pts = [[lat, lng]];
  for (const d of [30, 45]) for (let a = 0; a < 360; a += 45) pts.push([lat + (d / 111320) * Math.cos(rad(a)), lng + (d / (111320 * Math.cos(rad(lat)))) * Math.sin(rad(a))]);
  const metas = [meta0, ...(await Promise.all(pts.slice(1).map(([a, b]) => j(`https://maps.googleapis.com/maps/api/streetview/metadata?location=${a},${b}&source=outdoor&radius=25&key=${K}`))))];
  const seen = new Set(); const cands = [];
  for (const m of metas) {
    if (m?.status !== 'OK' || seen.has(m.pano_id)) continue;
    seen.add(m.pano_id);
    const p = m.location;
    const distM = 6371000 * Math.hypot(rad(lat - p.lat), rad(lng - p.lng) * Math.cos(rad(p.lat)));
    if (distM > 70) continue;
    const y = Math.sin(rad(lng - p.lng)) * Math.cos(rad(lat));
    const x = Math.cos(rad(p.lat)) * Math.sin(rad(lat)) - Math.sin(rad(p.lat)) * Math.cos(rad(lat)) * Math.cos(rad(lng - p.lng));
    const heading = Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360);
    const fov = distM > 45 ? 70 : distM > 25 ? 85 : 100; // wide enough for the whole house
    cands.push({ pano: m.pano_id, heading, fov, distM, date: m.date });
  }
  cands.sort((a, b) => a.distM - b.distM);
  const pick = cands.slice(0, 4);
  const imgs = (await Promise.all(pick.map(async (c) => {
    const r = await fetch(`https://maps.googleapis.com/maps/api/streetview?size=640x480&pano=${c.pano}&heading=${c.heading}&pitch=6&fov=${c.fov}&key=${K}`, { signal: AbortSignal.timeout(10000) }).catch(() => null);
    return r?.ok ? { ...c, buf: Buffer.from(await r.arrayBuffer()) } : null;
  }))).filter(Boolean);
  if (imgs.length <= 1) return imgs[0] || null;
  try {
    const content = [];
    imgs.forEach((im, i) => { content.push({ type: 'text', text: `Photo ${i + 1}:` }); content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: im.buf.toString('base64') } }); });
    content.push({ type: 'text', text: 'Each photo is aimed at the same house (center). Which photo shows that WHOLE house best for planning Christmas lights: entire front roofline visible end to end, front-facing rather than from the side, least blocked by trees/cars? Answer with the photo number.' });
    const r = await new Anthropic().messages.create({ model: 'claude-opus-5-5', max_tokens: 200, output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object', additionalProperties: false, required: ['best'], properties: { best: { type: 'integer' } } } } }, messages: [{ role: 'user', content }] });
    const n = JSON.parse(r.content.find((c) => c.type === 'text')?.text || '{}').best;
    return imgs[(n || 1) - 1] || imgs[0];
  } catch { return imgs[0]; }
}

async function saveConvo(db, orgRow, id, lead, history, out) {
  const cid = String(id || '').replace(/[^\w-]/g, '').slice(0, 40);
  if (cid) {
    const h = [...(Array.isArray(history) ? history : []), ...(out.reply ? [{ from: 'bot', text: out.reply }] : [])];
    await db.from('app_state').upsert({ key: `lights-bot-convo:${cid}`, value: { lead, history: h, status: out.status, facts: out.facts, note: out.note || '', test: true, at: new Date().toISOString() }, ...(orgRow?.org_id ? { org_id: orgRow.org_id } : {}) }, { onConflict: 'key' });
  }
  return out;
}

export async function handleLightsBot(req, res, db, action) {
  const { data: orgRow } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
  const getRules = async () => (await db.from('app_state').select('value').eq('key', 'lights-bot-rules').maybeSingle()).data?.value?.rules || '';
  if (action === 'lightsbot-rules') {
    if (req.method === 'POST') {
      const rules = String(req.body?.rules || '').slice(0, 4000);
      await db.from('app_state').upsert({ key: 'lights-bot-rules', value: { rules, at: new Date().toISOString() }, ...(orgRow?.org_id ? { org_id: orgRow.org_id } : {}) }, { onConflict: 'key' });
      return res.json({ ok: true });
    }
    return res.json({ rules: await getRules() });
  }
  // On/off switch per instant form (campaign offer). Phase 1 only stores it; the live bot will only text leads from forms switched on.
  if (action === 'lightsbot-config') {
    if (req.method === 'POST') {
      const on = Object.fromEntries(Object.entries(req.body?.on || {}).map(([k, v]) => [String(k).slice(0, 120), !!v]));
      const minValue = Math.max(0, Math.round(Number(req.body?.minValue) || 0));
      const nextOpen = String(req.body?.nextOpen || '').slice(0, 60);
      const maxMiles = Math.max(0, Number(req.body?.maxMiles) || 0);
      // Keep the live-only settings (test mode, approve mode, test phones, Quo hook key) that this form doesn't send.
      const { data: prev } = await db.from('app_state').select('value').eq('key', 'lights-bot-config').maybeSingle();
      const keep = Object.fromEntries(['testOnly', 'testPhones', 'hookKey', 'approve'].filter((x) => prev?.value?.[x] !== undefined).map((x) => [x, prev.value[x]]));
      await db.from('app_state').upsert({ key: 'lights-bot-config', value: { ...keep, on, minValue, nextOpen, maxMiles, at: new Date().toISOString() }, ...(orgRow?.org_id ? { org_id: orgRow.org_id } : {}) }, { onConflict: 'key' });
      return res.json({ ok: true });
    }
    const { data: cfg } = await db.from('app_state').select('value').eq('key', 'lights-bot-config').maybeSingle();
    const { data: leads } = await db.from('app_state').select('value').like('key', 'fb-lead:%').order('updated_at', { ascending: false }).limit(300);
    const forms = [...new Set((leads || []).map((l) => l.value?.form).filter(Boolean))];
    return res.json({ on: cfg?.value?.on || {}, minValue: cfg?.value?.minValue ?? 100000, nextOpen: cfg?.value?.nextOpen || '', maxMiles: cfg?.value?.maxMiles ?? 15, forms });
  }
  // Every bot conversation (test ones now, real ones once live): app_state lights-bot-convo:<id> = { lead, history, status, facts, note, test, at }
  if (action === 'lightsbot-convos') {
    if (req.method === 'POST' && req.body?.remove) { await db.from('app_state').delete().eq('key', `lights-bot-convo:${String(req.body.remove).replace(/[^\w-]/g, '')}`); return res.json({ ok: true }); }
    const { data } = await db.from('app_state').select('key, value').like('key', 'lights-bot-convo:%').order('updated_at', { ascending: false }).limit(100);
    return res.json({ convos: (data || []).map((r) => ({ id: r.key.slice('lights-bot-convo:'.length), ...r.value })) });
  }
  // Address → exact house: Census fixes the street name (e.g. "Carolina Ave" → "Carolina Ave Ext"), Google gives the
  // rooftop pin, and Street View Static (no heading given) turns the camera to face that rooftop.
  if (action === 'lightsbot-geo') {
    const addr = String(req.query?.addr || '').slice(0, 200);
    if (!addr) return res.json({});
    const j = (u) => fetch(u, { signal: AbortSignal.timeout(10000) }).then((x) => x.json()).catch(() => null);
    const c = (await j(`https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=${encodeURIComponent(addr)}&benchmark=Public_AR_Current&format=json`))?.result?.addressMatches?.[0];
    const fixed = c ? c.matchedAddress.replace(/\bEXD\b/, 'EXT') : addr;
    let out = c ? { lat: c.coordinates.y, lng: c.coordinates.x, matched: c.matchedAddress, exact: false } : { notFound: true };
    const K = process.env.GOOGLE_MAPS_SERVER_KEY || process.env.GOOGLE_PLACES_API_KEY || process.env.GOOGLE_PLACES_KEY; // any Google key on the server; Street View just fails quietly if that key isn't allowed
    if (K) {
      const g = (await j(`https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(fixed)}&key=${K}`))?.results?.[0];
      if (g && (g.geometry.location_type === 'ROOFTOP' || !c)) out = { lat: g.geometry.location.lat, lng: g.geometry.location.lng, matched: g.formatted_address, exact: g.geometry.location_type === 'ROOFTOP' };
      if (out.lat) {
        const loc = `${out.lat},${out.lng}`;
        const meta = await j(`https://maps.googleapis.com/maps/api/streetview/metadata?location=${loc}&source=outdoor&radius=60&key=${K}`);
        out.sv = meta?.status || 'no answer'; out.svMsg = String(meta?.error_message || '').slice(0, 160);
        if (meta?.status === 'OK') {
          // Whole-house photo: check a few nearby Street View spots, aim each at the house (wide), let Claude pick
          // the one that shows the WHOLE house best (full roofline, straight-ish on, least blocked). Keep the clean photo too.
          const shot = await bestHouseShot(out.lat, out.lng, meta, K);
          if (shot) {
            out.streetClean = `data:image/jpeg;base64,${shot.buf.toString('base64')}`;
            out.street = `data:image/jpeg;base64,${(await markHouse(shot.buf)).toString('base64')}`;
          }
          out.streetDate = meta.date || '';
        }
      }
    }
    // Short street address the way Google writes it ("832 Wren Dr"), and miles from Jude's home base.
    if (out.matched) out.short = String(out.matched).split(',')[0].replace(/\b([A-Z]+)\b/g, (w) => (w.length >= 2 && !/^(NE|NW|SE|SW)$/.test(w) ? w[0] + w.slice(1).toLowerCase() : w));
    if (out.lat) {
      const { data: sc } = await db.from('app_state').select('value').like('key', '%schedColors').maybeSingle();
      const { data: bs } = await db.from('app_state').select('value').like('key', '%businessSettings').maybeSingle();
      const home = sc?.value?.home?.lat ? sc.value.home : bs?.value?.lat ? { lat: Number(bs.value.lat), lng: Number(bs.value.lon) } : null;
      const mi = (p) => { const R = 3958.8; const rad = (x) => (x * Math.PI) / 180; const dLat = rad(out.lat - p.lat); const dLng = rad(out.lng - p.lng);
        const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(p.lat)) * Math.cos(rad(out.lat)) * Math.sin(dLng / 2) ** 2; return Math.round(2 * R * Math.asin(Math.sqrt(a)) * 10) / 10; };
      if (home) { out.miles = mi(home); out.home = { lat: Number(home.lat), lng: Number(home.lng), address: home.address || '832 Wren Dr' }; }
      out.milesDowntown = mi({ lat: 34.9249, lng: -81.0251 }); // downtown Rock Hill
    }
    return res.json(out);
  }
  if (action === 'lightsbot-sim' && req.method === 'POST') {
    const { lead, history, mode } = req.body || {};
    // Skip rule: home worth less than the minimum → never text them. (Live: home value will come from a property-data lookup.)
    if (mode === 'start') {
      const { data: cfg } = await db.from('app_state').select('value').eq('key', 'lights-bot-config').maybeSingle();
      const min = cfg?.value?.minValue ?? 100000; const v = Number(lead?.homeValue) || 0;
      // No house on Google (address not found or no Street View photo) → don't text; Jude looks at it himself.
      if (lead?.housePhoto === false) return res.json(await saveConvo(db, orgRow, req.body?.id, lead, [], { reply: '', status: 'skipped', facts: null, note: `Not texted: couldn't find their house on Google (${lead?.street || 'no address'}). Check the address and reach out yourself.` }));
      if (min && v && v < min) return res.json(await saveConvo(db, orgRow, req.body?.id, lead, [], { reply: '', status: 'skipped', facts: null, note: `Not texted: home worth about $${v.toLocaleString()}, under your $${min.toLocaleString()} minimum. Lead stays in Jobber for you to decide.` }));
    }
    const { data: cfgRow } = await db.from('app_state').select('value').eq('key', 'lights-bot-config').maybeSingle();
    const out = await botTurn({ lead, history: Array.isArray(history) ? history.slice(-30) : [], mode, rules: await getRules(), nextOpen: cfgRow?.value?.nextOpen || '', maxMiles: cfgRow?.value?.maxMiles ?? 15 });
    await saveConvo(db, orgRow, req.body?.id, lead, history, out);
    return res.json({ ...out, waits: !inOfficeHours() });
  }
  return res.status(400).json({ error: 'Unknown lights bot action' });
}
