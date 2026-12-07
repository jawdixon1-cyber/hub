import { addonTotals, pricedAddons } from '../src/lib/lightsAddonMath.js';
import { Buffer } from 'node:buffer';
// Server-side proxy for app_state + team auth + GHL — bypasses RLS using service role key
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { lqPriceParts, createLqJobberQuote } from './jobber-data.js';
import { promises as dns } from 'dns';
import ghlHandler from '../lib/ghlHandler.js';
import handleBushPresent, { bushStepCard } from '../lib/bushPresent.js';

// ── Email MX validation ──
async function validateEmail(email) {
  const trimmed = (email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return { valid: false, error: 'Invalid email format' };
  const domain = trimmed.split('@')[1];
  try {
    const records = await dns.resolveMx(domain);
    if (!records || records.length === 0) return { valid: false, error: `Email domain "${domain}" cannot receive email` };
    return { valid: true };
  } catch { return { valid: false, error: `Email domain "${domain}" does not exist` }; }
}

// ── Team auth handler ──
async function handleTeamAuth(req, res) {
  const db = getSupabaseAdmin();
  const { action } = req.body;

  switch (action) {
    case 'create': {
      const { email, password, displayName } = req.body;
      if (!email || !password || !displayName) return res.status(400).json({ error: 'email, password, and displayName are required' });
      const emailCheck = await validateEmail(email);
      if (!emailCheck.valid) return res.status(400).json({ error: emailCheck.error });
      const { data, error } = await db.auth.admin.createUser({ email: email.trim().toLowerCase(), password, email_confirm: true, user_metadata: { display_name: displayName.trim(), role: 'member' } });
      if (error) return res.status(400).json({ error: error.message });
      return res.json({ success: true, user: { id: data.user.id, email: data.user.email, name: data.user.user_metadata?.display_name } });
    }
    case 'list': {
      const { data, error } = await db.auth.admin.listUsers();
      if (error) return res.status(500).json({ error: error.message });
      return res.json({ users: (data?.users || []).map((u) => ({ id: u.id, email: u.email, name: u.user_metadata?.display_name || null, role: u.user_metadata?.role || null, createdAt: u.created_at, lastSignIn: u.last_sign_in_at || null })) });
    }
    case 'resetPassword':
    case 'changePassword': {
      const { userId, newPassword } = req.body;
      if (!userId || !newPassword) return res.status(400).json({ error: 'userId and newPassword are required' });
      const { error } = await db.auth.admin.updateUserById(userId, { password: newPassword });
      if (error) return res.status(400).json({ error: error.message });
      return res.json({ success: true });
    }
    case 'delete': {
      const { userId } = req.body;
      if (!userId) return res.status(400).json({ error: 'userId is required' });
      const { error } = await db.auth.admin.deleteUser(userId);
      if (error) return res.status(400).json({ error: error.message });
      return res.json({ success: true });
    }
    case 'updateApplicantOnboarding': {
      // Patch a single applicant's onboarding object. Lets the applicant themselves
      // save check-offs (Jobber activated, payroll done, emergency contact, etc.)
      // without needing RLS write access to the full app_state row.
      const { applicantId, patch } = req.body;
      if (!applicantId || !patch) return res.status(400).json({ error: 'applicantId and patch required' });
      const { data: row } = await db.from('app_state').select('value, org_id').eq('key', 'greenteam-applications').maybeSingle();
      const current = row?.value || [];
      const next = current.map((a) => a.id === applicantId ? { ...a, onboarding: { ...(a.onboarding || {}), ...patch } } : a);
      const payload = { key: 'greenteam-applications', value: next, updated_at: new Date().toISOString() };
      if (row?.org_id) payload.org_id = row.org_id;
      const { error } = await db.from('app_state').upsert(payload, { onConflict: 'key' });
      if (error) return res.status(500).json({ error: error.message });
      return res.json({ success: true });
    }
    case 'applicantSignAgreement': {
      // Applicant signs the team agreement — appends to greenteam-signedAgreements.
      const { record } = req.body;
      if (!record || !record.memberEmail) return res.status(400).json({ error: 'record with memberEmail required' });
      const { data: row } = await db.from('app_state').select('value, org_id').eq('key', 'greenteam-signedAgreements').maybeSingle();
      const current = Array.isArray(row?.value) ? row.value : [];
      const next = [...current, record];
      const payload = { key: 'greenteam-signedAgreements', value: next, updated_at: new Date().toISOString() };
      if (row?.org_id) payload.org_id = row.org_id;
      const { error } = await db.from('app_state').upsert(payload, { onConflict: 'key' });
      if (error) return res.status(500).json({ error: error.message });
      return res.json({ success: true });
    }
    case 'promoteApplicantToMember': {
      // Flip a user's role from 'applicant' to 'member' so they get Hub access instead of /onboard.
      const { email } = req.body;
      if (!email) return res.status(400).json({ error: 'email required' });
      const { data: existing } = await db.auth.admin.listUsers();
      const found = (existing?.users || []).find((u) => u.email?.toLowerCase() === email.trim().toLowerCase());
      if (!found) return res.status(404).json({ error: 'User not found' });
      const { error } = await db.auth.admin.updateUserById(found.id, {
        user_metadata: { ...found.user_metadata, role: 'member' },
      });
      if (error) return res.status(400).json({ error: error.message });
      return res.json({ success: true, userId: found.id });
    }
    case 'createApplicantLogin': {
      // Creates a Supabase auth user for a job applicant so they can self-onboard at /onboard.
      // Returns a generated temp password the owner can share via their own SMS.
      const { email, applicantName, applicantId } = req.body;
      if (!email || !applicantId) return res.status(400).json({ error: 'email and applicantId required' });
      const emailCheck = await validateEmail(email);
      if (!emailCheck.valid) return res.status(400).json({ error: emailCheck.error });
      // Fixed default password — everyone gets the same for easy onboarding
      const password = 'Password123!';
      // If the user already exists (re-drag), update password instead of creating
      let userId = null;
      try {
        const { data: existing } = await db.auth.admin.listUsers();
        const found = (existing?.users || []).find((u) => u.email?.toLowerCase() === email.trim().toLowerCase());
        if (found) {
          const { error: upErr } = await db.auth.admin.updateUserById(found.id, { password, user_metadata: { ...found.user_metadata, display_name: applicantName || found.user_metadata?.display_name || email, role: 'applicant', applicantId } });
          if (upErr) return res.status(400).json({ error: upErr.message });
          userId = found.id;
        }
      } catch {}
      if (!userId) {
        const { data, error } = await db.auth.admin.createUser({
          email: email.trim().toLowerCase(),
          password,
          email_confirm: true,
          user_metadata: { display_name: applicantName || email, role: 'applicant', applicantId },
        });
        if (error) return res.status(400).json({ error: error.message });
        userId = data.user.id;
      }
      return res.json({ success: true, userId, email: email.trim().toLowerCase(), password });
    }
    default: return res.status(400).json({ error: `Unknown action: ${action}` });
  }
}

// ── Main handler ──
// ── Lights referral form (e.g. Mom) ──
// GET  /api/app-state?key=lights-refer&token=…  → { name, submissions } (only what this link sent)
// POST /api/app-state?key=lights-refer&token=…  { lead } → saved to the referral inbox (Jude adds them to the pipeline)
const REFER_LINKS = 'greenteam-lightsReferLinks';
const REFER_INBOX = 'greenteam-lightsReferrals';
async function handleLightsRefer(req, res) {
  const token = String(req.query.token || '');
  if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) return res.status(404).json({ error: 'Not found' });
  const db = getSupabaseAdmin();
  const { data: linksRow } = await db.from('app_state').select('value, org_id').eq('key', REFER_LINKS).maybeSingle();
  const link = (Array.isArray(linksRow?.value) ? linksRow.value : []).find((l) => l.token === token && !l.off);
  if (!link) return res.status(404).json({ error: 'Not found' });
  const { data: inboxRow } = await db.from('app_state').select('value').eq('key', REFER_INBOX).maybeSingle();
  const inbox = Array.isArray(inboxRow?.value) ? inboxRow.value : [];
  const mine = inbox.filter((r) => r.via === token);
  res.setHeader('Cache-Control', 'no-store');
  // Her referrals = Cold-leads pipeline leads tagged "Referred by <link name>" + any she sent that aren't
  // in the pipeline yet. Status comes from the pipeline: Won = sold ($50), Not interested = no, else pending.
  const { data: leadsRow } = await db.from('app_state').select('value').eq('key', 'greenteam-lightsColdLeads').maybeSingle();
  const leads = (Array.isArray(leadsRow?.value) ? leadsRow.value : []).filter((l) => l.referredBy && l.referredBy === link.name && l.name);
  const stage = (st) => (st === 'won' ? 'sold' : st === 'not_interested' ? 'no' : 'pending');
  const history = () => [
    ...mine.filter((r) => !leads.some((l) => l.id === r.id)).map((r) => ({ id: r.id, name: r.name, contact: r.contacts?.[0]?.name || '', at: r.at, stage: 'pending' })),
    ...leads.map((l) => ({ id: l.id, name: l.name, contact: '', at: l.log?.[0]?.at || l.createdAt || '', stage: stage(l.status) })),
  ].sort((x, y) => String(y.at || '').localeCompare(String(x.at || '')));

  // Leaderboard across everyone with a link: sold (Won) and pending, from the pipeline. First names only.
  const leaderboard = () => {
    const allLeads = Array.isArray(leadsRow?.value) ? leadsRow.value : [];
    const people = (Array.isArray(linksRow?.value) ? linksRow.value : []).filter((l) => !l.off && l.name);
    return people.map((p) => {
      const theirs = allLeads.filter((l) => l.referredBy === p.name && l.name);
      const waiting = inbox.filter((r) => r.via === p.token && !theirs.some((l) => l.id === r.id)).length;
      // others see first names only
      return { name: p.token === token ? p.name : p.name.split(' ')[0], me: p.token === token, sold: theirs.filter((l) => l.status === 'won').length, pending: theirs.filter((l) => l.status !== 'won' && l.status !== 'not_interested').length + waiting, sent: theirs.length + waiting };
    }).filter((p) => p.sent > 0) // nobody shows until they've sent one
      .sort((x, y) => (y.sold - x.sold) || (y.pending - x.pending) || x.name.localeCompare(y.name));
  };

  if (req.method === 'GET') return res.json({ name: link.name || '', submissions: history(), leaderboard: leaderboard() });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const b = req.body?.lead || {};
  const clip = (v, n = 300) => String(v ?? '').trim().slice(0, n);
  const lead = {
    id: `ref-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    via: token, from: link.name || 'Referral', at: new Date().toISOString(),
    name: clip(b.name, 120),
    contacts: [{ name: clip(b.contactName, 80), phone: clip(b.phone, 40), pitch: true }, ...(clip(b.partnerName, 80) ? [{ name: clip(b.partnerName, 80), phone: '' }] : [])],
    address: clip(b.address, 200),
    bestTime: clip(b.bestTime, 120),
    angle: clip(b.angle, 500),
    money: clip(b.money, 200),
    note: clip(b.note, 600),
  };
  if (!lead.name && !lead.contacts[0].name) return res.status(400).json({ error: 'Add a name' });
  if (mine.length >= 500) return res.status(429).json({ error: 'Too many submissions' });
  const { error } = await db.from('app_state').upsert({ key: REFER_INBOX, value: [...inbox, lead], org_id: linksRow.org_id, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) return res.status(500).json({ error: 'Could not save' });
  mine.push(lead);
  return res.json({ ok: true, submissions: history(), leaderboard: leaderboard() });
}

// ── Lights client presentation (no login) ──
// GET /api/app-state?key=lights-present&token=… → ONLY what the Present page shows for that one quote
// (no phone/email/address, no crew link, no other quotes). Pictures come one at a time with &img=…
// POST { years, addonIds } → records what they picked in lq-yes:<id> (the quote itself is never touched).
let suppliesLite = { at: 0, list: null };
async function handleLightsPresent(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const token = String(req.query.token || '');
  if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) return res.status(404).json({ error: 'Not found' });
  const db = getSupabaseAdmin();
  const { data: metaRow, error } = await db.from('app_state').select('key, value, org_id')
    .like('key', 'lq-meta:%').eq('value->>presentToken', token).maybeSingle();
  if (error) return res.status(500).json({ error: 'Lookup failed' });
  if (!metaRow) return res.status(404).json({ error: 'Not found' });
  const q = metaRow.value;
  const id = metaRow.key.slice('lq-meta:'.length);
  const org = metaRow.org_id ? { org_id: metaRow.org_id } : {};

  if (req.method === 'POST') {
    const years = [1, 2, 3].includes(Number(req.body?.years)) ? Number(req.body.years) : 1;
    const addonIds = (Array.isArray(req.body?.addonIds) ? req.body.addonIds : []).map(String).filter((x) => /^[A-Za-z0-9_-]{1,60}$/.test(x)).slice(0, 20);
    const { error: e } = await db.from('app_state').upsert({ key: `lq-yes:${id}`, value: { years, addonIds, at: new Date().toISOString(), ...(req.body?.accept ? { accepted: true } : {}) }, ...org }, { onConflict: 'key' });
    if (e) return res.status(500).json({ error: 'Could not save' });
    // Accepted on their exact-price page: draft the Jobber quote with what they picked (once; Jude reviews + sends it).
    if (req.body?.accept) {
      const r = await createLqJobberQuote(db, id, years, addonIds).catch((err) => ({ status: 500, body: { error: err.message } }));
      return res.json({ ok: true, jobber: r.body });
    }
    return res.json({ ok: true });
  }

  const { data: baRow } = await db.from('app_state').select('value').eq('key', `lq-ba:${id}`).maybeSingle();
  const ba = baRow?.value || {};
  // Phone-sized copies (full photos were ~1 MB each: the plan took 10-15 s on a phone, 11-25).
  // The URL carries a version stamp + the secret token, so the CDN can keep it for good.
  const sendImg = async (dataUrl) => {
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(String(dataUrl || ''));
    if (!m) return res.status(404).end();
    let buf = Buffer.from(m[2], 'base64'); let type = m[1];
    try {
      const sharp = (await import('sharp')).default;
      buf = await sharp(buf).rotate().resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 74, mozjpeg: true }).toBuffer();
      type = 'image/jpeg';
    } catch { /* send the original */ }
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
    return res.status(200).send(buf);
  };
  // One picture: side:<n> (house photo) · prev:<n> (mockup) · night · k:<name> (before/after or add-on photo of THIS quote)
  if (req.query.img != null) {
    const im = String(req.query.img);
    let path = null;
    if (/^side:\d{1,2}$/.test(im)) path = `p:value->angles->${Number(im.slice(5))}->>plain`;
    else if (/^prev:\d{1,2}$/.test(im)) path = `p:value->previews->${Number(im.slice(5))}->>image`;
    else if (im === 'night') path = 'p:value->>nightPhoto';
    if (im === 'night') {
      const { data: n } = await db.from('app_state').select('value').eq('key', `lq-night:${id}`).maybeSingle();
      if (n?.value?.src) return sendImg(n.value.src);
    }
    if (path) {
      const { data: ph } = await db.from('app_state').select(path).eq('key', `lq-data:${id}`).maybeSingle();
      return sendImg(ph?.p);
    }
    // plan:<n> = that house photo with its plan drawn on (light runs, zip cords, power) — for the Jobber quote.
    if (/^plan:\d{1,2}$/.test(im)) {
      const n = Number(im.slice(5));
      const { data: ph } = await db.from('app_state').select(`p:value->angles->${n}->>plain, w:value->angles->${n}->w, h:value->angles->${n}->h, lines:value->angles->${n}->lines, jumps:value->angles->${n}->jumps, outlets:value->angles->${n}->outlets`).eq('key', `lq-data:${id}`).maybeSingle();
      const m = /^data:image\/[a-z+]+;base64,(.+)$/s.exec(String(ph?.p || ''));
      if (!m) return res.status(404).end();
      try {
        const sharp = (await import('sharp')).default;
        const src = Buffer.from(m[1], 'base64');
        const meta = await sharp(src).metadata();
        const W = Number(ph.w) || meta.width; const H = Number(ph.h) || meta.height;
        const hex = (k) => ({ black: '#111111', green: '#1F7A35' }[k] || '#FFFFFF');
        const sw = Math.max(2, Math.round(Math.max(W, H) / 450)) * 1.35;
        const pts = (l) => (l.pts || [{ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }]).map((q) => `${Number(q.x) || 0},${Number(q.y) || 0}`).join(' ');
        const line = (l, jump) => {
          const c = hex(l.color); const dark = c === '#111111';
          return `<polyline points="${pts(l)}" fill="none" stroke="${dark ? '#fff' : '#000'}" stroke-opacity="${dark ? 0.8 : 0.45}" stroke-width="${dark ? sw * 2.4 : sw * 2}" stroke-linecap="round" stroke-linejoin="round"/>`
            + `<polyline points="${pts(l)}" fill="none" stroke="${c}" stroke-width="${jump ? sw * 1.3 : sw}" stroke-linecap="round" stroke-linejoin="round"${jump ? ` stroke-dasharray="0.01 ${sw * 2.3}"` : ''}/>`;
        };
        const r = Math.max(16, Math.max(W, H) / 45);
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${(ph.lines || []).map((l) => line(l, false)).join('')}${(ph.jumps || []).map((l) => line(l, true)).join('')}${(ph.outlets || []).map((q) => `<circle cx="${Number(q.x) || 0}" cy="${Number(q.y) || 0}" r="${r}" fill="#FACC15" stroke="#000" stroke-width="${r / 6}"/>`).join('')}</svg>`;
        const buf = await sharp(src).resize(W, H, { fit: 'fill' }).composite([{ input: Buffer.from(svg) }])
          .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80, mozjpeg: true }).toBuffer();
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
        return res.status(200).send(buf);
      } catch { return sendImg(ph.p); }
    }
    if (/^k:[A-Za-z0-9_-]{1,80}$/.test(im)) {
      const { data: ph } = await db.from('app_state').select('value').eq('key', `lq-img:${id}:${im.slice(2)}`).maybeSingle();
      return sendImg(ph?.value?.src);
    }
    return res.status(404).end();
  }

  // The plan without photos, cached by the photos row's timestamp. Read one side at a time —
  // a big quote's whole photos row is too slow to pull at once.
  const [{ data: stampRow }, { data: cacheRow }, { data: nightRow }] = await Promise.all([
    db.from('app_state').select('updated_at').eq('key', `lq-data:${id}`).maybeSingle(),
    db.from('app_state').select('value').eq('key', `lq-presentplan:${id}`).maybeSingle(),
    db.from('app_state').select('updated_at, has:value->>src').eq('key', `lq-night:${id}`).maybeSingle(),
  ]);
  const stamp = String(stampRow?.updated_at || '');
  let plan = cacheRow?.value && cacheRow.value.stamp === stamp && stamp && cacheRow.value.sides?.length ? cacheRow.value : null;
  if (!plan) {
    // One side at a time (in parallel the database times out on big quotes); stop at the first empty slot.
    const pick = async (sel) => {
      const { data, error: e } = await db.from('app_state').select(sel).eq('key', `lq-data:${id}`).maybeSingle();
      if (e) throw e;
      return data;
    };
    const sides = [];
    for (let i = 0; i < 30; i++) {
      const a = await pick(`w:value->angles->${i}->w, h:value->angles->${i}->h, lines:value->angles->${i}->lines, jumps:value->angles->${i}->jumps, outlets:value->angles->${i}->outlets, inlines:value->angles->${i}->inlines, show:value->angles->${i}->show`);
      if (!a || a.w == null) break;
      sides.push({ ai: i, w: a.w, h: a.h, lines: a.lines || [], jumps: a.jumps || [], outlets: a.outlets || [], inlines: a.inlines || [], show: !!a.show });
    }
    let previews = 0;
    while (previews < 20 && (await pick(`x:value->previews->${previews}->id`))?.x != null) previews++;
    const counts = { night: (await pick('n:value->nightPhoto'))?.n };
    plan = { stamp, sides, previews, night: !!counts.night };
    if (stamp) await db.from('app_state').upsert({ key: `lq-presentplan:${id}`, value: plan, ...org }, { onConflict: 'key' });
  }
  const url = (im) => `/api/app-state?key=lights-present&token=${encodeURIComponent(token)}&img=${encodeURIComponent(im)}&v=${encodeURIComponent(stamp)}`;
  const kUrl = (k) => (typeof k === 'string' && k.startsWith(`lq-img:${id}:`) ? url(`k:${k.slice(`lq-img:${id}:`.length)}`) : '');
  // Names only, cached: the full list carries every material photo (~190 KB, ~1.3 s to read).
  if (!suppliesLite.list || Date.now() - suppliesLite.at > 10 * 60e3) {
    const { data: suppliesRow } = await db.from('app_state').select('value').eq('key', 'greenteam-lightsSupplies').maybeSingle();
    suppliesLite = { at: Date.now(), list: (Array.isArray(suppliesRow?.value) ? suppliesRow.value : []).map((x) => ({ id: x.id, name: x.name, image: !!x.image })) };
  }
  const suppliesRow = { value: suppliesLite.list.map((x) => ({ ...x, image: x.image ? 'y' : '' })) };
  // Roofline materials + what the add-ons that start added use (bush/tree mini strands…)
  const mats = { ...(q.materials && typeof q.materials === 'object' ? q.materials : {}) };
  // The Quoter's materials already include its add-ons (addonMats): take those out, then add what the add-ons use NOW.
  Object.entries(q.addonMats && typeof q.addonMats === 'object' ? q.addonMats : {}).forEach(([k, n]) => { mats[k] = (Number(mats[k]) || 0) - (Number(n) || 0); if (!(mats[k] > 0)) delete mats[k]; });
  Object.entries(addonTotals(ba.addons)).forEach(([k, n]) => { mats[k] = (Number(mats[k]) || 0) + n; });
  const supplies = (Array.isArray(suppliesRow?.value) ? suppliesRow.value : []).filter((x) => mats[x.id])
    .map((x) => ({ id: x.id, name: x.name, image: x.image ? `/api/app-state?key=lights-item-img&id=${encodeURIComponent(x.id)}` : '' }));
  return res.json({
    q: {
      client: q.client || '', quoted: q.quoted || '', total: q.total || 0, installDate: q.installDate || '', takedownDate: q.takedownDate || '', homeWord: q.homeWord || '',
      // Which products only — never the counts (clips, bulbs, feet) on a client-facing link.
      materials: Object.fromEntries(Object.keys(mats).map((k) => [k, 1])),
      angles: plan.sides.map((s) => ({ ...s, plain: url(`side:${s.ai}`) })),
      previews: Array.from({ length: plan.previews }, (_, i) => ({ image: url(`prev:${i}`) })),
      nightPhoto: nightRow?.has ? `${url('night')}${encodeURIComponent(nightRow.updated_at || '')}` : plan.night ? url('night') : '',
    },
    ba: {
      heroY: ba.heroY, adjust: ba.adjust, perks: ba.perks || [], offers: ba.offers || [],
      pairs: (ba.pairs || []).map((x) => ({ label: x.label || '', before: kUrl(x.before), after: kUrl(x.after) })).filter((x) => x.before && x.after),
      showcase: kUrl(ba.showcase),
      tour: ba.tour?.src && /^https:\/\//.test(ba.tour.src) ? { src: ba.tour.src, stops: ba.tour.stops || {}, poster: kUrl(ba.tour.posterKey || ba.allOn) } : null,
      addons: pricedAddons(ba.addons, ba.perStrand).map((x) => ({ id: x.id, label: x.label, sub: x.sub, price: x.price, strands: x.strands, on: x.on, photo: kUrl(x.photo), layer: kUrl(x.layer),
        box: x.box && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(Number(x.box[k]))) ? { x: +x.box.x, y: +x.box.y, w: +x.box.w, h: +x.box.h } : null })),
    },
    supplies,
  });
}

// ── Lights price-range estimate (client link /estimate/:token, no login) ──
// le-meta:<id> = { token, client, address, low, high, lines, … } · le-img:<id>:<photo|warm|multi> = { src }
// GET → only what the page shows (first name, range, picture links; no phone/notes) · &img=photo|warm|multi → that picture
// POST { color } → records "yes, get my exact quote" in le-yes:<id> (the estimate itself is never touched).
async function handleLightsEstimate(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const token = String(req.query.token || '');
  if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) return res.status(404).json({ error: 'Not found' });
  const db = getSupabaseAdmin();
  let { data: row, error } = await db.from('app_state').select('key, value, org_id, updated_at')
    .like('key', 'le-meta:%').eq('value->>token', token).maybeSingle();
  if (error) return res.status(500).json({ error: 'Lookup failed' });
  // An exact-price quote page (same page, lights quote's presentToken): only opens are logged here, in lq-views:<id>.
  let viewsKey = row ? `le-views:${row.key.slice('le-meta:'.length)}` : '';
  if (!row && req.method === 'POST' && req.body?.view) {
    const { data: q } = await db.from('app_state').select('key, value, org_id, updated_at').like('key', 'lq-meta:%').eq('value->>presentToken', token).maybeSingle();
    if (q) { row = q; viewsKey = `lq-views:${q.key.slice('lq-meta:'.length)}`; }
  }
  if (!row || row.value?.off) return res.status(404).json({ error: 'Not found' });
  const e = row.value;
  const id = row.key.slice(row.key.indexOf(':') + 1);
  if (req.method === 'POST' && req.body?.view) {
    const ua = String(req.headers['user-agent'] || '');
    if (/bot|crawl|spider|preview|facebookexternalhit|whatsapp|slack|telegram|curl/i.test(ua)) return res.json({ ok: true });
    const device = /iphone/i.test(ua) ? 'iPhone' : /ipad/i.test(ua) ? 'iPad' : /android/i.test(ua) ? 'Android' : /mac os/i.test(ua) ? 'Mac' : /windows/i.test(ua) ? 'Windows' : 'Other';
    const { data: vr } = await db.from('app_state').select('value').eq('key', viewsKey).maybeSingle();
    const now = new Date().toISOString();
    const prev = vr?.value || {};
    // me = opened on Jude's own device: logged with the list (tagged), never counted as them opening it
    const me = req.body?.me === 1 || req.body?.me === true;
    // More detail so two iPhones can be told apart: a random id this browser keeps, iOS/OS version, screen, and rough city.
    const os = (/OS (\d+[_.]\d+)/.exec(ua)?.[1] || /Android (\d+(?:\.\d+)?)/.exec(ua)?.[1] || /Mac OS X (\d+[_.]\d+)/.exec(ua)?.[1] || '').replace('_', '.');
    const app = /CriOS|Chrome/.test(ua) ? 'Chrome' : /FxiOS|Firefox/.test(ua) ? 'Firefox' : /Instagram/.test(ua) ? 'Instagram' : /FBAN|FBAV/.test(ua) ? 'Facebook' : /Safari/.test(ua) ? 'Safari' : '';
    let city = ''; try { city = decodeURIComponent(String(req.headers['x-vercel-ip-city'] || '')); } catch { /* ignore */ }
    const extra = { vid: String(req.body?.vid || '').slice(0, 8), os, app, screen: String(req.body?.screen || '').slice(0, 12), city: city.slice(0, 40) };
    const value = me
      ? { ...prev, count: prev.count || 0, mine: (prev.mine || 0) + 1, list: [...(prev.list || []), { at: now, device, ...extra, me: true }].slice(-50) }
      : { ...prev, count: (prev.count || 0) + 1, first: prev.first || now, last: now, list: [...(prev.list || []), { at: now, device, ...extra }].slice(-50) };
    await db.from('app_state').upsert({ key: viewsKey, value, ...(row.org_id ? { org_id: row.org_id } : {}) }, { onConflict: 'key' });
    // Ping Jude's phone when the client (not Jude) opens their Christmas lights rough estimate.
    if (!me && viewsKey.startsWith('le-views:')) {
      try {
        const { isAgentOn, logAgent } = await import('../lib/agents.js');
        if (await isAgentOn('estimate-alerts')) {
          const name = String(e.client || 'A lead').trim();
          logAgent('estimate-alerts', true, `${name} opened their lights estimate`);
          const { sendPush } = await import('../lib/push.js');
          await sendPush({ title: `👀 ${name.split(' ')[0]} opened their lights estimate`, body: `${name} · $${e.low}–$${e.high}${prev.count ? ` · opened ${prev.count + 1}×` : ''}`, url: '/lights-estimate', tag: `le-view-${token}` });
        }
      } catch { /* push is best effort */ }
    }
    return res.json({ ok: true });
  }
  if (!row.key.startsWith('le-meta:')) return res.status(404).json({ error: 'Not found' });
  if (req.method === 'POST') {
    const color = ['warm', 'multi'].includes(req.body?.color) ? req.body.color : '';
    const declined = req.body?.decline === true;
    // le-yes holds their answer: { yes: true } = wants the consultation, { declined: true } = not interested
    const { error: w } = await db.from('app_state').upsert({ key: `le-yes:${id}`, value: declined ? { declined: true, at: new Date().toISOString() } : { color, at: new Date().toISOString() }, ...(row.org_id ? { org_id: row.org_id } : {}) }, { onConflict: 'key' });
    if (w) return res.status(500).json({ error: 'Could not save' });
    return res.json({ ok: true });
  }
  if (req.query.img != null) {
    const im = String(req.query.img);
    if (!['photo', 'warm', 'multi', 'before', 'after'].includes(im)) return res.status(404).end();
    const { data: ph } = await db.from('app_state').select('value').eq('key', `le-img:${id}:${im}`).maybeSingle();
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(String(ph?.value?.src || ''));
    if (!m) return res.status(404).end();
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    return res.status(200).send(Buffer.from(m[2], 'base64'));
  }
  const v = encodeURIComponent(String(e.imgStamp || row.updated_at || ''));
  const url = (im) => `/api/app-state?key=lights-estimate&token=${encodeURIComponent(token)}&img=${im}&v=${v}`;
  const { data: yes } = await db.from('app_state').select('value').eq('key', `le-yes:${id}`).maybeSingle();
  return res.json({
    first: String(e.client || '').trim().split(/\s+/)[0] || '',
    street: String(e.address || '').split(',')[0].trim(),
    low: Number(e.low) || 0, high: Number(e.high) || 0,
    photo: e.has?.photo ? url('photo') : '', warm: e.has?.warm ? url('warm') : '', multi: e.has?.multi ? url('multi') : '',
    said: yes?.value?.at && !yes.value.declined ? { color: yes.value.color || '' } : null,
    declined: !!yes?.value?.declined,
  });
}

// ── /estimate/<token> → the live heyjudeslawncare.com/lights/ page, with its bottom "get a quote"
// section swapped for THIS client's house + rough price range. (Always matches the current landing page.)
const SITE = 'https://heyjudeslawncare.com';
let lightsPageCache = { at: 0, html: '' };
const escHtml = (t) => String(t || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Estimate page order (built for people who already asked for a price): trust first, their price last.
// Cuts the "ER visits / ladder" section (that one talks DIYers out of doing it themselves).
// Leaves the page as-is if the site's section markers ever change.
function reorderEstimateSections(html) {
  const marks = ['<!-- 3. THE HOOK', '<!-- 1b. THE FEAR', '<!-- 2. CONTRAST', '<!-- 2b. PROOF', '<!-- 7. PROOF', '<!-- 7b. MEET JUDE', '<!-- 8. LOCK YOUR PRICE', '<!-- 9. FAQ', '<section class="final" id="quote">'];
  const at = marks.map((m) => html.indexOf(m));
  if (at.some((i) => i < 0) || at.some((i, k) => k && i <= at[k - 1])) return html;
  const part = (k) => html.slice(at[k], at[k + 1]);
  const [hook, , contrast, close, proofMore, meet, plans, faq] = marks.slice(0, -1).map((_, k) => part(k));
  const split = proofMore.indexOf('<section style="padding:10px 0 0">');
  const proof = split > 0 ? proofMore.slice(0, split) : proofMore;
  const more = split > 0 ? proofMore.slice(split) : '';
  const jobs = `<!-- REAL JOBS (Hub) -->
  <section style="padding-top:10px">
    <div class="wrap">
      <div class="sec-head rv"><h2>A few jobs we&#8217;ve done in ${new Date().toLocaleString('en-US', { timeZone: 'America/New_York', year: 'numeric' })}.</h2></div>
      <div class="hje-jobs">
        <figure><img src="${SITE}/wp-content/uploads/2026/11/hero-real-install.jpg" alt="A home we lit in cool white and blue" loading="lazy"></figure>
        <figure><img src="/lights-jobs/job-3.jpg" alt="A home we lit in warm white this season, with our yard sign" loading="lazy"></figure>
        <figure><img src="/lights-jobs/job-1.jpg" alt="A home we lit in cool white this season" loading="lazy"></figure>
      </div>
    </div>
  </section>
  <style>
    .hje-jobs{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
    .hje-jobs figure{position:relative;margin:0;border-radius:18px;overflow:hidden;border:1px solid rgba(255,255,255,.1);aspect-ratio:4/3;background:#000}
    .hje-jobs img,.hje-jobs video{width:100%;height:100%;object-fit:cover;object-position:center;display:block}
    .hje-jobs span{position:absolute;left:10px;top:10px;background:#f6f3ee;color:#07090f;font:700 12px Poppins,system-ui,sans-serif;padding:5px 9px;border-radius:999px}
    @media (max-width:700px){.hje-jobs{grid-template-columns:1fr}}
  </style>
`;
  void more; void close; // "We light more than rooflines" chips: cut (11-25). 3-step plan / mockup / real-house section: cut (12-07, selling over the phone)
  return html.slice(0, at[0]) + [proof, jobs, contrast, hook, meet, plans, faq].join('\n') + html.slice(at[at.length - 1]);
}
// ── /range/<token>: a client's rough price range (Qualifications). They tap whether it works →
// qual:<requestId>.answer (yes = qualified). Opens are counted in .views. No login.
// Page content per service comes from Page templates (app_state range-templates; photos in range-tpl-img:<slug>),
// falling back to RANGE_DEFAULTS below.
const DISPOSAL_LABEL = { woods: 'Blown into the woods on your property', curb: 'Piled at the curb', haul: 'Full removal & haul away' };
const DISPOSAL_SHORT = { woods: 'Blow into the woods', curb: 'Pile at the curb', haul: 'Full haul away' };
const rangeSlug = (svc) => String(svc || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const RANGE_DEFAULTS = {
  'Leaf cleanup': {
    photoUrl: '/qual/leaf.webp', photoAlt: 'A Rock Hill lawn after a Hey Jude’s leaf cleanup',
    included: ["🍂 Leaves cleared off your lawn — raked and blown clear", "🌿 Leaves cleared out of your beds — around your bushes and plants", "✨ Driveway, walkways & patio blown clean — the whole place looks sharp", "📹 After video if you're out of town — we text you a walk-through of the finished yard"], disposal: true,
    reviews: [
      { name: 'Craig K.', text: 'Jude was quick to respond to our request for a quote and delivered it within a few days… The communication was more than I expected.' },
      { name: 'Karin F.', text: 'The owner, Jude, is easy to work with and clearly cares about his customers and doing quality work.' },
      { name: 'Josh L.', text: 'He was very responsive and communicative, highly recommend this company.' },
    ],
    sections: [
      { title: 'How it works', text: '1. Tap yes.\n2. We send you a quote. Pay the 20% deposit to get on the schedule.\n3. We do the work.\n4. You get the full price after. It lands inside your range, depending on time on the job and fees like the landfill.' },
    ],
  },
};
function baUrls(t, service) {
  const u = (w) => `/api/app-state?key=range-page&tplimg=${encodeURIComponent(rangeSlug(service))}&which=${w}&v=${encodeURIComponent(t.baStamp || '')}`;
  if (t.hasBefore && t.hasAfter) { t.beforeUrl = u('before'); t.afterUrl = u('after'); }
}
async function rangeTemplate(db, service) {
  const { data } = await db.from('app_state').select('value').eq('key', 'range-templates').maybeSingle();
  const t = data?.value?.[service] || RANGE_DEFAULTS[service] || null;
  // The old plain leaf list (never edited) → the new one with icons + the after video.
  // Old "we swing by first" steps (never edited) → the no-visit flow: yes → 20% deposit → job → final price after.
  if (t && (t.sections || []).some((x) => String(x.text || '').includes('set a time to swing by'))) t.sections = t.sections.map((x) => (String(x.text || '').includes('set a time to swing by') ? { ...x, text: RANGE_DEFAULTS['Leaf cleanup'].sections[0].text } : x));
  if (t && service === 'Leaf cleanup' && JSON.stringify(t.included) === JSON.stringify(['Leaves cleared off your lawn', 'Leaves cleared out of your beds', 'Driveway, walkways & patio blown clean'])) t.included = RANGE_DEFAULTS[service].included;
  if (t) baUrls(t, service);
  if (t && t.hasPhoto) t.photoUrl = `/api/app-state?key=range-page&tplimg=${encodeURIComponent(rangeSlug(service))}&v=${encodeURIComponent(t.photoStamp || '')}`;
  return t;
}
function rangeSections(t, q) {
  if (!t) return { hero: '', top: '', ba: '', extra: '', after: '', revs: [] };
  const e = (x) => escHtml(x);
  const hero = '';
  const ba = `${t.beforeUrl ? `<div class="ba ba-in" style="--p:50%"><img src="${e(t.afterUrl)}" alt="After"><div class="ba-b"><img src="${e(t.beforeUrl)}" alt="Before"></div><span class="ba-l">Before</span><span class="ba-r">${t.baMockup ? 'Mockup' : 'After'}</span><div class="ba-h"></div><input type="range" min="0" max="100" value="50" aria-label="Drag to compare before and after" oninput="this.parentNode.style.setProperty('--p',this.value+'%')"></div><div style="height:18px"></div>` : ''}`;
  const top = t.photoUrl ? `<img class="hero hero-top" src="${e(t.photoUrl)}" alt="${e(t.photoAlt || '')}">` : ''; // page photo goes at the very top
  const multi = (q.options || []).length > 1;
  const one = (q.options || []).length === 1 ? q.options[0].k : q.disposal;
  const incl = [...(t.included || []).filter(Boolean), ...(t.disposal && !multi ? [one === 'curb' ? '🧹 Piled neatly at the curb — ready for city pickup' : one === 'woods' ? '🌲 Blown into the woods — out of sight on your property' : '🚛 Hauled away — off your property, nothing to deal with'] : [])];
  const body = (txt) => {
    const lines = String(txt || '').split('\n');
    if (lines.filter((l) => l.trim()).every((l) => /^\s*\d+[.)]\s/.test(l))) {
      return `<ol class="steps">${lines.filter((l) => l.trim()).map((l) => { const x = l.replace(/^\s*\d+[.)]\s*/, ''); const i = x.search(/\.\s/); return `<li>${i > 0 ? `<b>${e(x.slice(0, i + 1))}</b>${e(x.slice(i + 1))}` : e(x)}</li>`; }).join('')}</ol>`;
    }
    return String(txt || '').split(/\n\s*\n/).filter((x) => x.trim()).map((x) => `<p class="p">${e(x.trim()).replace(/\n/g, '<br>')}</p>`).join('');
  };
  const revs = (t.reviews || []).filter((r) => String(r.text || '').trim());
  const extra = `${incl.length ? `<h2 id="included">What&#8217;s included</h2><ul class="incl">${incl.map((x) => {
    const m = String(x).match(/^(\p{Extended_Pictographic}\uFE0F?)\s*(.*)$/u);
    const [title, ...rest] = (m ? m[2] : String(x)).split(/\s+[—–-]\s+/);
    return `<li${m ? ' class="ic"' : ''}>${m ? `<i>${m[1]}</i>` : ''}<b>${e(title)}</b></li>`; void rest; // titles only: no sub lines
  }).join('')}</ul>` : ''}${(t.sections || []).filter((x) => x.title || x.text).map((x) => `${x.title ? `<h2>${e(x.title)}</h2>` : ''}${body(x.text)}`).join('')}`;
  const b = t.bottom || {};
  const after = b.title || b.text ? `<div class="plan">${b.title ? `<b>${e(b.title)}</b> ` : ''}${e(b.text || '')}${b.linkUrl ? ` <a href="${e(b.linkUrl)}">${e(b.linkText || 'Learn more →')}</a>` : ''}</div>` : '';
  return { hero, top, ba, extra, after, revs };
}
// Live Google rating, review count + newest reviews (Places API, needs GOOGLE_PLACE_ID + GOOGLE_PLACES_API_KEY).
// Cached 6h. Falls back to the last good numbers, then to fixed ones, so the page never breaks.
const gCache = globalThis.__rangeGoogle || (globalThis.__rangeGoogle = { at: 0, data: null });
async function googleReviews() {
  const id = process.env.GOOGLE_PLACE_ID; const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!id || !key) return null;
  if (gCache.data && Date.now() - gCache.at < 6 * 3600e3) return gCache.data;
  try {
    const u = new URL('https://maps.googleapis.com/maps/api/place/details/json');
    u.searchParams.set('place_id', id); u.searchParams.set('fields', 'rating,user_ratings_total,reviews');
    u.searchParams.set('reviews_sort', 'newest'); u.searchParams.set('key', key);
    const d = await (await fetch(u, { signal: AbortSignal.timeout(6000) })).json();
    if (d.status !== 'OK') throw new Error(d.status);
    const r = d.result || {};
    gCache.data = {
      rating: Number(r.rating) || 5, count: Number(r.user_ratings_total) || 0,
      reviews: (r.reviews || []).filter((x) => x.rating === 5 && String(x.text || '').trim().length > 40)
        .map((x) => { const [f, l] = String(x.author_name || '').trim().split(/\s+/); return { name: `${f || ''}${l ? ` ${l[0]}.` : ''}`, text: String(x.text).trim().slice(0, 260) + (String(x.text).trim().length > 260 ? '…' : '') }; }),
    };
    gCache.at = Date.now();
  } catch { gCache.at = Date.now() - 5.5 * 3600e3; /* retry in ~30 min */ }
  return gCache.data;
}
// Trust first (same as the lights estimate page): Google stats + review cards at the top.
function rangeReviews(revs, g) {
  const e = (x) => escHtml(x);
  return `<div class="big"><div><b>${g ? Number(g.rating).toFixed(1) : '5.0'}★</b><span>on Google</span></div><div><b>${g?.count ? g.count : '195+'}</b><span>Google reviews</span></div><div><b>300+</b><span>local homes served</span></div><div><b>$1M</b><span>insured</span></div></div>
  ${revs.length ? `<div class="revs">${revs.map((r) => `<div class="rev"><span class="s">★★★★★</span><p>&#8220;${e(String(r.text).trim())}&#8221;</p><b>${e(r.name || '')}</b></div>`).join('')}</div>` : ''}
  <p class="glink"><a href="https://search.google.com/local/reviews?placeid=ChIJ6ULx_zvnsW4R1iEO631OEXA" target="_blank" rel="noopener">⭐ Read our Google reviews →</a></p>`;
}
async function handleRangePage(req, res) {
  const db = getSupabaseAdmin();
  if (req.query.defaults) return res.json(RANGE_DEFAULTS);
  // Template photo (public).
  if (req.query.tplimg) {
    const which = ['before', 'after'].includes(String(req.query.which)) ? `:${req.query.which}` : '';
    const { data } = await db.from('app_state').select('value').eq('key', `range-tpl-img:${String(req.query.tplimg).slice(0, 60)}${which}`).maybeSingle();
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(String(data?.value?.src || ''));
    if (!m) return res.status(404).end();
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.status(200).send(Buffer.from(m[2], 'base64'));
  }
  // Per-client photo (public): ?qimg=<token>&which=top|before|after → range-img:<token>:<which>
  if (req.query.qimg) {
    const which = ['top', 'before', 'after'].includes(String(req.query.which)) ? String(req.query.which) : '';
    const tk = String(req.query.qimg);
    if (!which || !/^[A-Za-z0-9_-]{20,}$/.test(tk)) return res.status(404).end();
    const { data } = await db.from('app_state').select('value').eq('key', `range-img:${tk}:${which}`).maybeSingle();
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(String(data?.value?.src || ''));
    if (!m) return res.status(404).end();
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.status(200).send(Buffer.from(m[2], 'base64'));
  }
  const token = String(req.query.token || req.body?.token || '');
  // Live preview from the Page templates editor: POST { previewTpl, service } → HTML with the unsaved template.
  const liveTpl = req.method === 'POST' && req.body?.previewTpl && typeof req.body.previewTpl === 'object' ? req.body.previewTpl : null;
  const preview = liveTpl ? String(req.body.service || '').slice(0, 60) : req.method === 'GET' && req.query.preview ? String(req.query.preview).slice(0, 60) : '';
  const row = !preview && /^[A-Za-z0-9_-]{20,}$/.test(token)
    ? (await db.from('app_state').select('key, value, org_id').like('key', 'qual:%').eq('value->>token', token).maybeSingle()).data : null;
  const q = preview ? { client: 'Sample Client', street: '123 Main St', service: preview, low: 150, high: 400, note: req.query.note ? 'Your note to the client shows here.' : '', disposal: 'haul',
    ...(/leaf/i.test(preview) && req.query.opts ? { options: [{ k: 'woods', low: 150, high: 250 }, { k: 'curb', low: 200, high: 300 }, { k: 'haul', low: 250, high: 400 }], dates: [{ label: 'Before Dec 18', off: 0 }, { label: 'Week of Jan 5', off: 50 }] } : {}) } : row?.value;
  if (!q || q.off || !(Number(q.high) > 0)) {
    if (req.method === 'POST') return res.status(404).json({ error: 'Not found' });
    return res.status(404).send('<!doctype html><meta name="viewport" content="width=device-width"><p style="font-family:sans-serif;padding:40px;text-align:center">This link is no longer active.</p>');
  }
  const save = (value) => db.from('app_state').update({ value: { ...value, updatedAt: new Date().toISOString() } }).eq('key', row.key);
  if (req.method === 'POST' && !liveTpl) {
    if (req.body?.view) {
      const ua = String(req.headers['user-agent'] || '');
      if (/bot|crawl|spider|preview|facebookexternalhit|whatsapp|slack|telegram|curl/i.test(ua) || req.body?.me) return res.json({ ok: true });
      const now = new Date().toISOString();
      const v = q.views || {};
      await save({ ...q, views: { count: (v.count || 0) + 1, first: v.first || now, last: now } });
      const { sendPush } = await import('../lib/push.js');
      const { isAgentOn, logAgent } = await import('../lib/agents.js');
      if (await isAgentOn('estimate-alerts')) { logAgent('estimate-alerts', true, `${q.client} opened their estimate`); await sendPush({ title: `👀 ${String(q.client || 'A lead').split(' ')[0]} opened their estimate`, body: `${q.service || 'Estimate'} · $${q.low}–$${q.high}${(v.count || 0) ? ` · opened ${(v.count || 0) + 1}×` : ''}`, url: '/work-leads', tag: `view-${token}` }); }
      return res.json({ ok: true });
    }
    const a = String(req.body?.answer || '');
    if (!['yes', 'high', 'no'].includes(a)) return res.status(400).json({ error: 'Pick an answer' });
    const opt = a === 'yes' ? (q.options || []).find((o) => o.k === String(req.body?.pick || '')) : null;
    const dt = a === 'yes' && Number.isInteger(req.body?.date) ? (q.dates || [])[req.body.date] : null;
    const { error } = await save({ ...q, answer: { a, at: new Date().toISOString(), by: 'client', ...(opt ? { pick: opt.k } : {}), ...(dt ? { date: dt.label, off: dt.off || 0 } : {}) } });
    if (error) return res.status(500).json({ error: 'Could not save. Try again.' });
    {
      const { sendPush } = await import('../lib/push.js');
      const nm = String(q.client || 'A lead').split(' ')[0];
      const off = dt?.off || 0; const lo = (opt?.low ?? q.low) - off; const hi = (opt?.high ?? q.high) - off;
      const what = { yes: `✅ ${nm} said YES${opt ? ` · ${DISPOSAL_SHORT[opt.k]}` : ''}${dt ? ` · ${dt.label}` : ''}: $${lo}–$${hi}`, high: `✏️ ${nm} wants to revise the scope`, no: `✋ ${nm} said not right now` }[a];
      const { isAgentOn, logAgent } = await import('../lib/agents.js');
      if (await isAgentOn('estimate-alerts')) { logAgent('estimate-alerts', true, what); await sendPush({ title: what, body: `${q.service || 'Estimate'}${q.street ? ` · ${String(q.street).split(',')[0]}` : ''}`, url: '/work-leads', tag: `ans-${token}` }); }
    }
    return res.json({ ok: true });
  }
  const money = (n) => `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
  const first = escHtml(String(q.client || '').trim().split(/\s+/)[0]);
  const street = escHtml(String(q.street || '').split(',')[0].trim());
  const service = escHtml(String(q.service || 'project').toLowerCase());
  const note = escHtml(String(q.note || '').trim()).replace(/\n/g, '<br>');
  const answered = q.answer?.a ? `${q.answer.a}${q.answer.pick ? `:${q.answer.pick}` : ''}` : '';
  const opts = (q.options || []).filter((o) => o && o.low > 0);
  const dts = (q.dates || []).filter((d) => d && d.label);
  const choose = opts.length > 1 || dts.length > 0; // client picks (how + when), then one Yes button
  const tok = JSON.stringify(preview ? '' : token);
  let tpl = await rangeTemplate(db, q.service);
  if (liveTpl) {
    tpl = { ...liveTpl };
    baUrls(tpl, q.service);
    if (tpl.hasPhoto) tpl.photoUrl = `/api/app-state?key=range-page&tplimg=${encodeURIComponent(rangeSlug(q.service))}&v=${encodeURIComponent(tpl.photoStamp || '')}`;
  }
  // This client's own photos win over the template's.
  if (q.imgs && q.token) {
    const qu = (w) => `/api/app-state?key=range-page&qimg=${encodeURIComponent(q.token)}&which=${w}&v=${encodeURIComponent(q.imgs[w])}`;
    tpl = { ...(tpl || {}) };
    if (q.imgs.top) tpl.photoUrl = qu('top');
    if (q.imgs.before && q.imgs.after) { tpl.beforeUrl = qu('before'); tpl.afterUrl = qu('after'); tpl.baMockup = false; }
  }
  const { hero, top, ba, extra, after, revs } = rangeSections(tpl, q);
  const heroBg = escHtml(String(tpl?.afterUrl || tpl?.photoUrl || '')); void top;
  // Reviews: newest 5-star Google reviews when the key is set (unless the template pins its own), else the template's.
  const g = await googleReviews();
  const shown = (!tpl?.pinReviews && g?.reviews?.length ? g.reviews : revs).slice(0, 3);
  const reviews = rangeReviews(shown, g);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Your price range · Hey Jude's Lawn Care</title>
<meta property="og:title" content="${first ? `${first}, your price range is ready` : 'Your price range is ready'}"><meta property="og:description" content="Your rough price for your ${service} from Hey Jude's Lawn Care."><meta property="og:image" content="/logo.png">
<meta name="robots" content="noindex"><link rel="icon" href="/favicon.png?v=5">
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@500;600;700;800&display=swap" rel="stylesheet">
<style>
.rh{position:relative;background:var(--bg)}
.rh-bg{position:relative;height:85vw;max-height:520px;background:center top/cover no-repeat}.rh-bg:before{content:"";position:absolute;left:0;right:0;bottom:-1px;height:55%;background:linear-gradient(0deg,var(--bg) 0%,rgba(7,9,15,.85) 30%,rgba(7,9,15,.4) 65%,transparent 100%);z-index:1}
.rh-in{position:relative;max-width:620px;margin:0 auto;padding:0 20px 6px}
.rh-top{position:absolute;left:0;right:0;top:14px;z-index:2;max-width:1180px;margin:0 auto;display:flex;justify-content:space-between;align-items:center;padding:0 16px}
.rh-top img{height:40px;filter:drop-shadow(0 2px 6px rgba(0,0,0,.6))}
.rh-ph{background:rgba(7,9,15,.7);backdrop-filter:blur(6px);border:1px solid var(--line);border-radius:999px;padding:7px 12px;font-size:13px;font-weight:700;text-decoration:none;color:#fff}
.rh h1{text-align:left;margin:6px 0 10px;font-size:clamp(30px,8vw,56px);text-shadow:0 2px 18px rgba(0,0,0,.55)}.rh-lead{text-shadow:0 1px 10px rgba(0,0,0,.6)}
.rh-lead{color:#e6e8ee;font-size:16px;margin:0 0 8px;max-width:520px}
.rh .addr{text-align:left;margin:0 0 16px}
.rh-ctas{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:8px}
.rh-btn,.rh-btn2{display:inline-flex;align-items:center;justify-content:center;border-radius:14px;padding:14px 20px;font-weight:800;text-decoration:none;font-size:16px}
.rh-btn{background:var(--green);color:#0b1a00;box-shadow:0 10px 40px rgba(180,255,0,.25)}.rh-btn2{border:1.5px solid rgba(255,255,255,.25);color:#fff;background:rgba(255,255,255,.04)}
@media (min-width:820px){.rh{min-height:640px;display:flex;align-items:center}.rh-bg{position:absolute;inset:0;height:auto;max-height:none;-webkit-mask-image:none;mask-image:none}.rh-bg:before{display:none}.rh-bg:after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,rgba(7,9,15,.55) 0%,rgba(7,9,15,.15) 55%,transparent 100%),linear-gradient(0deg,var(--bg) 0%,transparent 22%)}.rh-in{max-width:1100px;width:100%;padding:120px 40px 60px}.rh-top{top:24px;padding:0 40px}.rh-top img{height:52px}.rh h1{max-width:760px}}
:root{--bg:#07090f;--card:#111621;--line:rgba(255,255,255,.1);--ink:#f6f3ee;--muted:#a9b0bf;--green:#B4FF00;--gold:#ffcf6b}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 Poppins,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit}
header{padding:20px 16px 6px;text-align:center}header img{height:52px;max-width:80%}
main{max-width:620px;margin:0 auto;padding:14px 20px 110px}
h1{font-size:clamp(28px,7vw,40px);line-height:1.08;letter-spacing:-.02em;margin:10px 0 8px;font-weight:800;color:#fff;text-align:center}
.addr{color:var(--muted);font-size:14px;margin:0 0 26px;text-align:center}
h2{font-size:clamp(24px,6vw,32px);line-height:1.1;letter-spacing:-.02em;margin:46px 0 18px;font-weight:800;color:#fff;text-align:center}
.big{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;text-align:center;margin:4px 0 22px}
.big b{display:block;font-size:clamp(22px,6.5vw,34px);font-weight:900;color:#fff;line-height:1}.big span{display:block;color:var(--muted);font-size:13px;margin-top:4px}
.revs{display:grid;gap:12px}.rev{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:20px}
.rev .s{color:#ffc93c;letter-spacing:2px}.rev p{margin:10px 0 0;font-size:16px;color:#dfe3ea}.rev b{display:block;margin-top:12px;font-size:15px;color:#fff}
.glink{text-align:center;margin:18px 0 0}.glink a,.ghost{display:inline-flex;align-items:center;justify-content:center;border-radius:14px;padding:13px 20px;font-weight:700;font-size:15px;text-decoration:none;background:rgba(255,255,255,.08);color:#fff;border:1.5px solid rgba(255,255,255,.25)}
.ba{position:relative;aspect-ratio:4/3;border-radius:20px;overflow:hidden;border:1px solid var(--line);user-select:none;touch-action:pan-y}
.ba img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;pointer-events:none}
.ba-b{position:absolute;inset:0;clip-path:inset(0 calc(100% - var(--p)) 0 0)}
.ba-h{position:absolute;top:0;bottom:0;left:var(--p);width:3px;margin-left:-1.5px;background:#fff;box-shadow:0 0 12px rgba(0,0,0,.5);pointer-events:none}
.ba-h:after{content:"⇆";position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:40px;height:40px;border-radius:50%;background:#fff;color:#07090f;font-weight:900;display:flex;align-items:center;justify-content:center;font-size:18px}
.ba-l,.ba-r{position:absolute;top:12px;background:rgba(7,9,15,.75);color:#fff;font-size:12px;font-weight:800;padding:5px 10px;border-radius:999px;pointer-events:none}.ba-l{left:12px}.ba-r{right:12px}
.ba input{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:ew-resize;margin:0}
.ba-tip{text-align:center;color:var(--muted);font-size:13px;margin:8px 0 0}.ba-in{border-radius:16px}
.hero{display:block;width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:20px;border:1px solid var(--line);margin:40px 0 0}.hero-top{margin:0 0 22px}
.incl{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:1fr 1fr;gap:12px}.incl li{position:relative;padding:16px 16px 16px 44px;font-size:15px;color:var(--ink);line-height:1.3;background:var(--card);border:1px solid var(--line);border-radius:18px}.incl li:before{content:"✓";position:absolute;left:16px;top:16px;color:var(--green);font-weight:900}.incl li.ic{padding-left:62px}.incl li.ic:before{content:none}.incl li{display:flex;align-items:center;min-height:68px}.incl li i{position:absolute;left:14px;top:50%;margin-top:-18px;width:36px;height:36px;border-radius:12px;background:rgba(180,255,0,.12);display:flex;align-items:center;justify-content:center;font-style:normal;font-size:20px}.incl b{display:block;font-size:16px;font-weight:800;color:#fff}.incl span{display:block;margin-top:4px;color:var(--muted);font-size:14px}
@media (max-width:420px){.incl{grid-template-columns:1fr}}
.p{margin:0 0 12px;color:var(--muted);font-size:16px}
.steps{list-style:none;counter-reset:n;margin:0;padding:0;display:grid;gap:12px}.steps li{counter-increment:n;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px 16px 14px 56px;position:relative;color:var(--muted);font-size:15px}.steps li:before{content:counter(n);position:absolute;left:14px;top:12px;width:30px;height:30px;border-radius:50%;background:var(--green);color:#0b1a00;font-weight:900;display:flex;align-items:center;justify-content:center}.steps b{color:#fff}
.card{background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.02));border:1px solid var(--line);border-radius:22px;padding:24px 18px;text-align:center}
.eyebrow{font-size:12px;font-weight:800;letter-spacing:.2em;text-transform:uppercase;color:var(--gold);margin:0}
.price{font-size:clamp(34px,10vw,52px);font-weight:900;color:#fff;margin:6px 0 6px;letter-spacing:-.01em;white-space:nowrap}
.rough{font-size:13px;color:var(--ink);opacity:.6;margin:0 auto;max-width:400px}
.note{margin:16px 0 0;padding:14px;border-radius:14px;background:rgba(180,255,0,.08);border:1px solid rgba(180,255,0,.25);font-size:15px;text-align:left}
.note b{display:block;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:var(--green);margin-bottom:4px}
.btns{display:grid;gap:10px}
button{font:inherit;cursor:pointer;border-radius:14px;padding:14px 16px;text-align:center;border:1.5px solid rgba(255,255,255,.2);background:rgba(255,255,255,.06);color:#fff}
button b{display:block;font-size:16px}button small{display:block;opacity:.75;font-size:13px;font-weight:600}
button.yes{background:var(--green);border-color:var(--green);color:#0b1a00;padding:17px 16px;box-shadow:0 10px 40px rgba(180,255,0,.3)}button.yes b{font-size:18px}
.no2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.lbl{font-size:11px;font-weight:700;letter-spacing:.18em;text-transform:uppercase;color:var(--muted);margin:18px 0 8px;text-align:left}
.tot{margin:22px 0 4px;padding-top:18px;border-top:1px solid var(--line)}.tot .lbl{text-align:center}
.opt i{width:18px;height:18px;border-radius:50%;border:1.5px solid rgba(255,255,255,.3);flex:none}.opt.sel i{border-color:var(--green);box-shadow:inset 0 0 0 4px #0b0e15;background:var(--green)}
.opt span{flex:1}.opts{display:grid;gap:8px;margin:0}.opt.sel{border-color:rgba(180,255,0,.7);background:rgba(180,255,0,.06)}.opt{width:100%;color:var(--ink);display:flex;justify-content:space-between;align-items:center;gap:12px;background:rgba(255,255,255,.04);border:1px solid var(--line);border-radius:14px;padding:14px 16px;text-align:left}.opt span{font-weight:600;font-size:15px;cursor:pointer}.opt b{font-size:15px;font-weight:700;color:#fff;white-space:nowrap;opacity:.85}.opt{cursor:pointer;padding:13px 16px!important}
button.on{outline:3px solid #fff;outline-offset:2px}button:disabled{opacity:.6}
.done{display:none;margin-top:14px;padding:14px;border-radius:14px;background:rgba(180,255,0,.1);border:1px solid rgba(180,255,0,.3);font-weight:600;text-align:center}
.plan{margin-top:30px;padding:18px;border-radius:18px;background:var(--card);border:1px solid var(--line);font-size:15px;color:var(--muted);text-align:center}.plan b{color:#fff}.plan a{color:var(--green);font-weight:700;display:inline-block;margin-top:6px}
.foot{text-align:center;color:var(--muted);font-size:14px;margin-top:30px}.foot a{color:#fff;font-weight:700}
.sticky{position:fixed;left:0;right:0;bottom:0;background:rgba(7,9,15,.94);backdrop-filter:blur(8px);border-top:1px solid var(--line);padding:12px 16px;display:flex;align-items:center;justify-content:space-between;gap:10px;z-index:5}.sticky span{font-size:14px;font-weight:700}.sticky small{display:block;color:var(--muted);font-weight:500;font-size:12px}.sticky a{background:var(--green);color:#0b1a00;font-weight:800;border-radius:12px;padding:10px 16px;text-decoration:none;white-space:nowrap}
</style></head><body>
<section class="rh">
  ${heroBg ? `<div class="rh-bg" style="background-image:url('${heroBg}')" role="img" aria-label="Your yard, cleaned up"></div>` : ''}
  <div class="rh-top"><img src="/logo.png" alt="Hey Jude's Lawn Care"><a class="rh-ph" href="tel:+18039027447">📞 (803) 902-7447</a></div>
  <div class="rh-in"${heroBg ? '' : ' style="padding-top:84px"'}>
    <h1>${first ? `${first}, here&#8217;s your ${service} estimate.` : `Here&#8217;s your ${service} estimate.`}</h1>
    <div class="rh-ctas" style="margin-top:16px"><a class="rh-btn2" href="#included">What&#8217;s included</a><a class="rh-btn" href="#price">See my rough estimate ↓</a></div>
  </div>
</section>
<main>
  ${reviews}
  ${hero}${extra}
  <h2 id="price">${first ? `${first}, here&#8217;s your rough estimate.` : 'Here&#8217;s your rough estimate.'}</h2>
  <div class="card">
    ${ba}${choose ? `${opts.length > 1 ? `<p class="lbl">Leaves</p><div class="opts">${opts.map((o, i) => `<button type="button" class="opt pick${i === 0 ? ' sel' : ''}" data-k="${o.k}" data-lo="${o.low}" data-hi="${o.high}"><i></i><span>${escHtml(DISPOSAL_SHORT[o.k] || o.k)}</span><b>${money(o.low)}–${money(o.high)}</b></button>`).join('')}</div>` : ''}
    ${dts.length ? `<p class="lbl">When</p><div class="opts">${dts.map((d, i) => `<button type="button" class="opt when${i === 0 ? ' sel' : ''}" data-i="${i}" data-off="${Number(d.off) || 0}"><i></i><span>${escHtml(d.label)}</span><b>${Number(d.off) ? `−${money(d.off)}` : ''}</b></button>`).join('')}</div>` : ''}
    <div class="tot"><p class="lbl" style="margin:0">Your price</p><p class="price" id="total">${money(q.low)} – ${money(q.high)}</p></div>` : `<p class="price">${money(q.low)} – ${money(q.high)}</p>
    <p class="eyebrow" style="margin:0 0 10px">Your price range</p>`}
    <p class="rough">No visit needed. Final price lands in this range after the job.</p>
    ${note ? `<div class="note"><b>A note from Jude</b>${note}</div>` : ''}
    <div class="btns" style="margin-top:22px">
      ${choose ? `<button class="yes" data-a="yes"><b>Accept</b><small id="picksum">20% deposit holds your spot</small></button>` : `<button class="yes" data-a="yes"><b>Accept</b><small>20% deposit holds your spot</small></button>`}
      <div class="no2">
        <button data-a="high"><b>Revise scope</b></button>
        <button data-a="no"><b>Decline</b></button>
      </div>
    </div>
    <div class="done" id="done"></div>
  </div>${after}
  <p class="foot">Questions? Text Jude at <a href="sms:+18039027447">(803) 902-7447</a></p>
</main>
<div class="sticky" id="sticky"><span>Your rough price is ready<small>Based on your photos · scroll down to see it</small></span><a href="#price">See it ↓</a></div>
<script>
var T=${tok},MSG={yes:"Thanks! Jude will text you the 20% deposit link to lock in your spot.",high:"Got it! Jude will text you to adjust the scope.",no:"No problem, thanks for letting us know. We won't keep following up."};
function show(v){var a=String(v||'').split(':')[0],p=String(v||'').split(':')[1]||'';document.querySelectorAll('button[data-a]').forEach(function(b){b.classList.toggle('on',b.dataset.a===a&&(!b.dataset.pick||b.dataset.pick===p))});var d=document.getElementById('done');d.textContent=MSG[a]||'';d.style.display=a?'block':'none'}
show(${JSON.stringify(answered)});
document.querySelectorAll('.ba').forEach(function(ba){var inp=ba.querySelector('input'),stop=false,t0=null;function end(){stop=true}['pointerdown','touchstart','input'].forEach(function(ev){inp.addEventListener(ev,end,{passive:true})});function tick(t){if(stop)return;if(t0==null)t0=t;var p=50+50*Math.sin((t-t0)/900);ba.style.setProperty('--p',p+'%');inp.value=p;requestAnimationFrame(tick)}requestAnimationFrame(tick)});
(function(){var st=document.getElementById('sticky'),pr=document.getElementById('price');function f(){st.style.display=pr.getBoundingClientRect().top<innerHeight-40?'none':'flex'}addEventListener('scroll',f,{passive:true});addEventListener('resize',f);f()})();
var me=/[?&]me=1/.test(location.search);try{if(localStorage.getItem('hub-me')==='1')me=true;if(me)localStorage.setItem('hub-me','1')}catch(e){}
fetch(location.pathname.indexOf('/range/')===0?'/api/app-state?key=range-page&token='+encodeURIComponent(T):location.href,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({view:1,me:me})}).catch(function(){});
var CH=${JSON.stringify({ choose, name: String(q.client || '').trim().split(/\s+/)[0] || 'me', street: q.street ? String(q.street).split(',')[0].trim() : '', svc: String(q.service || 'project').toLowerCase(), lo: q.low, hi: q.high, short: DISPOSAL_SHORT, dates: dts }).replace(/</g, '\u003c')};
function $m(n){return '$'+Math.round(n).toLocaleString('en-US')}
function cur(){var p=document.querySelector('.opt.pick.sel'),w=document.querySelector('.opt.when.sel'),off=w?+w.dataset.off:0,lo=p?+p.dataset.lo:CH.lo,hi=p?+p.dataset.hi:CH.hi;return{k:p?p.dataset.k:'',i:w?+w.dataset.i:-1,lo:lo-off,hi:hi-off}}
function upd(){var c=cur(),t=document.getElementById('total');if(t)t.textContent=$m(c.lo)+' – '+$m(c.hi);var s=document.getElementById('picksum');if(s)s.textContent=[c.k?CH.short[c.k]:'',c.i>=0?CH.dates[c.i].label:''].filter(Boolean).join(' · ')+' · 20% deposit holds your spot'}
document.querySelectorAll('.opt.pick,.opt.when').forEach(function(b){b.onclick=function(){var g=b.classList.contains('pick')?'.opt.pick':'.opt.when';document.querySelectorAll(g).forEach(function(x){x.classList.remove('sel')});b.classList.add('sel');upd()}});upd();
var PICK=${JSON.stringify(Object.fromEntries(opts.map((o) => [o.k, `Hi Jude, it's ${String(q.client || '').trim().split(/\s+/)[0] || 'me'}. I'd like the ${DISPOSAL_SHORT[o.k].toLowerCase()} option (${money(o.low)}–${money(o.high)}) for my leaf cleanup${q.street ? ` at ${String(q.street).split(',')[0].trim()}` : ''}. What's the next step?`]))).replace(/</g, '\u003c')};
var TXT={yes:${JSON.stringify(`Hi Jude, it's ${String(q.client || '').trim().split(/\s+/)[0] || 'me'}. The ${money(q.low)}–${money(q.high)} range for my ${String(q.service || 'project').toLowerCase()}${q.street ? ` at ${String(q.street).split(',')[0].trim()}` : ''} works for me. I'd like to get on the schedule.`).replace(/</g, '\\u003c')},high:${JSON.stringify(`Hi Jude, it's ${String(q.client || '').trim().split(/\s+/)[0] || 'me'}. The range for my ${String(q.service || 'project').toLowerCase()} is a bit more than I wanted. Can we adjust what's included to bring it down?`).replace(/</g, '\\u003c')},no:${JSON.stringify(`Hi Jude, it's ${String(q.client || '').trim().split(/\s+/)[0] || 'me'}. Not right now on the ${String(q.service || 'project').toLowerCase()}, but thanks for the estimate.`).replace(/</g, '\\u003c')}};
document.querySelectorAll('button[data-a]').forEach(function(b){b.onclick=function(){var a=b.dataset.a,c=CH.choose&&a==='yes'?cur():null,pk=c?c.k:'',msg=TXT[a];
if(c){msg="Hi Jude, it's "+CH.name+". I'd like to book my "+CH.svc+(CH.street?' at '+CH.street:'')+": "+[pk?CH.short[pk].toLowerCase():'',c.i>=0?CH.dates[c.i].label:''].filter(Boolean).join(', ')+" ("+$m(c.lo)+"–"+$m(c.hi)+"). Send me the deposit link to get on the schedule."}
if(msg){if(T){fetch('/api/app-state?key=range-page&token='+encodeURIComponent(T),{method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify(c?{answer:a,pick:pk,date:c.i>=0?c.i:null}:{answer:a})}).catch(function(){})}show(pk?a+':'+pk:a);location.href='sms:+18039027447'+(/iPhone|iPad|Mac/.test(navigator.userAgent)?'&':'?')+'body='+encodeURIComponent(msg);return}
if(!T){show(a);return}b.disabled=true;
fetch('/api/app-state?key=range-page&token='+encodeURIComponent(T),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({answer:a})}).then(function(r){if(!r.ok)throw 0;show(a)}).catch(function(){alert('Could not save. Please try again or text Jude.')}).finally(function(){b.disabled=false})}});
</script></body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).send(html);
}

// Step-card styles of the exact-price quote page (also used by the bushes-only quote).
const LQ_STEP_CSS = `    #quote .hje-yrs{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:12px 0 6px}
    #quote .hje-yrs button{display:flex;flex-direction:column;align-items:center;gap:2px;padding:10px 6px;border-radius:14px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.04);color:#f6f3ee;cursor:pointer;font-family:Poppins,system-ui,sans-serif}
    #quote .hje-yrs button b{font-size:14px}
    #quote .hje-yrs button em{font-style:normal;font-size:11px;font-weight:800;color:#5fe03a}
    #quote .hje-yrs button .hje-yp{font-size:12px;opacity:.75}
    #quote .hje-pick{font-size:12px!important;font-weight:700;letter-spacing:.06em;text-transform:uppercase;opacity:.6;margin:14px 0 0!important;text-align:center}
    #quote .hje-yrs button{position:relative;padding-top:30px!important}
    #quote .hje-radio{position:absolute;top:9px;left:50%;margin-left:-8px;width:16px;height:16px;border-radius:50%;border:2px solid rgba(255,255,255,.45)}
    #quote .hje-yrs button.on .hje-radio{border-color:#5fe03a;background:#5fe03a;box-shadow:inset 0 0 0 3px #10140f}
    #quote .hje-yrs button.on{border-color:#5fe03a;background:rgba(95,224,58,.12);box-shadow:0 0 0 1px #5fe03a inset}
    #quote .hje-adds{display:flex;flex-direction:column;gap:8px;max-width:480px;margin:0 auto 6px;text-align:left}
    #quote .hje-adds label{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;border:1px solid rgba(255,255,255,.12);cursor:pointer}
    #quote .hje-adds input{width:20px;height:20px;accent-color:#5fe03a;flex:none}
    #quote .hje-adds img{width:56px;height:56px;object-fit:cover;border-radius:10px;flex:none;background:#fff}
    #quote .hje-adds span{flex:1;display:flex;flex-direction:column;font-size:14px;line-height:1.25}
    #quote .hje-adds small{font-size:12px;opacity:.65}
    #quote .hje-adds i{font-style:normal;font-weight:800;font-size:14px;white-space:nowrap}
    #quote .hje-gifts{margin:10px auto 0;max-width:480px}
    #quote .hje-gifts p{margin:4px 0!important;font-size:14px;font-weight:700;color:#ffcf6b}
    #quote .hje-when{margin:22px auto 4px;max-width:460px;padding-top:18px;border-top:1px solid rgba(255,255,255,.1)}
    #quote .hje-when .hje-eyebrow{margin:0 0 10px!important}
    #quote .hje-dates{list-style:none;padding:0;margin:0!important;display:flex;align-items:stretch;justify-content:center;gap:8px}
    #quote .hje-dates li{flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;padding:12px 8px;border-radius:14px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1)}
    #quote .hje-dates li.hje-arrow{flex:none;background:none;border:0;padding:0;justify-content:center;font-size:18px;opacity:.5}
    #quote .hje-dates em{font-style:normal;font-size:20px;line-height:1}
    #quote .hje-dates b{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;opacity:.65;margin-top:4px}
    #quote .hje-dates span{font-size:17px;font-weight:800;color:#f6f3ee}
    #quote .hje-lqcard .hje-trust{margin-top:16px!important}
    #quote .hje-hold{margin:10px auto 0!important;font-size:12.5px!important;line-height:1.45;color:#f6f3ee;opacity:.65;text-align:center}
    #quote .hje-hold b{color:#ffcf6b}
    #quote .hje-lqsub{margin:2px auto 0!important;text-align:center!important;max-width:380px}
    #quote .hje-lqsec{margin:22px 0 0;padding-top:20px;border-top:1px solid rgba(255,255,255,.1)}
    #quote .hje-lqsec h3{font-weight:900;font-size:20px;margin:0 0 4px!important;color:#f6f3ee}
    #quote .hje-lqsec>p{font-size:13px!important;opacity:.7;margin:0 0 12px!important}
    #quote .hje-plan{display:grid;grid-template-columns:1fr 1fr;gap:10px}
    #quote .hje-lqcard{padding:22px 16px!important}
    #quote .hje-loading{display:flex;flex-direction:column;align-items:center;gap:6px;padding:40px 10px}
    #quote .hje-loading b{font-size:17px}
    #quote .hje-loading small{font-size:13px;opacity:.65}
    #quote .hje-spin{width:34px;height:34px;border-radius:50%;border:3px solid rgba(255,255,255,.15);border-top-color:#5fe03a;animation:hjespin .8s linear infinite}
    @keyframes hjespin{to{transform:rotate(360deg)}}
    #quote .hje-step{display:none!important}
    #quote .hje-step.on{display:block!important}
    #quote .hje-bonus{display:grid;gap:8px;max-width:620px;margin:0 auto 14px;text-align:left}
    #quote .hje-bonus div{padding:12px 14px;border-radius:14px;background:linear-gradient(135deg,rgba(255,207,107,.16),rgba(255,207,107,.04));border:1px solid rgba(255,207,107,.45)}
    #quote .hje-btag{display:inline-block;font-size:10px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;color:#111;background:#ffcf6b;border-radius:999px;padding:2px 8px;margin-bottom:6px}
    #quote .hje-bonus b{display:block;font-size:16px;color:#fff}
    #quote .hje-bonus small{display:block;font-size:12.5px;opacity:.75;margin-top:2px;line-height:1.4}
    #quote .hje-incl-big{grid-template-columns:1fr 1fr!important;max-width:620px!important;gap:12px!important}
    #quote .hje-incl-big li{display:flex;gap:10px;align-items:flex-start;padding:12px!important;border-radius:14px;background:rgba(255,255,255,.05);text-align:left}
    #quote .hje-incl-big li::before{display:none!important}
    #quote .hje-incl-big li>span{font-size:22px;line-height:1}
    #quote .hje-incl-big b{display:block;font-size:15px}
    #quote .hje-incl-big small{display:block;font-size:12px;font-weight:500;opacity:.7;margin-top:2px;line-height:1.35}
    @media (max-width:520px){#quote .hje-incl-big{grid-template-columns:1fr!important;max-width:none!important}}
    #quote .hje-stepbar{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;max-width:760px;margin:0 auto 14px}
    #quote .hje-stepbar button{display:flex;align-items:center;justify-content:center;gap:5px;padding:9px 2px;white-space:nowrap;border-radius:999px;border:1px solid rgba(255,255,255,.15);background:transparent;color:#f6f3ee;opacity:.6;font:700 13px Poppins,system-ui,sans-serif;cursor:pointer}
    #quote .hje-stepbar i{font-style:normal;width:20px;height:20px;border-radius:50%;display:grid;place-items:center;background:rgba(255,255,255,.15);font-size:11px}
    #quote .hje-stepbar button.on{opacity:1;border-color:#5fe03a;background:rgba(95,224,58,.12)}
    #quote .hje-stepbar button.on i{background:#5fe03a;color:#111}
    #quote .hje-stepbar button.done{opacity:.9}
    #quote .hje-stepbar button.locked{opacity:.3;cursor:not-allowed}
    @media (max-width:520px){#quote .hje-stepbar{gap:4px}#quote .hje-stepbar button{font-size:11px;gap:3px;padding:8px 1px}#quote .hje-stepbar i{width:17px;height:17px;font-size:10px}}
    #quote .hje-next{display:block;width:100%;margin:20px 0 0!important;padding:15px!important;border:0;cursor:pointer;font-size:17px}
    #quote .hje-terms{list-style:none;padding:0;margin:18px auto 0!important;max-width:460px;text-align:left;display:flex;flex-direction:column;gap:8px;padding-top:18px;border-top:1px solid rgba(255,255,255,.1)}
    #quote .hje-terms li{font-size:13.5px;line-height:1.45;color:#f6f3ee;opacity:.9}
    #quote .hje-terms b{color:#fff}
    #quote .hje-lqcard[hidden]{display:none}
    #quote .hje-lqh{font-weight:900;font-size:26px;line-height:1.15;margin:0 0 6px!important;color:#f6f3ee;text-align:center}
    #quote #hje-lqplan>div>p{font-size:13px!important;opacity:.7;margin:0 0 10px!important}
    #quote .hje-key{display:flex;flex-wrap:wrap;justify-content:center;gap:6px 16px;margin:2px 0 14px!important;font-size:13px;font-weight:700;color:#f6f3ee}
    #quote .hje-key span{display:flex;align-items:center;gap:6px}
    #quote .hje-key .k-solid{width:26px;height:4px;border-radius:2px;background:#ffcf6b;box-shadow:0 0 0 1px rgba(0,0,0,.6)}
    #quote .hje-key .k-dot{width:26px;border-top:4px dotted #fff}
    #quote .hje-key small{display:block;font-weight:500;font-size:11px;opacity:.65}
    #quote .hje-key i{display:inline-block;width:24px;height:0;vertical-align:middle;margin-right:4px;border-radius:2px}
    #quote .hje-key b{font-weight:800}
    #quote .hje-plan figure{position:relative;margin:0;border-radius:12px;overflow:hidden;background:#000;cursor:zoom-in}
    #quote .hje-plan img{width:100%;display:block}
    #quote .hje-plan svg{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
    #quote .hje-plan figcaption{position:absolute;left:8px;bottom:8px;background:rgba(0,0,0,.65);color:#fff;font:700 11px Poppins,system-ui,sans-serif;padding:3px 8px;border-radius:999px}
    @media (max-width:520px){#quote .hje-plan{grid-template-columns:1fr}}
    #quote .hje-sl{position:relative;border-radius:14px;overflow:hidden;background:#000;touch-action:pan-y;user-select:none;margin-bottom:10px}
    #quote .hje-sl img{display:block;width:100%;pointer-events:none}
    #quote .hje-pause{position:absolute;right:10px;bottom:10px;z-index:3;padding:6px 12px;border-radius:999px;border:0;background:rgba(0,0,0,.65);color:#fff;font:700 12px Poppins,system-ui,sans-serif;cursor:pointer}
    #quote .hje-sl .a{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;clip-path:inset(0 0 0 var(--p,50%))}
    #quote .hje-sl .bar{position:absolute;top:0;bottom:0;left:var(--p,50%);width:3px;margin-left:-1.5px;background:#fff;box-shadow:0 0 8px rgba(0,0,0,.6)}
    #quote .hje-sl .bar::after{content:'⟷';position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:36px;height:36px;border-radius:50%;background:#fff;color:#111;display:grid;place-items:center;font:700 16px system-ui}
    #quote .hje-sl span{position:absolute;top:10px;background:rgba(0,0,0,.65);color:#fff;font:700 11px Poppins,system-ui,sans-serif;padding:3px 8px;border-radius:999px}
    #quote .hje-mats{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;text-align:left}
    #quote .hje-mats div{display:flex;align-items:center;gap:8px;padding:8px;border-radius:12px;background:rgba(255,255,255,.05);font-size:12px;line-height:1.25}
    #quote .hje-mats img{width:38px;height:38px;object-fit:contain;border-radius:8px;background:#fff;flex:none}
    #quote .hje-mats b{display:block;font-size:12px}
    #quote .hje-mats small{opacity:.65}
`;

async function handleEstimatePage(req, res) {
  const token = String(req.query.token || '');
  const db = getSupabaseAdmin();
  const okTok = /^[A-Za-z0-9_-]{20,}$/.test(token);
  const row = okTok
    ? (await db.from('app_state').select('key, value, updated_at').like('key', 'le-meta:%').eq('value->>token', token).maybeSingle()).data : null;
  // Same page for a REAL quote (Quoter → Present → "Exact-price page"): exact prices, 1/2/3-year pick, add-ons; Accept drafts the Jobber quote.
  const lq = !row && okTok
    ? (await db.from('app_state').select('key, value, updated_at').like('key', 'lq-meta:%').eq('value->>presentToken', token).maybeSingle()).data : null;
  let lqInfo = null;
  let loIncl = ''; // the rough-estimate page's own "All of this is included" section (takes Meet Jude's place)
  if (lq) {
    const lqId = lq.key.slice('lq-meta:'.length);
    const [{ data: baR }, { data: pv }, { data: st }] = await Promise.all([
      db.from('app_state').select('value').eq('key', `lq-ba:${lqId}`).maybeSingle(),
      db.from('app_state').select('a:value->previews->0->>id, b:value->previews->1->>id, c:value->previews->2->>id').eq('key', `lq-data:${lqId}`).maybeSingle(),
      db.from('app_state').select('updated_at').eq('key', `lq-data:${lqId}`).maybeSingle(),
    ]);
    const { data: jq } = await db.from('app_state').select('value').eq('key', `lq-jq:${lqId}`).maybeSingle();
    lqInfo = { id: lqId, q: lq.value, parts: lqPriceParts(lq.value, baR?.value), previews: [pv?.a, pv?.b, pv?.c].filter((x) => x != null).length, stamp: String(st?.updated_at || ''), accepted: !!jq?.value?.quoteId };
  }
  // Bushes-only quote (Hub → Bushes quote → Present): same page, their per-bush picker as the quote section.
  const bq = !row && !lqInfo && okTok
    ? (await db.from('app_state').select('key, value').like('key', 'bq-meta:%').eq('value->>token', token).maybeSingle()).data : null;
  // Good / Better / Best options from the lights text bot (lib/lightsOptions.js): same page, their 3 pictures to pick from.
  const lo = !row && !lqInfo && !bq && okTok
    ? (await db.from('app_state').select('key, value').like('key', 'lo:%').eq('value->>token', token).maybeSingle()).data : null;
  const loLead = lo ? (await db.from('app_state').select('value').eq('key', `lights-live:${lo.key.slice(3)}`).maybeSingle()).data?.value?.lead || lo.value.lead || {} : null; // lo.value.lead = name + street saved by the Desk connector for leads the bot never texted
  if (bq?.value?.off) return res.status(404).send('<!doctype html><meta name="viewport" content="width=device-width"><p style="font-family:sans-serif;padding:40px;text-align:center">This link is no longer active.</p>');
  if ((!row || row.value?.off) && !lqInfo && !bq && !(lo && lo.value.status === 'ready')) return res.status(404).send('<!doctype html><meta name="viewport" content="width=device-width"><p style="font-family:sans-serif;padding:40px;text-align:center">This link is no longer active.</p>');
  const e = row ? row.value : lo ? { client: loLead.first || '', address: loLead.houseAddr || '', has: {}, lines: [] } : bq ? { client: bq.value.client || '', address: '', has: {}, lines: [] } : { client: lqInfo.q.client || lqInfo.q.clientInfo?.name || '', address: lqInfo.q.clientInfo?.address || '', has: {}, lines: [] };
  if (!lightsPageCache.html || Date.now() - lightsPageCache.at > 10 * 60e3) {
    const r = await fetch(`${SITE}/lights/`).catch(() => null);
    const page = r?.ok ? await r.text() : '';
    if (page.includes('id="quote"')) lightsPageCache = { at: Date.now(), html: page };
  }
  let html = lightsPageCache.html;
  if (!html) return res.status(502).send('Could not load the page. Try again in a minute.');

  const tok = encodeURIComponent(token);
  const v = encodeURIComponent(String(e.imgStamp || row?.updated_at || ''));
  const img = (k) => (e.has?.[k] ? `/api/app-state?key=lights-estimate&amp;token=${tok}&amp;img=${k}&amp;v=${v}` : '');
  const traced = (Array.isArray(e.lines) ? e.lines : []).filter((l) => Array.isArray(l.points) && l.points.length > 1);
  const linesSvg = traced.length ? `<svg class="hje-lines" viewBox="0 0 1000 1000" preserveAspectRatio="none">${traced.map((l) => `<polyline points="${l.points.map((q) => `${Number(q.x) || 0},${Number(q.y) || 0}`).join(' ')}" />`).join('')}</svg>` : '';
  const mock = img('after') ? 'after' : img('warm') ? 'warm' : img('multi') ? 'multi' : '';
  const looks = mock ? [[mock, 'Mockup of your house']] : [['photo', 'Your roofline']].filter(([k]) => img(k)); // mockup when there is one, else their photo with the lines
  const lqImg = (k) => `/api/app-state?key=lights-present&amp;token=${tok}&amp;img=${encodeURIComponent(k)}&amp;v=${encodeURIComponent(lqInfo?.stamp || '')}`;
  const bqHero = (() => { // their biggest bush, densest look
    if (!bq) return '';
    const v = bq.value; const has = new Set(v.imgs || []); const sp = [...(v.options || [])].sort((a, b) => a.spacing - b.spacing).map((o) => o.spacing);
    for (const s of sp) for (let bi = 0; bi < (v.bushes || []).length; bi++) if (has.has(`${bi}:${s}`)) return `/api/app-state?key=bush-present&amp;token=${encodeURIComponent(token)}&amp;img=${bi}:${s}&amp;v=${encodeURIComponent(v.stamp || '')}`;
    return '';
  })();
  const loImg = (k) => `/api/quo?action=lightsbot-options&amp;token=${tok}&amp;img=${k}&amp;v=${encodeURIComponent(lo?.value?.imgStamp || '')}`;
  const heroImg = lo ? loImg('mock') : bq ? bqHero : lqInfo ? lqImg(lqInfo.previews ? 'prev:0' : 'side:0') : img('after') || img('warm') || img('multi') || img('photo'); // mockup across the top when there is one
  const first = escHtml(String(e.client || '').trim().split(/\s+/)[0]);
  const street = escHtml(String(e.address || '').split(',')[0].trim());
  const money = (n) => `$${(Number(n) || 0).toLocaleString('en-US', Number.isInteger(Math.round((Number(n) || 0) * 100) / 100) ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; // cents only when there are some
  // Before/after slider (night photo → same photo with lights): slides back and forth by itself; drag to take over.
  const ba = img('before') && (img('after') || img('warm') || img('multi'));
  const baHtml = ba ? `<div class="hje-ba" aria-label="Before and after">
          <img src="${img('before')}" alt="Your house tonight">
          <div class="hje-ba-top"><img src="${img('after') || img('warm') || img('multi')}" alt="Your house with our lights"></div>
          <div class="hje-ba-bar"><span>‹ ›</span></div>
          <b class="hje-ba-l">Before</b><b class="hje-ba-r">After</b>
        </div>
        <style>
          .hje-ba{position:relative;border-radius:16px;overflow:hidden;line-height:0;touch-action:pan-y;user-select:none;cursor:ew-resize;--p:50%}
          .hje-ba>img{width:100%;display:block}
          .hje-ba-top{position:absolute;inset:0;clip-path:inset(0 0 0 var(--p))}
          .hje-ba-top img{width:100%;height:100%;object-fit:cover;display:block}
          .hje-ba-bar{position:absolute;top:0;bottom:0;left:var(--p);width:3px;margin-left:-1.5px;background:#fff;box-shadow:0 0 8px rgba(0,0,0,.5)}
          .hje-ba-bar span{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:38px;height:38px;border-radius:50%;background:#fff;color:#07090f;font:800 14px/38px Poppins,system-ui,sans-serif;text-align:center}
          .hje-ba-l,.hje-ba-r{position:absolute;top:10px;padding:5px 10px;border-radius:999px;background:rgba(0,0,0,.6);color:#fff;font:700 12px/1.2 Poppins,system-ui,sans-serif}
          .hje-ba-l{left:10px}.hje-ba-r{right:10px}
        </style>
        <script>(function(){var el=document.currentScript.previousElementSibling.previousElementSibling;if(!el||!el.classList.contains('hje-ba'))return;var t0=performance.now(),auto=true;
          function set(p){el.style.setProperty('--p',p+'%')}
          function tick(t){if(!auto)return;var k=((t-t0)/2200)%2;var x=k<1?k:2-k;x=x*x*(3-2*x);set(8+x*84);requestAnimationFrame(tick)}requestAnimationFrame(tick);
          function at(e){var r=el.getBoundingClientRect();var cx=(e.touches?e.touches[0].clientX:e.clientX);set(Math.max(0,Math.min(100,(cx-r.left)/r.width*100)))}
          var down=false;el.addEventListener('pointerdown',function(e){auto=false;down=true;at(e)});window.addEventListener('pointermove',function(e){if(down)at(e)});window.addEventListener('pointerup',function(){down=false});
        })();</script>` : '';
  const pics = looks.length ? `<div class="hje-pic">${looks.map(([k, label], i) => `<figure data-look="${k}"${i ? ' hidden' : ''}><img src="${img(k)}" alt="${label}">${k === 'photo' ? linesSvg : ''}</figure>`).join('')}</div>
        ${looks.length > 1 ? `<div class="hje-tabs">${looks.map(([k, label], i) => `<button type="button" data-look="${k}"${i ? '' : ' class="on"'}>${label}</button>`).join('')}</div>` : ''}
        ${mock ? '' : '<p class="hje-small">Here&#8217;s your house and what this estimate is based on: the lit rooflines are traced in gold.</p>'}` : '';
  // Bottom bar: no price up top (it's the payoff at the end) — just point them to it.
  const sticky = `<div class="hje-sticky" hidden><div><b>Your rough estimate is ready</b><span>Based on a photo of your house · scroll down to see it</span></div><button type="button" class="btn btn-go hje-yes2">See it ↓</button></div>`;
  const smsTo = '+18039027447'; // Biz # in Quo
  const smsYes = `Hi Jude, it's ${String(e.client || '').trim().split(/\s+/)[0] || 'me'}${e.address ? ` at ${String(e.address).split(',')[0].trim()}` : ''}. I'd like to schedule my free design consultation 🎄`;
  const smsNo = `Hi Jude, it's ${String(e.client || '').trim().split(/\s+/)[0] || 'me'}. I saw my rough estimate, thanks! I'm not interested right now, so no need to follow up.`;
  const smsRevise = `Hi Jude, it's ${String(e.client || '').trim().split(/\s+/)[0] || 'me'}. I'd like to revise my estimate: `;
  const sms = (body) => `sms:${smsTo}?&body=${encodeURIComponent(body)}`;
  let section = `<section class="final" id="quote">
    <div class="wrap">
      <div class="sec-head rv">
        <h2>${first ? `${first}, here&#8217;s your mockup and rough estimate.` : 'Here&#8217;s your mockup and rough estimate.'}</h2>
      </div>
      <div class="box rv"><div class="box-in hje">
        <div class="hje-range">
          <div class="hje-card hje-main">
            ${street ? `<p class="hje-addr">📍 ${street}</p>` : ''}
            ${ba ? baHtml : pics}
            <p class="hje-eyebrow" style="margin-top:18px!important">Your rough estimate</p>
            <p class="hje-price">${money(e.low)} – ${money(e.high)}</p>
            ${e.noDorm?.low ? `<p class="hje-nodorm">Want to skip the dormers? <b>${money(e.noDorm.low)} – ${money(e.noDorm.high)}</b> without them</p>` : ''}
            <p class="hje-rough">From a photo, not an exact quote, so it could be off. It all comes down to exact measurements: at your free consultation we measure your roof and plan your exact design and price to the foot.</p>
            <div class="hje-3y"><div class="hje-3y-row"><span class="hje-3y-l">3-year plan <em>Save 10%</em></span><span class="hje-3y-p">${money(Math.round(e.low * 90) / 100)} – ${money(Math.round(e.high * 90) / 100)}<small>/season</small></span></div><p class="hje-3y-n">Price locked 3 Christmases. Cancel early? Just pay back the discount you&#8217;ve used.</p></div>
            <p class="hje-card-h hje-sub">Everything included</p>
            <ul class="hje-incl">${['Commercial-grade lights', 'Full plan before you buy', 'Install', 'Maintenance', 'Jan. takedown guarantee', 'Storage', 'Hidden, color-matched wire', 'Fully insured ($1M)'].map((t) => `<li>${t}</li>`).join('')}</ul>
            <p class="hje-trust"><span class="hje-stars">★★★★★</span> <b>5.0</b> · 195 Google reviews</p>
            <p class="hje-after">Ready for the next step? At your free design consultation we bring light samples, measure your roof, show you a detailed plan and mockup, talk through anything else you&#8217;d like lit (if you want it) and go over your exact price.</p>
            <div class="hje-choice">
              <a class="btn btn-go hje-yes" href="${sms(smsYes)}"><span>✅ Accept</span><small>Schedule consultation to get my exact price</small></a>
              <div class="hje-choice2">
                <a class="hje-no" href="${sms(smsRevise)}"><span>Revise scope</span><small>Add or remove areas to change the price</small></a>
                <a class="hje-no" href="${sms(smsNo)}"><span>Decline</span><small>Opt out · no follow-up messages</small></a>
              </div>
            </div>
            <p class="hje-small" style="margin-top:10px">Each button opens a text to Jude, already written. Just hit send.</p>
          </div>
          
        </div>
      </div></div>
    </div>
  </section>
  <style>
    #quote .box,#quote .box-in{background:transparent!important;box-shadow:none!important;border:0!important;padding:0!important}
    .hje{display:flex;flex-direction:column;gap:14px;text-align:center;color:#f6f3ee}
    .hje-pic img{box-shadow:0 10px 40px rgba(0,0,0,.5)}
    .hje-pic img{width:100%;display:block;border-radius:14px}
    .hje-pic figure{position:relative;margin:0}
    #quote .hje-nodorm{color:#f6f3ee;opacity:.85;font-size:14px;line-height:1.4;margin:-4px auto 10px!important;text-align:center}
    #quote .hje-nodorm b{color:#fff;font-weight:800}
    #quote .hje-rough{display:block;background:none;border:0;color:#f6f3ee;opacity:.6;font-weight:500;font-size:12.5px;line-height:1.45;max-width:380px;padding:0;margin:0 auto!important}
    #quote .hje-incl li::before{content:'✓'!important;display:block!important;position:absolute;left:0;top:0;color:#00DF00;font-weight:900;background:none!important;width:auto!important;height:auto!important}
    #quote .hje-incl li::after{display:none!important}
    .hje-card{background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.1);border-radius:20px;padding:22px 18px;margin:0 auto 14px;max-width:560px;text-align:center}
    .hje-card.hje-main{padding:12px 12px 22px;max-width:760px}
    .hje-main .hje-pic img{border-radius:14px}
    #quote .hje-addr{font-size:15px!important;font-weight:600;color:#f6f3ee;opacity:.85;margin:4px 0 12px!important;text-align:center}
    .hje-main .hje-small{margin:10px 6px 0!important}
    .hje-card-next{border:2px solid rgba(0,223,0,.45);background:linear-gradient(180deg,rgba(0,223,0,.08),rgba(0,223,0,.02))}
    #quote .hje-card-h{font-weight:900;font-size:22px;line-height:1.2;margin:0 0 16px!important;text-align:center!important;color:#f6f3ee}
    #quote .hje-card .hje-price{margin:6px 0 2px!important;line-height:1.1!important}
    #quote .hje-card .hje-rough{margin:0!important}
    #quote .hje-card-h.hje-sub{font-size:18px;margin:22px 0 12px!important;padding-top:20px;border-top:1px solid rgba(255,255,255,.1)}
    #quote .hje-incl{list-style:none;padding:0;margin:0 auto 14px!important;display:grid;grid-template-columns:1fr 1fr;gap:10px 16px;text-align:left}
    #quote .hje-incl li{position:relative;padding-left:24px;font-size:15px;font-weight:600;color:#f6f3ee;line-height:1.3}
    @media (max-width:520px){#quote .hje-incl{gap:8px 10px}#quote .hje-incl li{font-size:13px;padding-left:20px}.hje-steps{grid-template-columns:1fr!important}}
    .hje-stars{color:#FACC15;letter-spacing:1px}
    #quote .hje-trust{font-size:13px;opacity:.8;margin:0!important;text-align:center!important;color:#f6f3ee}
    #quote .hje-card .hje-yes{margin-top:20px!important}
    #quote .hje-after{font-size:13px!important;opacity:.75;margin:18px auto 0!important;padding-top:18px;border-top:1px solid rgba(255,255,255,.1);max-width:420px!important;text-align:center!important;line-height:1.5;color:#f6f3ee}
    .hje-steps{display:grid;grid-template-columns:1fr 1fr;gap:8px}
    .hje-steps div{display:flex;align-items:center;gap:10px;background:rgba(0,0,0,.25);border-radius:12px;padding:12px;text-align:left;font-size:15px;font-weight:600;line-height:1.3;color:#f6f3ee}
    .hje-steps b{font-size:18px}
    .hje-lines{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
    .hje-lines polyline{fill:none;stroke:#ffcf6b;stroke-width:4;stroke-linecap:round;stroke-linejoin:round;vector-effect:non-scaling-stroke;filter:drop-shadow(0 0 4px rgba(255,207,107,.8))}
    .hje-pic figure[hidden]{display:none}
    .hje-badge{position:absolute;left:12px;top:12px;background:rgba(7,9,15,.82);color:#f6f3ee;font:700 12px Poppins,system-ui,sans-serif;padding:6px 10px;border-radius:999px}
    .hje-badge.real{background:#f6f3ee;color:#07090f}
    .hje-tabs{display:flex;gap:8px}
    .hje-tabs button{flex:1;border-radius:999px;padding:10px;font:700 14px Poppins,system-ui,sans-serif;cursor:pointer;background:transparent;color:inherit;border:1px solid rgba(127,127,127,.4)}
    .hje-tabs button{color:#f6f3ee!important}
    .hje-tabs button.on{background:#B3121F;color:#fff;border-color:#B3121F}
    .hje-small{font-size:12px;opacity:.7;margin:0}
    .hje-range{padding:6px 0 4px}
    #quote .hje-3y-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
    #quote .hje-3y{margin:16px auto 0!important;max-width:440px;padding:10px 14px;border-radius:12px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);text-align:left}
    #quote .hje-3y-l{font-weight:700;font-size:14px;color:#f6f3ee}
    #quote .hje-3y-l em{font-style:normal;font-size:11px;font-weight:800;color:#5fe03a;margin-left:6px}
    #quote .hje-3y-p{font-weight:800;font-size:15px;color:#f6f3ee;white-space:nowrap}
    #quote .hje-3y-p small{font-size:11px;font-weight:600;opacity:.6;margin-left:2px}
    #quote .hje-3y-n{font-size:12px!important;opacity:.6;margin:6px 0 0!important;line-height:1.4;text-align:left}
    .hje-eyebrow{font-size:12px;font-weight:800;letter-spacing:.2em;text-transform:uppercase;color:#ffcf6b;margin:0}
    .hje-price{font-size:clamp(24px,7vw,50px);font-weight:900;margin:6px 0;white-space:nowrap;letter-spacing:-.01em}
    #quote .hje-note{font-size:13px!important;opacity:.7;max-width:480px!important;margin:0 auto 24px!important;text-align:center!important;line-height:1.5}
    #quote .box::before,#quote .box::after,#quote .box-in::before,#quote .box-in::after{display:none!important}
    .hje-yes{width:100%;border:0;cursor:pointer;font-size:18px}
    .hje-yes[hidden],.hje-done[hidden],.hje-no[hidden]{display:none}
    .hje-choice{display:flex;flex-direction:column;gap:10px;margin-top:18px}
    .hje-choice2{display:flex;gap:10px}
    #quote .hje-choice .hje-yes{margin:0!important;padding:14px 16px!important;display:flex;flex-direction:column;align-items:center;justify-content:center;text-decoration:none;line-height:1.2}
    #quote .hje-choice .hje-yes{gap:0!important}
    #quote .hje-choice .hje-yes span{display:block;margin:0!important;padding:0!important;line-height:1.15!important}
    #quote .hje-choice .hje-yes small{display:block;font-size:13px;font-weight:700;opacity:.8;margin:2px 0 0!important;padding:0!important;line-height:1.15!important}
    #quote .hje-no small{display:block;font-size:11px;font-weight:600;opacity:.7;margin-top:2px}
    #quote .hje-no{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;line-height:1.2;text-decoration:none;background:transparent;border:1px solid rgba(255,255,255,.3);border-radius:14px;color:#f6f3ee;font:700 16px Poppins,system-ui,sans-serif;cursor:pointer;padding:14px}
    #quote .hje-sms{color:#ffcf6b;font-weight:700}
    .hje-choice[hidden]{display:none}
    .hje-big{font-size:20px;font-weight:800;margin:0 0 4px}
    .hje-done{background:rgba(0,180,0,.12);border-radius:12px;padding:14px}
    .hje-plan{font-weight:800;font-size:18px;margin:4px 0 2px}
    .hje-sticky{position:fixed;left:0;right:0;bottom:0;z-index:9999;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px calc(10px + env(safe-area-inset-bottom));background:rgba(7,9,15,.94);color:#f6f3ee;border-top:1px solid rgba(255,255,255,.12);font-family:Poppins,system-ui,sans-serif}
    .hje-sticky[hidden]{display:none}
    .hje-sticky div{display:flex;flex-direction:column;line-height:1.15}
    .hje-sticky b{font-size:17px}
    .hje-sticky span{font-size:11px;opacity:.7}
    .hje-sticky button{border:0;cursor:pointer;white-space:nowrap;padding:12px 16px}
    .sec-head p.two,.sec-head .two{white-space:normal!important;text-wrap:balance}
    .hje-tier{font-size:11px;font-weight:800;letter-spacing:.18em;text-transform:uppercase;opacity:.6;margin:0 0 6px}
    .hero .ctas .btn{white-space:normal!important;text-align:center;justify-content:center}
    @media (max-width:600px){.hero .ctas{flex-direction:column!important;gap:10px!important}.hero .ctas .btn{width:100%!important;flex:none!important}}
    @media (max-width:520px){.hero .lead{font-size:16px!important}.hero h1.hje-h1{font-size:34px!important;line-height:1.08!important}}
    .hje-sticky b{white-space:nowrap}
    @media (max-width:520px){.hje-sticky b{font-size:14px;white-space:normal}.hje-sticky span{font-size:11px}.hje-sticky button{font-size:14px!important;padding:12px 14px!important}}
    #quote{scroll-margin-top:70px;background:none!important}
    .hje-herobadge{position:absolute;right:16px;top:78px;z-index:3;background:#f6f3ee;color:#07090f;font:700 12px Poppins,system-ui,sans-serif;padding:6px 10px;border-radius:999px}
    .tri{align-items:stretch!important}
    .tri>.col{height:auto!important;align-self:stretch!important}
  </style>
  ${sticky}
  <script>
  (function(){
    var root=document.getElementById('quote'); if(!root) return;
    var api='/api/app-state?key=lights-estimate&token=${tok}';
    root.querySelectorAll('.hje-tabs button').forEach(function(b){b.addEventListener('click',function(){
      root.querySelectorAll('.hje-tabs button').forEach(function(x){x.classList.toggle('on',x===b)});
      root.querySelectorAll('.hje-pic figure').forEach(function(im){im.hidden=im.dataset.look!==b.dataset.look});
    })});
    var bar=document.querySelector('.hje-sticky'), yes2=bar&&bar.querySelector('.hje-yes2');
    function tick(){if(!bar)return;var r=root.getBoundingClientRect();bar.hidden=window.scrollY<window.innerHeight*0.6||(r.bottom>0&&r.top<window.innerHeight)}
    document.addEventListener('scroll',tick,{passive:true,capture:true}); window.addEventListener('resize',tick); tick();
    if(yes2)yes2.addEventListener('click',function(){root.scrollIntoView({behavior:'smooth'})});
    var pv=/[?&]preview=1/.test(location.search);
    // Jude's own devices never count as a view: any device logged into the Hub (same site, so its login is visible here),
    // or one that has opened a preview link once (remembered on that phone/computer for good).
    var me=false; try{ me=localStorage.getItem('hj-me')==='1'||!!localStorage.getItem('greenteam-auth'); if(pv) localStorage.setItem('hj-me','1'); }catch(e){}
    if(pv||me){
      var pvb=document.createElement('div'); pvb.textContent=pv?'Preview: this visit is not counted as them opening it':'Your device: this visit is not counted as them opening it';
      pvb.style.cssText='position:fixed;left:0;right:0;top:0;z-index:99999;background:#ffcf6b;color:#111;font:700 13px system-ui;text-align:center;padding:6px';
      document.body.appendChild(pvb);
    }
    var vid=''; try{ vid=localStorage.getItem('hj-vid')||Math.random().toString(36).slice(2,8); localStorage.setItem('hj-vid',vid); }catch(e){}
    var info={view:1,vid:vid,screen:(screen.width||0)+'x'+(screen.height||0)}; if(pv||me) info.me=1;
    fetch(api,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(info)}).catch(function(){});
  })();
  </script>`;

  // Real quote: exact prices instead of the range. Same look; the card's middle is swapped.
  if (lqInfo) {
    const { parts, q: lqQ, previews } = lqInfo;
    const fmtDay = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : '');
    const shots = previews ? Array.from({ length: previews }, (_, i) => [`prev:${i}`, previews > 1 ? `Mockup ${i + 1}` : 'Your mockup']) : [['side:0', 'Your house']];
    const lqPics = `<div class="hje-pic">${shots.map(([k, label], i) => `<figure data-look="${k}"${i ? ' hidden' : ''}><img src="${lqImg(k)}" alt="${label}"></figure>`).join('')}</div>
            ${shots.length > 1 ? `<div class="hje-tabs">${shots.map(([k, label], i) => `<button type="button" data-look="${k}"${i ? '' : ' class="on"'}>${label}</button>`).join('')}</div>` : ''}`;
    const dates = [lqQ.installDate ? `<li><em>🎄</em><b>We install</b><span>${fmtDay(lqQ.installDate)}</span></li>` : '', lqQ.installDate && lqQ.takedownDate ? '<li class="hje-arrow">→</li>' : '', lqQ.takedownDate ? `<li><em>📦</em><b>We take it down</b><span>${fmtDay(lqQ.takedownDate)}</span></li>` : ''].join('');
    const gifts = [...parts.perks.map((x) => `${String(x.title).replace(/^[^\w"]+\s*/u, '')} (free)`), ...parts.offers.map((o) => `${o.label}${o.kind === 'free' ? ' (free)' : ''}`)];
    const firstName = String(e.client || '').trim().split(/\s+/)[0] || 'me';
    const nextBtn = (label) => `<button type="button" class="btn btn-go hje-next">${label}</button>`;
    const lqCard = `<div class="hje-range">
          <div class="hje-stepbar"><button type="button" data-s="0" class="on"><i>1</i>See it</button><button type="button" data-s="1"><i>2</i>Included</button><button type="button" data-s="2"><i>3</i>The plan</button><button type="button" data-s="3"><i>4</i>Your price</button></div>
          <div class="hje-card hje-main hje-step on" data-s="0">
            ${street ? `<p class="hje-addr">📍 ${street}</p>` : ''}
            ${lqPics}
            <div id="hje-lqx"></div>
            ${nextBtn('Next: what&#8217;s included →')}
          </div>
          <div class="hje-card hje-main hje-lqcard hje-step" data-s="1">
            <h3 class="hje-lqh">Everything included</h3>
            <p class="hje-small" style="margin:0 0 16px!important">One price. We handle all of it, start to finish.</p>
            ${parts.perks.length ? `<div class="hje-bonus">${parts.perks.map((b) => `<div><span class="hje-btag">🎁 Bonus, free</span><b>${escHtml(String(b.title).replace(/^[^\w"]+\s*/u, ''))}</b>${b.sub ? `<small>${escHtml(String(b.sub).replace(/\s+—\s+(\S)/g, (m, c) => `. ${c.toUpperCase()}`))}</small>` : ''}</div>`).join('')}</div>` : ''}
            <ul class="hje-incl hje-incl-big">${[['🎨', 'Design', 'Custom-designed for your home, planned to the foot'], ['🪜', 'Install', 'Clipped on clean. No damage to your roof or gutters'], ['🔧', 'Maintenance', 'A bulb goes out? We fix it, all season'], ['🗓️', 'Takedown + January guarantee', 'Down in January or your money back (weather and safety permitting)'], ['📦', 'Storage', 'We store everything until next year'], ['⏲️', 'Timer set for you', 'Comes on at dusk when it gets dark and stays on 6 hours. Nothing to remember'], ['📐', 'See the plan first', 'Every bulb mapped before you pay'], ['🎯', 'Tight, color-matched wire', 'Pulled tight, no sagging or dangling wire. Matched to your roof and gutters, not that cheap green cord'], ['💡', 'Commercial-grade products', 'The best you can buy. Bulbs 7x brighter than hardware-store ones. The best on the block'], ['🛡️', 'Fully insured ($1M)', 'Your home is protected']].map(([i, t, d]) => `<li><span>${i}</span><div><b>${t}</b><small>${d}</small></div></li>`).join('')}</ul>
            <p class="hje-trust" style="margin-top:14px!important"><span class="hje-stars">★★★★★</span> <b>5.0</b> · 195 Google reviews</p>
            ${nextBtn('Next: see your plan →')}
          </div>
          <div class="hje-card hje-main hje-lqcard hje-step" data-s="2" id="hje-lqplancard">
            <div id="hje-lqplan"><div class="hje-loading"><span class="hje-spin"></span><b>Loading your plan…</b><small>Pulling up every side of your house. This takes a few seconds.</small></div></div>
            <div id="hje-lqmat"></div>
            ${nextBtn('Next: see your price →')}
          </div>
          <div class="hje-card hje-main hje-lqcard hje-step" data-s="3">
            <div class="hje-pic" id="hje-lqhero"><img src="${heroImg}" alt="Your house with your lights"></div>
            ${parts.addons.length ? `<p class="hje-card-h hje-sub" style="border-top:0;padding-top:4px;margin-top:6px!important">Add to your display</p><p class="hje-pick" style="margin-top:-8px!important">Tap to add or remove</p><div class="hje-adds">${parts.addons.map((a) => `<label><input type="checkbox" data-id="${escHtml(a.id)}"${a.on ? ' checked' : ''}>${a.photo ? `<img src="${lqImg(`k:${a.photo}`)}" alt="" loading="lazy">` : ''}<span><b>${escHtml(a.label)}</b>${a.sub ? `<small>${escHtml(a.sub)}</small>` : ''}</span><i>+${money(a.price)}</i></label>`).join('')}</div>` : ''}
            <p class="hje-pick">Choose your plan</p>
            <div class="hje-yrs" role="radiogroup">
              ${[[1, '1 season', ''], [2, '2 years', 'Save 5%'], [3, '3 years', 'Save 10%']].map(([y, t, save]) => `<button type="button" data-y="${y}"${y === 1 ? ' class="on"' : ''}><i class="hje-radio"></i><b>${t}</b>${save ? `<em>${save}</em>` : '<em>&nbsp;</em>'}<span class="hje-yp" data-y="${y}"></span></button>`).join('')}
            </div>
            <p class="hje-price hje-lqprice"></p>
            <p class="hje-rough hje-lqsub"></p>
            ${gifts.length ? `<div class="hje-gifts"><p class="hje-pick" style="margin:6px 0 4px!important">Also included</p>${gifts.map((g) => `<p>🎁 ${escHtml(g)}</p>`).join('')}</div>` : ''}
            ${dates ? `<div class="hje-when"><p class="hje-eyebrow">When we&#8217;ll install</p><ul class="hje-dates">${dates}</ul><p class="hje-hold">This is the date we can commit to right now, and we may be able to come sooner. It could change if it gets booked before you accept.</p></div>` : ''}
            
            <p class="hje-trust"><span class="hje-stars">★★★★★</span> <b>5.0</b> · 195 Google reviews</p>
            <ul class="hje-terms"><li><b>💳 50% now (<span class="hje-half"></span>), 50% after install (<span class="hje-half"></span>).</b> The first half locks in your install date.</li><li><b>🗓️ January takedown guarantee.</b> If we don&#8217;t take your lights down in January, you get your money back (weather and safety permitting).</li><li><b>🔒 Multi-year plans:</b> cancel early? You just pay back the discount you&#8217;ve used.</li></ul>
            <p class="hje-after">Tap Accept and Jude sends your official quote to sign.</p>
            <div class="hje-choice hje-lqchoice">
              <a class="btn btn-go hje-yes hje-lqyes" href="#"><span>✅ Accept</span><small>Send me my quote to sign</small></a>
              <div class="hje-choice2">
                <a class="hje-no" href="${sms(`Hi Jude, it's ${firstName}. I'd like to change my lights quote: `)}"><span>Make a change</span><small>Add or remove areas</small></a>
                <a class="hje-no" href="${sms(`Hi Jude, it's ${firstName}. Thanks for the quote! I'm not going to move forward right now.`)}"><span>Decline</span><small>No follow-up messages</small></a>
              </div>
            </div>
            `;
    section = section
      .replace(/<div class="hje-range">[\s\S]*?<p class="hje-small" style="margin-top:10px">[^<]*<\/p>/, () => lqCard)
      .replace(/here&#8217;s your mockup and rough estimate\./g, 'here&#8217;s your Christmas lights quote.')
      .replace('Here&#8217;s your mockup and rough estimate.', 'Here&#8217;s your Christmas lights quote.')
      .replace('<b>Your rough estimate is ready</b><span>Based on a photo of your house · scroll down to see it</span>', '<b>Your quote is ready</b><span>Your exact price · scroll down to see it</span>')
      .replace('</style>', () => `${LQ_STEP_CSS}  </style>`)
      .replace('</script>', () => `</script>
  <script>
  (function(){
    var root=document.getElementById('quote'); if(!root) return;
    var P=${JSON.stringify({ base: parts.base, addons: parts.addons.map((a) => ({ id: a.id, price: a.price })), offers: parts.offers, off: parts.off })};
    var api='/api/app-state?key=lights-present&token=${tok}', years=1, pv=/[?&]preview=1/.test(location.search);
    function m(n){n=Math.round(n*100)/100;return '$'+n.toLocaleString('en-US',Number.isInteger(n)?{maximumFractionDigits:0}:{minimumFractionDigits:2,maximumFractionDigits:2})}
    function picked(){return [].map.call(root.querySelectorAll('.hje-adds input:checked'),function(i){return i.dataset.id})}
    function season(y){var ids=picked(),full=P.base;P.addons.forEach(function(a){if(ids.indexOf(a.id)>=0)full+=a.price});var sub=full;P.offers.forEach(function(o){if(o.kind!=='free')sub-=o.kind==='%'?Math.round(full*o.amount)/100:o.amount});return Math.round(sub*(100-(P.off[y]||0)))/100}
    function draw(){[1,2,3].forEach(function(y){var el=root.querySelector('.hje-yp[data-y="'+y+'"]');if(el)el.textContent=m(season(y))+(y>1?'/yr':'')});
      var s=season(years);root.querySelector('.hje-lqprice').textContent=m(s)+(years>1?' / season':'');[].forEach.call(root.querySelectorAll('.hje-half'),function(e){e.textContent=m(Math.round(s*50)/100)});
      root.querySelector('.hje-lqsub').textContent=years>1?(years+' seasons, price locked.'):''}
    [].forEach.call(root.querySelectorAll('.hje-yrs button'),function(b){b.addEventListener('click',function(){years=Number(b.dataset.y);[].forEach.call(root.querySelectorAll('.hje-yrs button'),function(x){x.classList.toggle('on',x===b)});draw()})});
    [].forEach.call(root.querySelectorAll('.hje-adds input'),function(i){i.addEventListener('change',draw)});
    draw();
    // Plan photos (with the lines), before/after sliders and materials come from the presentation data.
    fetch(api).then(function(r){return r.json()}).then(function(d){
      if(!d||!d.q)return;
      var x=document.getElementById('hje-lqx'),pl=document.getElementById('hje-lqplan'),mt=document.getElementById('hje-lqmat'),h='',hp='';
      function esc(t){return String(t||'').replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
      var pairs=[];var pv=(d.q.previews||[])[0];
      if(d.q.nightPhoto&&pv)pairs.push({label:'Your house tonight → with your lights',before:d.q.nightPhoto,after:pv.image});
      (d.ba&&d.ba.pairs||[]).forEach(function(p){pairs.push(p)});
      if(pairs.length){h+='<div class="hje-lqsec" style="border-top:0;padding-top:0;margin-top:0"><h3>Before → after</h3><p>Slide to light up your house.</p>'+pairs.map(function(p){return '<div class="hje-sl"><img src="'+p.before+'" alt="Before"><img class="a" src="'+p.after+'" alt="After"><div class="bar"></div><span style="left:10px">Before</span><span style="right:10px">After</span></div>'+(p.label?'<p style="font-size:12px;opacity:.7;margin:-4px 0 10px">'+esc(p.label)+'</p>':'')}).join('')+'</div>'}
      var used={wire:{},cord:{}};
      function col(c){c=String(c).toLowerCase();return /black/.test(c)?{n:'Black',hex:'#111',edge:'#fff'}:/green/.test(c)?{n:'Green',hex:'#1f7a32',edge:'#000'}:/brown/.test(c)?{n:'Brown',hex:'#6b4423',edge:'#fff'}:{n:'White',hex:'#f5f5f5',edge:'#000'}}
      var sides=(d.q.angles||[]).filter(function(a){return (a.lines||[]).length||(a.jumps||[]).length||(a.outlets||[]).length||(a.inlines||[]).length});
      if(sides.length){hp+='<div><h3 class="hje-lqh">Your plan</h3><p>Every side, with exactly where your lights go. Tap one to see it big.</p><p class="hje-key">@@KEY@@</p><div class="hje-plan">'+sides.map(function(a,i){var w=a.w||1600,hh=a.h||1200,sw=Math.max(4,w/220);
        var runs=(a.lines||[]).map(function(l){var pts=(l.pts||[]).map(function(q){return q.x+','+q.y}).join(' ');return '<polyline points="'+pts+'" fill="none" stroke="#000" stroke-opacity=".55" stroke-width="'+sw*1.9+'" stroke-linecap="round" stroke-linejoin="round"/><polyline points="'+pts+'" fill="none" stroke="#ffcf6b" stroke-width="'+sw*1.1+'" stroke-linecap="round" stroke-linejoin="round"/>'}).join('');
        var js=(a.jumps||[]).map(function(j){var pts=(j.pts||[]).map(function(q){return q.x+','+q.y}).join(' ');return '<polyline points="'+pts+'" fill="none" stroke="#fff" stroke-width="'+sw*1.1+'" stroke-linecap="round" stroke-dasharray="0.01 '+sw*2.2+'"/>'}).join('');
        var r=Math.max(16,Math.max(w,hh)/40);
        var pw=function(list,inl){return (list||[]).map(function(q){return '<circle cx="'+q.x+'" cy="'+q.y+'" r="'+(inl?r*0.85:r)+'" fill="'+(inl?'#FF9500':'#FACC15')+'" stroke="#000" stroke-width="'+r/6+'"/><text x="'+q.x+'" y="'+q.y+'" font-size="'+r*(inl?0.95:1.15)+'" text-anchor="middle" dominant-baseline="central">'+(inl?'\u26a1':'\ud83d\udd0c')+'</text>'}).join('')};
        return '<figure><img src="'+a.plain+'" alt="Side '+(i+1)+'" loading="lazy"><svg viewBox="0 0 '+w+' '+hh+'" preserveAspectRatio="none">'+js+runs+pw(a.outlets,false)+pw(a.inlines,true)+'</svg><figcaption>Side '+(i+1)+'</figcaption></figure>'}).join('')+'</div></div>'}
      var key='<span><i class="k-solid"></i>Lights</span><span><i class="k-dot"></i>Jump cord</span><span>\ud83d\udd0c Outlet</span><span>\u26a1 Power feeds in</span>';
      hp=hp.split('@@KEY@@').join(key);
      x.innerHTML=h;pl.innerHTML=hp;
      // Step 1 = just the slider: hide the mockup above it, and Next unlocks once they've slid it.
      var s1=root.querySelector('.hje-step[data-s="0"]'),n1=s1&&s1.querySelector('.hje-next');
      if(pairs.length&&s1){[].forEach.call(s1.querySelectorAll('.hje-pic,.hje-tabs'),function(e){e.style.display='none'});
        if(n1){n1.dataset.lbl=n1.textContent;n1.textContent='\ud83d\udc48 Slide at least halfway to keep going';n1.disabled=true;n1.style.opacity='.45'}
        [].forEach.call(x.querySelectorAll('.hje-sl'),function(b){b.style.setProperty('--p','93%');b.addEventListener('hjehalf',function(){if(n1&&n1.disabled){n1.disabled=false;n1.style.opacity='';n1.textContent=n1.dataset.lbl}})})}
      [].forEach.call(x.querySelectorAll('.hje-sl'),function(b){function at(e){var k=b.getBoundingClientRect(),v=Math.max(0,Math.min(100,(e.clientX-k.left)/k.width*100));b.style.setProperty('--p',v+'%');if(v<=50)b.dispatchEvent(new Event('hjehalf'))}var on=false;b.addEventListener('pointerdown',function(e){on=true;try{b.setPointerCapture(e.pointerId)}catch(z){}at(e)});b.addEventListener('pointermove',function(e){if(on)at(e)});['pointerup','pointercancel'].forEach(function(t){b.addEventListener(t,function(){on=false})})});
      [].forEach.call(pl.querySelectorAll('.hje-plan figure'),function(f){f.addEventListener('click',function(){var o=document.createElement('div');o.className='hje-zoom';o.innerHTML='<b>×</b>';var c=f.cloneNode(true);c.style.cssText='position:relative;display:inline-block;margin:auto;line-height:0';var im=c.querySelector('img');im.style.cssText='display:block;max-width:96vw;max-height:88vh;width:auto;height:auto;border-radius:12px';var sv=c.querySelector('svg');if(sv)sv.style.cssText='position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none';var fc=c.querySelector('figcaption');if(fc)fc.style.cssText='position:absolute;left:10px;bottom:10px;background:rgba(0,0,0,.65);color:#fff;font:700 12px Poppins,system-ui,sans-serif;padding:4px 10px;border-radius:999px;line-height:1.2';o.appendChild(c);o.addEventListener('click',function(){o.remove()});document.body.appendChild(o)})});
      // Step 4: their display lights up on its own (before -> after on a loop), with a pause button.
      var hero=document.getElementById('hje-lqhero');
      if(hero&&d.q.nightPhoto&&pv){hero.innerHTML='<div class="hje-sl hje-auto"><img src="'+d.q.nightPhoto+'" alt="Before"><img class="a" src="'+pv.image+'" alt="After"><div class="bar"></div><span style="left:10px">Before</span><span style="right:10px">After</span><button type="button" class="hje-pause">⏸ Pause</button></div>';
        var a=hero.querySelector('.hje-sl'),pb=hero.querySelector('.hje-pause'),paused=false,t0=null;
        function put(v){a.style.setProperty('--p',v+'%')}
        function loop(t){if(!t0)t0=t;if(!paused){var k=((t-t0)%6000)/6000;put(50+50*Math.cos(k*2*Math.PI))}requestAnimationFrame(loop)}requestAnimationFrame(loop);
        function setP(v){paused=v;pb.textContent=v?'▶ Play':'⏸ Pause'}
        pb.addEventListener('pointerdown',function(e){e.stopPropagation()});
        pb.addEventListener('click',function(e){e.stopPropagation();setP(!paused);if(paused)put(0);t0=null});
        var on=false;function at(e){var k=a.getBoundingClientRect();put(Math.max(0,Math.min(100,(e.clientX-k.left)/k.width*100)))}
        a.addEventListener('pointerdown',function(e){on=true;setP(true);try{a.setPointerCapture(e.pointerId)}catch(z){}at(e)});a.addEventListener('pointermove',function(e){if(on)at(e)});['pointerup','pointercancel'].forEach(function(x){a.addEventListener(x,function(){on=false})});
      }
      var mats=(d.supplies||[]).filter(function(s){return Number(d.q.materials&&d.q.materials[s.id])>0});
      if(!hp&&!mats.length)pl.innerHTML='<p class="hje-small">Your detailed plan is built at install.</p>';
      if(mats.length&&mt)mt.innerHTML='<div class="hje-lqsec"><h3>What we&#8217;re using</h3><p>Commercial-grade products, the best you can buy. Bulbs 7x brighter than hardware-store ones. The best on the block.</p><div class="hje-mats">'+mats.map(function(s){return '<div>'+(s.image?'<img src="'+s.image+'" alt="" loading="lazy">':'')+'<span><b>'+esc(s.name)+'</b></span></div>'}).join('')+'</div></div>';
    }).catch(function(){var pl=document.getElementById('hje-lqplan');if(pl)pl.innerHTML='<div class="hje-loading"><b>Couldn&#8217;t load your plan</b><small>Refresh the page to try again.</small></div>'});
    var cur=0,reached=0;
    function go(n){if(n>reached)return;cur=n;[].forEach.call(root.querySelectorAll('.hje-step'),function(c){c.classList.toggle('on',Number(c.dataset.s)===n)});
      [].forEach.call(root.querySelectorAll('.hje-stepbar button'),function(b){var k=Number(b.dataset.s);b.classList.toggle('on',k===n);b.classList.toggle('done',k<n);b.classList.toggle('locked',k>reached)});
      var bar=root.querySelector('.hje-stepbar');if(bar)window.scrollTo({top:bar.getBoundingClientRect().top+window.scrollY-80,behavior:'smooth'})}
    [].forEach.call(root.querySelectorAll('.hje-stepbar button'),function(b){b.addEventListener('click',function(){go(Number(b.dataset.s))})});
    [].forEach.call(root.querySelectorAll('.hje-next'),function(b){b.addEventListener('click',function(){if(b.disabled)return;reached=Math.max(reached,Math.min(3,cur+1));go(Math.min(3,cur+1))})});
    [].forEach.call(root.querySelectorAll('.hje-stepbar button'),function(b){b.classList.toggle('locked',Number(b.dataset.s)>0)});
    var yes=root.querySelector('.hje-lqyes');
    if(yes)yes.addEventListener('click',function(ev){ev.preventDefault();var ids=picked(),s=season(years);
      if(!pv)fetch(api,{method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify({years:years,addonIds:ids,accept:true})}).catch(function(){});
      var body="Hi Jude, it's ${firstName.replace(/[\\"'<>]/g, '')}. I accept my Christmas lights quote: "+(years>1?years+'-year plan, '+m(s)+' a season':'this season, '+m(s))+'. Please send it over to sign! 🎄';
      location.href='sms:+18039027447?&body='+encodeURIComponent(body)});
  })();
  </script>`);
  }
  if (bq) { // bushes-only quote: same step cards as the exact-price quote (Your bushes → Included → Your price)
    const bc = bushStepCard(bq.value, token);
    section = section
      .replace(/<div class="hje-range">[\s\S]*?<p class="hje-small" style="margin-top:10px">[^<]*<\/p>/, () => bc.card)
      .replace(/here&#8217;s your mockup and rough estimate\./g, 'here&#8217;s your bush lights quote.')
      .replace('Here&#8217;s your mockup and rough estimate.', 'Here&#8217;s your bush lights quote.')
      .replace('<b>Your rough estimate is ready</b><span>Based on a photo of your house · scroll down to see it</span>', '<b>Your quote is ready</b><span>Your bushes, lit up · scroll down to see them</span>')
      .replace('</style>', () => `${LQ_STEP_CSS}${bc.css}  </style>`)
      .replace('</script>', () => `</script>\n  <script>${bc.js}</script>`);
  }
  if (lo) { // their rough estimate: one mockup of what they asked for + footage + range
    if (!lo.value.viewedAt && !/bot|crawl|preview|facebookexternalhit|curl/i.test(String(req.headers['user-agent'] || ''))) {
      await db.from('app_state').update({ value: { ...lo.value, viewedAt: new Date().toISOString() } }).eq('key', lo.key);
      try { const { sendPush } = await import('../lib/push.js'); await sendPush({ title: `👀 ${loLead.first || 'They'} opened their options`, body: loLead.houseAddr || '', url: '/lights-bot', tag: `lo-view-${token}` }); } catch { /* best effort */ }
    }
    // Two steps on the same link: 1) the mockup, "is this what you want?" (no price)  2) after Jude sends it, the price.
    const est = lo.value.est || {}; const priced = true; // the full page only goes out with the price (the mockup alone is /mockup/<token>)
    const tapped = priced ? lo.value.pick?.k || '' : lo.value.design?.k || '';
    const m$ = (n) => `$${(Number(n) || 0).toLocaleString('en-US')}`;
    const offer = (() => { const f = String(loLead.form || '').toLowerCase(); return f.includes('$150') ? '$150 off your install' : f.includes('door') ? 'Free front door lights' : f.includes('wreath') ? 'Free 24" wreath' : ''; })();
    const inc = priced ? [...(est.items || []), ...(offer ? [`🎁 ${offer}`] : []), 'Install, timer, and take-down in January', 'We maintain them all season'] : (est.items || []);
    // What they get, sold like it should be: their own lights first, their offer, then everything we do for them.
    const perks = [
      ['💡', 'We provide the lights', `C9 ${escHtml(lo.value.want?.color || 'warm white')} bulbs. Commercial-grade, energy-efficient and 7x brighter than hardware-store ones. It&#8217;s a rental, nothing for you to buy or store`],
      ...(est.items || []).filter((x) => !/^roofline/i.test(String(x))).map((x) => ['✨', String(x), 'Included in your price']),
      ...(offer ? [['🎁', offer, 'Your offer, locked in']] : []),
      ['🪜', 'Install', 'We put them up'],
      ['🔧', 'Maintenance', 'Bulb goes out, we fix it'],
      ['📦', 'Takedown', 'We take them down and store them'],
      ['🗓️', 'Takedown guarantee', 'Down in January or your money back'],
      ['🎯', 'Color-matched wire', 'Not the cheap green cord'],
      ['⏲️', 'Automatic timer', 'On at dusk, by itself'],
      ['🛡️', 'Fully insured', 'You&#8217;re covered. If anything happens, it&#8217;s on us, not you'],
    ];
    loIncl = `<!-- INCLUDED (Hub) -->
  <section style="padding-top:10px">
    <div class="wrap">
      <div class="sec-head rv"><h2>All of this is included.</h2></div>
      <ul class="hje-inc2">${perks.map(([ic, t, d]) => `<li><span>${ic}</span><div><b>${escHtml(t)}</b><small>${d}</small></div></li>`).join('')}</ul>
      <p class="hje-inc2k">You do nothing. We do all of it 🎅</p>
    </div>
  </section>
  <style>
    .hje-inc2{list-style:none;margin:0 auto;padding:0;max-width:860px;display:grid;grid-template-columns:1fr 1fr;gap:12px;text-align:left}
    .hje-inc2 li{display:flex;gap:12px;align-items:flex-start;margin:0;padding:14px;border-radius:16px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.08)}
    .hje-inc2 li::before,.hje-inc2 li::after{display:none!important}
    .hje-inc2 li>span{font-size:24px;line-height:1}
    .hje-inc2 b{display:block;font-size:16px;line-height:1.25;color:#fff}
    .hje-inc2 small{display:block;font-size:13.5px;opacity:.78;margin-top:3px;line-height:1.4;color:#fff}
    .hje-inc2k{text-align:center;font-weight:800;font-size:17px;margin:18px 0 0;color:#fff}
    @media (max-width:640px){.hje-inc2{grid-template-columns:1fr}}
  </style>
`;
    // Their answer is a text to Jude: each button opens their Messages app with it written for them.
    const who = [loLead.first ? `it\u2019s ${loLead.first}` : '', street ? `at ${street}` : ''].filter(Boolean).join(' ');
    const smsTo = (t) => escHtml(`sms:+18039027447?&body=${encodeURIComponent(`Hey Jude${who ? `, ${who}` : ''}. ${t}`)}`);
    const msg = priced
      ? { yes: 'Got it! Jude will text you to set up a time.', none: 'No problem! Jude will text you to talk it over.' }
      : { yes: 'Awesome! Jude is putting your price together.', change: 'No problem! Jude will text you to see what to change.' };
    const card = `<div class="hje-range"><div class="hje-card hje-main">
            ${street ? `<p class="hje-addr">📍 ${street}</p>` : ''}
            <div class="hje-pic"><figure><img src="${loImg('mock')}" alt="Your house lit up"></figure></div>
            ${priced ? `<p class="hje-eyebrow" style="margin-top:18px!important">Your rough estimate</p>
            <p class="hje-price">${m$(est.low)} – ${m$(est.high)}</p>` : ''}
            ${priced
    ? `<p class="hje-eyebrow" style="margin-top:16px!important">All of this is included 🎄</p>
            <ul class="hje-perks">${perks.map(([i, t, d]) => `<li><span>${i}</span><div><b>${escHtml(t)}</b><small>${d}</small></div></li>`).join('')}</ul>
            <p class="hje-kicker">You do nothing. We do all of it 🎅</p>
            <p class="hje-eyebrow" style="margin-top:16px!important">Do a multi-year agreement and save</p>
            <div class="hje-my">${[[2, 5], [3, 10]].map(([y, pc]) => `<div><b>${y} years</b><em>Save ${pc}%</em><span>${m$(Math.round((Number(est.low) || 0) * (100 - pc) / 100))} – ${m$(Math.round((Number(est.high) || 0) * (100 - pc) / 100))}<small> a season</small></span></div>`).join('')}</div>
            <p class="hje-cap2">Your price is locked every season. Cancel early and you just pay back the discount you used.</p>
            <p class="hje-eyebrow" style="margin-top:16px!important">What happens next</p>
            <ol class="hje-steps3"><li><b>Tap accept below</b> to send Jude a text saying you accept</li><li><b>We&#8217;ll schedule a time to meet with you</b></li><li><b>You get an exact price</b> based on measurements</li></ol>`
    : `<p class="hje-eyebrow" style="margin-top:14px!important">What we&#8217;d light</p>
            <ul class="hje-inc">${inc.map((x) => `<li>${escHtml(x)}</li>`).join('')}</ul>`}
            ${priced ? '' : '<p class="hje-rough">Does this look like what you want? Once it does, we&#8217;ll send your price.</p>'}
            ${priced ? '' : `<div class="hje-done" id="hje-done"${tapped ? '' : ' hidden'}>${escHtml(msg[tapped] || '')}</div>`}
            ${priced
    ? `<div class="hje-acts"><a class="hje-a1" href="${smsTo('I accept the estimate. Let\u2019s set a time to meet.')}"><span>✅ Accept</span><small>Schedule a time to get your exact price</small></a>
            <div class="hje-a2row"><a class="hje-a2" href="${smsTo('I\u2019d like to change what gets lit: ')}"><span>Change scope</span><small>Add or remove lights to change the price</small></a>
            <a class="hje-a2" href="${smsTo('I\u2019m going to pass on the lights.')}"><span>Decline</span><small>No follow ups</small></a></div></div>`
    : `<button type="button" class="hje-yesbtn" data-f="design" data-k="yes">Yes, that&#8217;s it 👍</button>
            <button type="button" class="hje-onone" data-f="design" data-k="change">I want to change something</button>`}
          </div></div>
          <p class="hje-small" style="margin-top:10px">Hey Jude&#8217;s Christmas Lights · (803) 902-7447</p>`;
    const css = `#quote .hje-inc{margin:6px 0 0;padding-left:20px;line-height:1.6}#quote .hje-inc li{margin:2px 0}
    #quote .hje-perks{list-style:none;margin:10px 0 0;padding:0;display:grid;grid-template-columns:1fr 1fr;gap:10px;text-align:left}
    #quote .hje-perks li{display:flex;gap:10px;align-items:flex-start;margin:0;padding:12px;border-radius:14px;background:rgba(255,255,255,.06)}
    #quote .hje-perks li::before,#quote .hje-perks li::after{display:none!important}
    #quote .hje-perks li>span{font-size:22px;line-height:1}
    #quote .hje-perks b{display:block;font-size:15px;line-height:1.25}
    #quote .hje-perks small{display:block;font-size:12.5px;font-weight:500;opacity:.75;margin-top:3px;line-height:1.35}
    #quote .hje-steps3{margin:8px 0 0;padding-left:22px;text-align:left;line-height:1.5}#quote .hje-steps3 li{margin:4px 0}
    #quote .hje-acts{margin:18px 0 0}
    #quote .hje-acts a{box-sizing:border-box;display:flex!important;flex-direction:column;align-items:center;justify-content:center;text-align:center;text-decoration:none!important;line-height:1.2;border-radius:14px;padding:14px}
    #quote .hje-acts a span{display:block;font:800 17px Poppins,system-ui,sans-serif}
    #quote .hje-acts a small{display:block;font-size:12px;font-weight:600;opacity:.75;margin-top:3px}
    #quote .hje-a1{background:#00DF00;color:#000!important}
    #quote .hje-a2row{display:flex;gap:10px;margin-top:10px}
    #quote .hje-a2{flex:1;border:1px solid rgba(255,255,255,.3);color:#f6f3ee!important}
    #quote .hje-a2 span{font-size:15px!important}
    #quote .hje-my{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px}
    #quote .hje-my div{padding:12px;border-radius:14px;background:rgba(255,255,255,.06);border:1px solid rgba(255,207,107,.35);text-align:center}
    #quote .hje-my b{display:block;font-size:16px}
    #quote .hje-my em{display:inline-block;margin:4px 0;padding:2px 9px;border-radius:999px;background:#00DF00;color:#000;font-style:normal;font-weight:800;font-size:12px}
    #quote .hje-my span{display:block;font-weight:700;font-size:15px}
    #quote .hje-my small{font-weight:500;opacity:.7;font-size:12px}
    #quote .hje-cap2{margin:8px 0 0!important;text-align:center;font-size:12.5px;opacity:.75}
    #quote .hje-kicker{margin:14px 0 0!important;font-weight:800;font-size:15.5px;line-height:1.4;text-align:center}
    @media (max-width:520px){#quote .hje-perks{grid-template-columns:1fr}}
    #quote .hje-yesbtn{display:block;width:100%;margin:16px 0 0;padding:14px;border:0;border-radius:12px;background:#00DF00;color:#000;font:800 17px Poppins,system-ui,sans-serif;cursor:pointer}
    #quote .hje-onone{display:block;margin:12px auto 0;background:none;border:0;color:inherit;opacity:.7;text-decoration:underline;font:inherit;cursor:pointer}
    #quote .hje-done{background:#0b3d0b;color:#fff;border-radius:12px;padding:12px;margin:14px 0 0;text-align:center;font-weight:600}`;
    const js = `(function(){var M=${JSON.stringify(msg)};document.querySelectorAll('#quote [data-k]').forEach(function(b){b.addEventListener('click',function(){var k=b.getAttribute('data-k'),f=b.getAttribute('data-f'),body={};body[f]=k;
      fetch('/api/quo?action=lightsbot-options&token=${tok}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(function(){
      var d=document.getElementById('hje-done');d.hidden=false;d.textContent=M[k]||'';d.scrollIntoView({behavior:'smooth',block:'center'});});});});})();`;
    section = section
      .replace(/<div class="hje-range">[\s\S]*?<p class="hje-small" style="margin-top:10px">[^<]*<\/p>/, () => card)
      .replace(/here&#8217;s your mockup and rough estimate\./g, 'here&#8217;s your house lit up.')
      .replace('Here&#8217;s your mockup and rough estimate.', 'Here&#8217;s your house lit up.')
      .replace('</style>', () => `${css}  </style>`)
      .replace('</script>', () => `</script>\n  <script>${js}</script>`);
  }
  // "See it before you commit": after the real client's plan + mockup, show how that same house actually turned out.
  {
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'hub.heyjudeslawncare.com';
    const proto = /^localhost|^127\./.test(host) ? 'http' : 'https';
    const real = `<div class="shot rv hje-real">
          <div class="txt"><h3>We make it real.</h3><p>Then we hang it. Here&#8217;s that same house, and her actual Google review.</p></div>
          <div class="pic"><img decoding="async" src="${proto}://${host}/lights-proof/real-home-review.jpg" alt="Trish Sexton's 5-star Google review with a photo of her home lit up" loading="lazy"></div>
        </div>`;
    html = html.replace(/(<h3>See it lit\.<\/h3>[\s\S]*?<\/div>\s*<\/div>)/, `$1\n        ${real}`)
      .replace('<h3>Professionally planned.</h3>', '<h3>We come out and plan it.</h3>')
      .replace('<p>Every bulb, wire and outlet planned to the foot.</p>', '<p>I come out and we figure out exactly what you want: roofline, trees, bushes, wreaths. Then we measure and plan every bulb, wire and outlet.</p>')
      .replace('<h3>See it lit.</h3>', '<h3>You see it first.</h3>')
      .replace('<p>Get a mockup based on real measurements and lights.</p>', '<p>We show you a mockup of your house with your design, built from the real measurements and lights.</p>')
      .replace('</body>', '<script>(function(){var b=document.getElementById("hjl-ba");if(!b)return;var r=b.querySelector("input");b.style.touchAction="pan-y";if(r)r.style.pointerEvents="none";'
        // our own loop: slides lights on and off forever; pauses while they drag, picks back up 2.5 s after
        + 'b.classList.add("moved");var hint=b.querySelector(".hint");if(hint){hint.style.display="block";hint.textContent="\\u2190 Drag to compare"}'
        + 'var on=false,until=0,t0=null;function put(v){b.style.setProperty("--p",v+"%");if(r)r.value=v}'
        + 'function loop(t){if(!t0)t0=t;if(!on&&t>until){var k=((t-t0)%5000)/5000;put(50-50*Math.cos(k*2*Math.PI))}else{t0=t-1250}requestAnimationFrame(loop)}requestAnimationFrame(loop);'
        + 'function at(e){var k=b.getBoundingClientRect();put(Math.max(0,Math.min(100,(e.clientX-k.left)/k.width*100)));if(hint)hint.style.display="none"}'
        + 'b.addEventListener("pointerdown",function(e){on=true;try{b.setPointerCapture(e.pointerId)}catch(x){}at(e)});b.addEventListener("pointermove",function(e){if(on)at(e)});'
        + '["pointerup","pointercancel"].forEach(function(x){b.addEventListener(x,function(){on=false;until=performance.now()+2500})})})();</script></body>')
      .replace('</head>', '<style>.hjl .first .grid{counter-reset:hjstep}.hjl .first .shot{counter-increment:hjstep;position:relative;overflow:visible}.hjl .first .shot .txt h3::before{content:"STEP " counter(hjstep);display:block;font:800 12px/1 Poppins,system-ui,sans-serif;letter-spacing:.18em;color:#00DF00;margin-bottom:8px}.hjl .first .grid{gap:52px 40px!important}.hjl .first .shot+.shot::after{content:"";position:absolute;top:-52px;left:50%;transform:translateX(-50%);width:16px;height:52px;z-index:5;background:radial-gradient(circle at 50% 8px,#ff4545 4px,transparent 5px),radial-gradient(circle at 50% 20px,#00DF00 4px,transparent 5px),radial-gradient(circle at 50% 32px,#4aa3ff 4px,transparent 5px),radial-gradient(circle at 50% 44px,#ffd23f 4px,transparent 5px),linear-gradient(#3a4150,#3a4150) center/2px 100% no-repeat;filter:drop-shadow(0 0 5px rgba(255,214,120,.75));animation:hjtw 1.8s ease-in-out infinite alternate}@keyframes hjtw{from{filter:drop-shadow(0 0 3px rgba(255,214,120,.5))}to{filter:drop-shadow(0 0 9px rgba(255,214,120,.95))}}@media (min-width:701px){.hjl .first .shot:nth-child(2)::after{top:50%;left:-40px;transform:translateY(-50%);width:40px;height:16px;background:radial-gradient(circle at 6px 50%,#ff4545 4px,transparent 5px),radial-gradient(circle at 15px 50%,#00DF00 4px,transparent 5px),radial-gradient(circle at 25px 50%,#4aa3ff 4px,transparent 5px),radial-gradient(circle at 34px 50%,#ffd23f 4px,transparent 5px),linear-gradient(#3a4150,#3a4150) center/100% 2px no-repeat}}.hjl .first .shot .txt h3::before{color:#00DF00}.hjl .first .shot{border-color:rgba(0,223,0,.18);box-shadow:0 10px 40px rgba(0,0,0,.35)}.hjl .first .ba .tag{display:none}.hjl .hje-steps{grid-template-columns:repeat(4,1fr)}.hjl .hje-steps .st{display:block!important;text-align:left}.hjl .hje-steps .st h3{margin-top:14px}@media (max-width:900px){.hjl .hje-steps{grid-template-columns:1fr 1fr}}@media (max-width:560px){.hjl .hje-steps{grid-template-columns:1fr}}@media (max-width:700px){.hjl .first .sec-head h2{font-size:32px!important;white-space:normal!important}.hjl .first .sec-head p.two{font-size:18px!important;white-space:normal!important}}.hjl .first .hje-real{grid-column:1/-1}.hjl .first .hje-real{background:#111;display:flex;flex-direction:column;align-items:center;padding-bottom:18px}.hjl .first .hje-real .txt{text-align:center}.hjl .first .hje-real .pic{max-width:620px;width:calc(100% - 32px);border-radius:14px;overflow:hidden;aspect-ratio:auto!important}.hjl .first .hje-real .pic img{aspect-ratio:auto!important;height:auto!important;width:100%;object-fit:contain}</style></head>');
  }
  // site files live on heyjudeslawncare.com; this page is served from the Hub (rewrite BEFORE adding our own /api links)
  html = html.replace(/(src|href|poster|action)="\/(?!\/)/g, `$1="${SITE}/`)
    .replace(/srcset="[^"]*"/g, (m) => m.replace(/(srcset="|,\s*)\/(?!\/)/g, `$1${SITE}/`))
    .replace(/url\((['"]?)\/(?!\/)/g, `url($1${SITE}/`)
    .replace(/<script[^>]*(stats\.wp\.com|bilmur|jetpack-stats)[\s\S]*?<\/script>/g, '')
    .replace(/<title>[^<]*<\/title>/, () => `<title>${first ? `${first}'s` : 'Your'} Christmas lights · Hey Jude's</title><meta name="robots" content="noindex,nofollow">`)
    .replace(/<link rel="canonical"[^>]*>/, '')
    // text-message link preview = THEIR mockup (or photo) + their name
    .replace(/<meta (property|name)="(og:[a-z_:]+|twitter:[a-z0-9_:]+)"[^>]*>\s*/g, '')
    // Link preview (texts): at the very TOP of <head> so Messages finds it fast. Their house + their name.
    .replace(/<head[^>]*>/, (headTag) => {
      const host = req.headers['x-forwarded-host'] || req.headers.host || 'hub.heyjudeslawncare.com';
      const prevImg = heroImg ? `https://${host}${heroImg}` : `${SITE}/wp-content/uploads/2026/11/lights-share.jpg`;
      const t = bq ? (first ? `${first}, your bushes lit up for Christmas 🎄` : 'Your bushes, lit up for Christmas 🎄') : first ? `${first}, your house lit up for Christmas 🎄` : 'Your house, lit up for Christmas 🎄';
      const d = lqInfo ? 'See your mockup, your plan and your exact price from Hey Jude\'s.' : 'See your mockup and rough estimate from Hey Jude\'s.';
      return `${headTag}<meta property="og:type" content="website"><meta property="og:site_name" content="Hey Jude's Christmas Lights"><meta property="og:title" content="${escHtml(t)}"><meta property="og:description" content="${escHtml(d)}">`
        + `<meta property="og:image" content="${prevImg}"><meta property="og:image:type" content="image/jpeg"><meta property="og:image:alt" content="Your house with Christmas lights"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${escHtml(t)}"><meta name="twitter:image" content="${prevImg}">`;
    })
    // their page already has their price: drop the site's "Get my free design / Call us" buttons + sticky bar
    .replace(/\s*All you do is contact us\./, '')
    // comparison cards: say who each box is
    .replace('on your roof — in SC and NC, it can land on you.', () => 'on your roof — in SC and NC, they can hold you liable 💸')
    .replace('<h2>Not just lights on a roof.</h2>', () => '<h2>What&#8217;s included.</h2>')
    .replace('<h3>Just hung</h3>', () => '<p class="hje-tier">Most companies</p><h3>Just hung</h3>')
    .replace('<h3>Full service</h3>', () => '<p class="hje-tier">Some companies</p><h3>Full service</h3>')
    .replace('Read all our Google reviews', () => 'Read our Google reviews')
    .replace('We provide the lights, design, hang, maintain, take down, store them, and more.', () => 'We provide the lights, design, hang, maintain, take down, store them &amp; more.')
    .replace('<div class="bg" role="img" aria-label="A home we lit in cool white and blue"></div>', (m) => (heroImg
      ? `<div class="bg" role="img" aria-label="Your house" style="background-image:url('${heroImg.replace(/&amp;/g, '&')}')!important"></div>`
      : m))
    .replace('<h1>Your house, lit up for Christmas.</h1>', (m) => (heroImg && first ? `<h1 class="hje-h1" style="text-wrap:balance">${first}, let&#8217;s make your home a winter wonderland.</h1>` : m))
    // "Full service, plus" says what we DO (tight wires, plan first, insured, 5.0★); the other columns lose their ✗ lines
    .replace(/<ul class="rich">[\s\S]*?<\/ul>/, () => `<ul class="rich">
            <li><b>📐 Full plan before you buy</b><span>Every bulb mapped — you see it before you pay</span></li>
            <li><b>🎯 Hidden, color-matched wire</b><span>No cords showing — just clean light</span></li>
            <li><b>🛡️ Fully insured</b><span>$1M liability coverage</span></li>
            <li><b>⭐ Perfect 5.0★ rating</b><span>195 Google reviews</span></li>
            <li><b>🗓️ Jan. takedown guarantee</b><span>Down in January or your money back — weather permitting</span></li>
          </ul>`)
    .replace(/(<h3>Just hung<\/h3>\s*<ul>[\s\S]*?)<\/ul>/, (m, head) => `${head.replace(/\s*<li class="n">[^<]*<\/li>/g, '')}</ul>`)
    .replace(/See your house lit up\s*<br>\s*before you spend&nbsp;a&nbsp;dime\./, () => 'How it works.')
    .replace('<h2>Lock in your price.</h2>', () => '<h2>What if you do a multi-year agreement?</h2>')
    // "Full service" column: just the 3 ✓s, then "some companies aren't, we are"
    .replace(/(<h3>Full service<\/h3>\s*<ul>[\s\S]*?)<li class="n">Sometimes not insured<\/li>\s*<li class="n">Hard to reach<\/li>\s*<\/ul>/, (m, head) => `${head.replace(/<li class="y">Design<\/li>[\s\S]*<li class="y">Take down &amp; store<\/li>/, ['Design', 'Install', 'Maintain', 'Take down', 'Store'].map((t) => `<li class="y">${t}</li>`).join('\n            '))}</ul>`)
    .replace(/<!-- 9b\. SIGN DEAL -->\s*<section[\s\S]*?<\/section>/, '') // door hanger / yard sign $50 off (asks them to use the form)
    .replace(/<div class="sticky" id="hjl-sticky">[\s\S]*?<\/div>/, '')
    .replace(/<a class="btn [^"]*"[^>]*>[\s\S]*?<\/a>/g, (m) => (/google\.com/.test(m) ? m : ''))
    // hero buttons: jump to their estimate, or to what's included
    .replace(/<div class="ctas">\s*<\/div>/, () => '<div class="ctas"><a class="btn btn-ghost" href="#included">What&#8217;s included</a><a class="btn btn-go" href="#quote">See my mockup &amp; estimate ↓</a></div>')
    .replace(/<div class="ctas">\s*<\/div>/g, '')
    .replace(/(<!-- 2\. CONTRAST[^>]*-->)/, (m) => `${m}<a id="included" style="position:relative;top:-70px;display:block"></a>`)
    .replace(/<section class="final" id="quote">[\s\S]*?<\/section>/, () => section) // their house + range at the bottom
    // the plan + before/after up top is another client's — say so (their own house is at the bottom)
    .replace('<span class="tag">Before</span><span class="tag r">After</span>', () => '<span class="tag">Before · AI night view</span><span class="tag r">After · AI mockup</span>')
    .replace('Get a plan and mockup during your quote.', () => 'Plan it. See it. Love it. Here&#8217;s a real client, start to finish.')
    .replace('<span class="tag">The plan</span>', () => '<span class="tag">Real client · the plan</span>')
    // 5. FAQ: they already have a price, so "it depends" becomes "why a range"
    .replace(/<details><summary>How much does it cost\?<\/summary><p>[\s\S]*?<\/p><\/details>/, '<details open><summary>Why a range and not one price?</summary><p>We measured your roofline from a photo, so for now it&#8217;s a range. At your free design consultation we measure your roof, show you samples and a detailed mockup, and give you one exact price for everything: lights, install, maintenance, takedown and storage. Multi-year plans save 5&#8211;10%.</p></details>');
  html = reorderEstimateSections(html);
  // Christmas-lights reviews from Google (Jude picked these three, 12-07) in place of the site's lawn-care ones.
  {
    const revs = [
      ['Jude and his crew were very quick and easy to work with. They were professional and the house looks amazing!', 'M.J. Sharifi'],
      ['Jude did an amazing job with our Christmas lights! Highly recommend!', 'Trish Sexton'],
      ['Jude did an amazing job on our Christmas lights from start to finish and a great price. Good ambitious and polite young man', 'Matthew Sy'],
    ];
    html = html.replace(/<div class="revs">[\s\S]*?<\/div>(\s*)<div class="center rv">/, (_, sp) => `<div class="revs">
        ${revs.map(([t, w]) => `<div class="rev rv"><div class="s">★★★★★</div><p>&#8220;${escHtml(t)}&#8221;</p><div class="who">${escHtml(w)}</div></div>`).join('\n        ')}
      </div>${sp}<div class="center rv">`);
  }
  // Rough-estimate page, selling over the phone (Jude 12-07): no "How it works" 3-step section,
  // and Meet Jude gives its spot to "All of this is included". Left alone if the site's markers change.
  if (lo) {
    const cut = (h, from, to, put = '') => { const a0 = h.indexOf(from); const b0 = a0 < 0 ? -1 : h.indexOf(to, a0); return a0 >= 0 && b0 > a0 ? h.slice(0, a0) + put + h.slice(b0) : h; };
    html = cut(html, '<!-- 2. CONTRAST', '<!-- 3. THE HOOK'); // no comparison table
    html = cut(html, '<!-- 3. THE HOOK', '<!-- 2b. PROOF');
    html = cut(html, '<!-- 2b. PROOF', '<!-- 7b. MEET JUDE'); // no "Look closer" wire close-ups
    html = cut(html, '<!-- 7b. MEET JUDE', '<!-- 9. FAQ'); void loIncl; // Meet Jude out; the included tiles already sit in the price card
    html = cut(html, '<!-- 9. FAQ', '<!-- 10. ACTION'); // no FAQ either
  }
  // Options page: no "We light more than rooflines" chips, no multi-year plans (Jude 12-06).
  if (lo) html = html.replace(/<section style="padding:10px 0 0">\s*<div class="wrap">\s*<div class="more rv">[\s\S]*?<\/section>/, '')
    .replace(/<!-- 8\. LOCK YOUR PRICE -->\s*<section>[\s\S]*?<\/section>/, '');
  // "What's included": one comparison table (✓/✗) instead of 3 cards; the insurance warning sits right under it.
  html = html.replace(/<div class="tri">[\s\S]*?<p class="asknote[^"]*">[\s\S]*?<\/p>/, () => '<div class="hje-cmp rv"><table><thead><tr><th></th><th>Just hung</th><th>Full service</th><th class="hje-us"><img src="https://heyjudeslawncare.com/wp-content/uploads/2026/11/hey-judes-holiday-logo.png" alt="Hey Jude&#8217;s"><small>Full service, plus</small></th></tr></thead><tbody><tr><th>Design</th><td><span class="hje-n">✗</span></td><td><span class="hje-y">✓</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr><tr><th>Install</th><td><span class="hje-y">✓</span></td><td><span class="hje-y">✓</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr><tr><th>Maintain</th><td><span class="hje-n">✗</span></td><td><span class="hje-y">✓</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr><tr><th>Take down</th><td><span class="hje-n">✗</span></td><td><span class="hje-y">✓</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr><tr><th>Store</th><td><span class="hje-n">✗</span></td><td><span class="hje-y">✓</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr><tr><th>Timer set for you</th><td><span class="hje-n">✗</span></td><td><span class="hje-n">✗</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr><tr><th>Full plan first</th><td><span class="hje-n">✗</span></td><td><span class="hje-n">✗</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr><tr><th>Color-matched wire</th><td><span class="hje-n">✗</span></td><td><span class="hje-n">✗</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr><tr><th>$1M insured</th><td><span class="hje-q">?</span></td><td><span class="hje-q">?</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr><tr><th>Jan. takedown guaranteed</th><td><span class="hje-n">✗</span></td><td><span class="hje-n">✗</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr><tr><th>Perfect 5.0★ rating on Google</th><td><span class="hje-n">✗</span></td><td><span class="hje-n">✗</span></td><td class="hje-us"><span class="hje-y">✓</span></td></tr></tbody></table><p class="hje-warn">⚠️ <b>Before you hire anyone, ask: “Are you insured?”</b> If an uninsured installer gets hurt on your roof, <b>they can hold <u>you</u> liable</b> for their injuries 💸</p></div>')
    .replace(/<p>Most companies hang lights\. Some do full service\. We do full service, plus\.<\/p>/, () => '<p>Not every Christmas light company does the same job.<br>Here&#8217;s the difference.</p>')
    .replace('<h2>No messy spacing. No messy wires.</h2>', () => '<h2>No messy spacing.<br>No messy wires.</h2>')
    .replace('</body>', () => '<script>(function(){[].forEach.call(document.querySelectorAll(".hjl .close-vid, .hjl .clips .clip"),function(c){c.addEventListener("click",function(){var v=c.querySelector("video");if(!v)return;var o=document.createElement("div");o.className="hje-zoom";o.innerHTML="<b>\\u00d7</b>";var nv=document.createElement("video");nv.src=v.currentSrc||v.src;nv.poster=v.poster;nv.autoplay=true;nv.loop=true;nv.muted=true;nv.playsInline=true;nv.setAttribute("playsinline","");o.appendChild(nv);o.addEventListener("click",function(){o.remove();document.documentElement.classList.remove("hje-zooming")});document.body.appendChild(o);document.documentElement.classList.add("hje-zooming");try{nv.currentTime=v.currentTime}catch(e){}nv.play&&nv.play().catch(function(){})})})})();</script>' + '</body>')
    .replace('</body>', () => '<script>(function(){var bg=document.querySelector(".hjl .hero .bg");if(!bg)return;var m=/url\\([\\x27"]?([^\\x27")]+)/.exec(bg.style.backgroundImage||getComputedStyle(bg).backgroundImage);if(!m)return;var t=document.createElement("span");t.className="hje-tapzoom";t.textContent="\\u2922 Tap to see your mockup";bg.appendChild(t);(bg.closest(".hero")||bg).addEventListener("click",function(e){var k=bg.getBoundingClientRect();if(e.clientY>k.bottom||(e.target.closest&&e.target.closest("a,button,input")))return;var o=document.createElement("div");o.className="hje-zoom";o.innerHTML="<b>\\u00d7</b>";var im=document.createElement("img");im.src=m[1];o.appendChild(im);var bar=document.createElement("div");bar.className="hje-zbar";var nm=(document.title.split(String.fromCharCode(39))[0]||"My")+"-christmas-lights-mockup.jpg";function blob(){return fetch(m[1]).then(function(r){return r.blob()})}function dl(){blob().then(function(b){var a=document.createElement("a");a.href=URL.createObjectURL(b);a.download=nm;document.body.appendChild(a);a.click();a.remove()}).catch(function(){window.open(m[1],"_blank")})}var d=document.createElement("button");d.type="button";d.textContent="\u2b07 Save photo";d.onclick=function(e){e.stopPropagation();dl()};bar.appendChild(d);if(navigator.share){var sh=document.createElement("button");sh.type="button";sh.textContent="\u2197 Share";sh.onclick=function(e){e.stopPropagation();blob().then(function(b){var f=new File([b],nm,{type:b.type||"image/jpeg"});if(navigator.canShare&&navigator.canShare({files:[f]}))return navigator.share({files:[f],title:"My Christmas lights mockup"});return navigator.share({title:"My Christmas lights mockup",url:location.href.replace(/[?&]preview=1/,"")})}).catch(function(){})};bar.appendChild(sh)}o.appendChild(bar);o.addEventListener("click",function(){o.remove()});document.body.appendChild(o)})})();</script>' + '</body>')
    .replace(/Warm white, multicolor, candy cane \(red &amp; white\), or your own custom mix\. We bring real bulb samples to your free design visit so you can pick in person\./, () => 'It&#8217;s completely custom. Warm white is the most popular, then multicolor and candy cane (red &amp; white), but you can get whatever bulbs you want. We bring real bulb samples to your free design consultation so you can pick in person.')
    .replace('</body>', () => '<script>(function(){var ds=document.querySelectorAll(".hjl details");[].forEach.call(ds,function(d){d.addEventListener("toggle",function(){if(!d.open)return;[].forEach.call(ds,function(o){if(o!==d&&o.open)o.open=false})})})})();</script>' + '</body>')
    .replace('</body>', () => '<script>(function(){function zoom(src){var o=document.createElement("div");o.className="hje-zoom";o.innerHTML="<b>\\u00d7</b>";var im=document.createElement("img");im.src=src;o.appendChild(im);o.addEventListener("click",function(){o.remove()});document.body.appendChild(o)}document.addEventListener("click",function(e){if(!e.target.closest)return;var c=e.target.closest(".hjl .hje-jobs figure,.hjl .first .shot .pic:not(.ba)");var im=c?c.querySelector("img"):(e.target.tagName==="IMG"&&e.target.closest(".hjl .meet")?e.target:null);if(!im)return;zoom(im.currentSrc||im.src)});var st=document.createElement("style");st.textContent=".hjl .hje-jobs figure,.hjl .first .shot .pic:not(.ba),.hjl .meet img{cursor:zoom-in}";document.head.appendChild(st)})();</script>' + '</body>')
    .replace('</head>', () => '<style>.hjl .clips .clip{position:relative;cursor:zoom-in}.hjl .clips .clip::after,.hjl .close-vid::after{content:"\\2922";position:absolute;top:8px;right:8px;width:38px;height:38px;border-radius:50%;background:rgba(0,0,0,.65);color:#fff;display:grid;place-items:center;font:700 22px/1 system-ui;pointer-events:none}.hje-tapzoom{position:absolute;right:12px;bottom:12px;z-index:3;background:rgba(0,0,0,.65);backdrop-filter:blur(6px);color:#fff;font:700 14px/1 Poppins,system-ui,sans-serif;padding:9px 13px;border-radius:999px;pointer-events:none}.hjl .hero .bg{cursor:zoom-in}.hje-zoom{flex-direction:column;gap:14px}.hje-zbar{display:flex;gap:10px}.hje-zbar button{background:#fff;color:#111;border:0;border-radius:999px;padding:11px 18px;font:800 15px/1 Poppins,system-ui,sans-serif;cursor:pointer}.hje-zbar button+button{background:#00DF00;color:#04170a}.hjl section:has(.hje-jobs) .sec-head{margin-bottom:14px!important}.hje-zoom img{max-width:100%;max-height:78vh;border-radius:18px;box-shadow:0 20px 60px rgba(0,0,0,.6)}.hjl .first{padding-bottom:24px!important}.hjl section.close{padding-top:0!important}.hjl .close-vid{cursor:zoom-in}@media (max-width:700px){.hjl .close-txt{text-align:center}.hjl .close-txt ul{display:inline-grid;text-align:left;margin-left:auto;margin-right:auto}}.hje-zooming .hjl .close-vid video,.hje-zooming .hjl .clips video{visibility:hidden}.hje-zoom{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.92);display:flex;align-items:center;justify-content:center;padding:20px;cursor:zoom-out}.hje-zoom video{max-width:100%;max-height:88vh;border-radius:18px;box-shadow:0 20px 60px rgba(0,0,0,.6)}.hje-zoom b{position:absolute;top:14px;right:18px;color:#fff;font:700 30px/1 system-ui}.hje-cmp{max-width:820px;margin:0 auto}.hje-cmp table{width:100%;border-collapse:separate;border-spacing:0;font-size:15px}.hje-cmp th,.hje-cmp td{padding:12px 8px;text-align:center;border-bottom:1px solid rgba(255,255,255,.07)}.hje-cmp tbody th{text-align:left;font-weight:600;color:#d9dde6;width:38%}.hje-cmp thead th{width:20.6%}.hje-cmp thead th:first-child{width:38%}.hje-cmp thead th{font-weight:800;font-size:15px;vertical-align:bottom;color:#fff;line-height:1.2}.hje-cmp thead small{display:block;font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:#8a92a3;margin-bottom:4px}.hje-cmp thead th:nth-child(2),.hje-cmp td:nth-child(2){opacity:.55}.hje-cmp .hje-us{background:rgba(0,223,0,.07);border-left:2px solid #00DF00;border-right:2px solid #00DF00}.hje-cmp thead .hje-us{border-top:2px solid #00DF00;border-radius:16px 16px 0 0}.hje-cmp tbody tr:last-child .hje-us{border-bottom:2px solid #00DF00;border-radius:0 0 16px 16px}.hje-cmp thead .hje-us img{height:34px;display:block;margin:0 auto 6px}.hje-cmp thead .hje-us small{color:#00DF00}.hje-y{color:#00DF00;font-weight:900;font-size:18px}.hje-n{color:#ff5a5a;font-weight:900;font-size:16px}.hje-q{color:#ffcf6b;font-weight:900;font-size:16px}.hje-warn{margin:18px auto 0;max-width:640px;background:rgba(255,90,90,.08);border:1px solid rgba(255,90,90,.35);border-radius:14px;padding:12px 14px;text-align:center;color:#e7c9c9;font-size:14px}@media (max-width:560px){.hje-cmp table{font-size:13px}.hje-cmp th,.hje-cmp td{padding:10px 4px}.hje-cmp thead th{font-size:12.5px}.hje-cmp thead .hje-us img{height:26px}.hje-cmp tbody th{font-size:12.5px}}</style>' + '</head>');
  if (bq) { // bushes, not a roofline range
    html = html.replace('See my mockup &amp; estimate ↓', 'See my bush options ↓')
      .replace(/<details open><summary>Why a range and not one price\?<\/summary>[\s\S]*?<\/details>/, '');
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store');
  return res.status(200).send(html);
}

// ── /lights-start → short "get my rough estimate" form for C9 roofline leads (no login) ──
// Submitting creates (or reuses, by phone) the Jobber client + a Christmas Lights request, and drops a
// ready-to-build estimate into the Hub's Lights estimate page (le-meta:<id> with form:true, photo in le-img).
const LIGHTS_FORM_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Free Christmas lights estimate · Hey Jude's</title><meta name="robots" content="noindex">
<meta property="og:title" content="Get your rough Christmas lights estimate 🎄"><meta property="og:description" content="Takes 1 minute. Jude sends you a mockup of your home with a rough estimate.">
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;600;700;800;900&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;background:#07090f;color:#f6f3ee;font-family:Poppins,system-ui,sans-serif}
.w{max-width:520px;margin:0 auto;padding:22px 16px 40px}
.logo{height:46px;display:block;margin:0 auto 18px}
h1{font-size:30px;line-height:1.1;font-weight:900;margin:0 0 8px;text-align:center;text-wrap:balance}
@media (max-width:480px){h1{font-size:23px}}
.sub{color:#a9b0bf;text-align:center;margin:0 0 22px;font-size:15px}
.card{background:#111621;border:1px solid rgba(255,255,255,.1);border-radius:18px;padding:18px;margin-bottom:14px}
label.f{display:block;font-weight:700;font-size:14px;margin:0 0 6px}
input[type=text],input[type=tel],input[type=email],select{width:100%;background:#07090f;color:#f6f3ee;border:1px solid rgba(255,255,255,.18);border-radius:12px;padding:13px 12px;font:16px Poppins,system-ui,sans-serif;margin-bottom:12px}
.row{display:flex;gap:8px}.row>*{flex:1}
.q{font-weight:800;font-size:17px;margin:0 0 4px}.qs{color:#a9b0bf;font-size:13px;margin:0 0 12px}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.chips label{flex:1 1 40%;display:flex;align-items:center;justify-content:center;gap:6px;border:1px solid rgba(255,255,255,.2);border-radius:12px;padding:12px 8px;font-weight:700;cursor:pointer;user-select:none}
.chips input{display:none}.chips input:checked+span{color:#07090f}.chips label:has(input:checked){background:#00DF00;border-color:#00DF00;color:#07090f}
.photo{display:flex;align-items:center;justify-content:center;gap:8px;border:2px dashed rgba(255,255,255,.25);border-radius:14px;padding:16px;font-weight:700;cursor:pointer;text-align:center}
.thumbs{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-bottom:10px}.thumbs:empty{display:none}.thumbs div{position:relative}.thumbs img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:10px;display:block}.thumbs button{position:absolute;top:3px;right:3px;width:22px;height:22px;padding:0;margin:0;border-radius:50%;background:rgba(0,0,0,.7);color:#fff;font-size:13px;line-height:22px}
button{width:100%;border:0;border-radius:14px;background:#00DF00;color:#04170a;font:800 18px Poppins,system-ui,sans-serif;padding:16px;cursor:pointer;margin-top:6px}
button:disabled{opacity:.6}
.how{list-style:none;margin:0 0 22px;padding:0;display:grid;gap:8px}.how li{display:flex;gap:10px;align-items:flex-start;background:#111621;border:1px solid rgba(255,255,255,.08);border-radius:14px;padding:10px 12px;font-size:14px;color:#c9ced8;line-height:1.4}.how li>b{flex:none;width:28px;height:28px;border-radius:50%;background:rgba(0,223,0,.15);display:grid;place-items:center;font-size:15px}.how li{align-items:center!important;font-size:16px!important;padding:14px!important}.how li span b{color:#fff}.how .now{color:#00DF00;font-weight:800;font-size:13px}
.wait{margin:28px 0 12px;font-weight:800;color:#a9b0bf;text-transform:uppercase;letter-spacing:.12em;font-size:12px}
.lit{position:relative;display:block;text-decoration:none;color:#04170a;background:linear-gradient(135deg,#00ff5a,#00DF00 45%,#7dff3b);border-radius:20px;padding:30px 16px 22px;overflow:hidden;animation:pop 1.6s ease-in-out infinite;box-shadow:0 0 0 3px rgba(0,223,0,.35),0 0 40px rgba(0,223,0,.55),0 0 90px rgba(255,207,59,.25)}
.lit:active{transform:scale(.98)}
.lit .lt{display:block;font-size:22px;font-weight:900;line-height:1.15}
.lit .ls{display:block;margin-top:8px;font-size:14px;font-weight:600;opacity:.85}
.lit::after{content:"";position:absolute;top:0;left:-60%;width:40%;height:100%;background:linear-gradient(100deg,transparent,rgba(255,255,255,.55),transparent);transform:skewX(-20deg);animation:shine 2.4s ease-in-out infinite}
.bulbs{position:absolute;top:6px;left:10px;right:10px;display:flex;justify-content:space-between}
.bulbs i{width:10px;height:14px;border-radius:50% 50% 45% 45%;background:var(--c);box-shadow:0 0 10px var(--c),0 0 18px var(--c);animation:blink 1.2s ease-in-out infinite;animation-delay:var(--d)}
@keyframes blink{0%,100%{opacity:1}50%{opacity:.25}}
@keyframes pop{0%,100%{transform:scale(1)}50%{transform:scale(1.03)}}
@keyframes shine{0%{left:-60%}60%,100%{left:130%}}
:root{color-scheme:dark}.emb,.emb body{background:transparent!important}.emb .logo,.emb #form>h1,.emb .stp[data-s="0"]>.sub,.emb .wait,.emb .lit{display:none}.emb .w{padding-top:4px}
.prog{height:6px;border-radius:99px;background:rgba(255,255,255,.1);overflow:hidden;margin:0 0 16px}.prog i{display:block;height:100%;background:#00DF00;transition:width .3s}.pstep{color:#a9b0bf;font-size:13px;font-weight:700;text-align:center;margin:0 0 14px}button.skip,button.back{background:none;color:#a9b0bf;font-size:15px;padding:10px;margin-top:2px}button.back{font-size:14px}
.err{color:#ff6b6b;font-weight:700;text-align:center;min-height:20px}
.done{text-align:center;padding:30px 10px}.done h2{font-size:26px;margin:0 0 8px}
.hp{position:absolute;left:-9999px}
.pac-container{background:#111621;border:1px solid rgba(255,255,255,.18);border-radius:12px;margin-top:4px;font-family:Poppins,system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.5)}.pac-item{color:#a9b0bf;border-top:1px solid rgba(255,255,255,.08);padding:8px 10px;cursor:pointer}.pac-item:hover,.pac-item-selected{background:#1b2232}.pac-item-query{color:#f6f3ee;font-size:14px}.pac-icon{display:none}.pac-logo:after{filter:invert(1);opacity:.6}
</style></head><body><div class="w">
<img class="logo" src="https://heyjudeslawncare.com/wp-content/uploads/2026/11/hey-judes-holiday-logo.png" alt="Hey Jude's">
<div id="form">
<h1>Get your rough Christmas lights estimate 🎄</h1>

<div class="prog" id="prog" hidden><i id="pbar" style="width:20%"></i></div><p class="pstep" id="plabel" hidden>Which sides</p>
<div class="stp" data-s="0">
<p class="sub">Takes about a minute. Here&#8217;s how it works:</p>
<ol class="how">
<li><b>✍️</b><span><b>You tell us what you want</b> <span class="now">(right now)</span></span></li>
<li><b>📱</b><span><b>We text you a mockup + rough price</b></span></li>
<li><b>📏</b><span><b>Like it? Free design consultation + your exact price</b></span></li>
</ol>
<button type="button" class="nx" data-go="1">Get started →</button>
</div>
<div class="stp" data-s="1" hidden>
<div class="card"><p class="q">Which sides of the roofline?</p><p class="qs">C9 bulbs along the roofline. <b>Front = the side with your front door.</b> Left and right are as you stand in the street looking at your front door. Tap the sides you want lit.</p>
<svg id="hsvg" viewBox="0 0 300 230" style="width:100%;max-width:340px;display:block;margin:6px auto 10px" aria-label="Your house from above">
  <rect x="70" y="30" width="160" height="110" rx="6" fill="#1b2130" stroke="#2b3242" stroke-width="2"/>
  <text x="150" y="80" text-anchor="middle" font-size="12" fill="#a9b0bf" font-weight="700">YOUR HOUSE</text>
  <text x="150" y="96" text-anchor="middle" font-size="10" fill="#6b7385">(from above)</text>
  <rect x="138" y="132" width="24" height="12" rx="2" fill="#c9a227"/>
  <text x="150" y="158" text-anchor="middle" font-size="10" fill="#c9a227" font-weight="700">front door</text>
  <rect x="0" y="196" width="300" height="34" fill="#232a38"/>
  <text x="150" y="217" text-anchor="middle" font-size="11" fill="#a9b0bf" font-weight="700">STREET · you are here 👀</text>
  <g class="hs" data-v="Back"><line x1="70" y1="30" x2="230" y2="30"/><text x="150" y="20" text-anchor="middle">BACK</text></g>
  <g class="hs" data-v="Left side"><line x1="70" y1="30" x2="70" y2="140"/><text x="36" y="89" text-anchor="middle">LEFT</text></g>
  <g class="hs" data-v="Right side"><line x1="230" y1="30" x2="230" y2="140"/><text x="264" y="89" text-anchor="middle">RIGHT</text></g>
  <g class="hs" data-v="Front"><line x1="70" y1="140" x2="230" y2="140"/><text x="150" y="182" text-anchor="middle">FRONT</text></g>
</svg>
<style>.bl{display:flex;gap:4px;justify-content:center;margin-bottom:6px;font-style:normal}.bl b{width:9px;height:12px;border-radius:50% 50% 45% 45%;box-shadow:0 0 0 1px rgba(0,0,0,.45),0 0 6px rgba(255,255,255,.25);display:inline-block}#color span{display:flex;flex-direction:column;align-items:center}.hs{cursor:pointer}.hs line{stroke:#3a4256;stroke-width:9;stroke-linecap:round}.hs text{font-size:12px;font-weight:800;fill:#8a93a6}.hs.on line{stroke:#5bdd3f}.hs.on text{fill:#5bdd3f}.hs:hover line{stroke-width:12}</style>
<div class="chips" id="sides">
<label><input type="checkbox" value="Front" checked><span>Front</span></label><label><input type="checkbox" value="Left side"><span>Left side</span></label>
<label><input type="checkbox" value="Right side"><span>Right side</span></label><label><input type="checkbox" value="Back"><span>Back</span></label></div></div>
<p class="err" id="err1"></p><button type="button" class="nx" data-go="2">Next →</button>
<button type="button" class="back" data-go="0">← How it works</button>
</div>
<div class="stp" data-s="2" hidden>
<div class="card"><p class="q">Pick a color for your mockup</p><p class="qs">It doesn&#8217;t change your price. It&#8217;s just so you can see your house lit up the way you like. You can switch colors anytime.</p>
<div class="chips" id="color">
<label><input type="radio" name="col" value="Warm white" checked><span><i class="bl"><b style="background:#ffcf6b"></b><b style="background:#ffcf6b"></b><b style="background:#ffcf6b"></b><b style="background:#ffcf6b"></b><b style="background:#ffcf6b"></b><b style="background:#ffcf6b"></b></i>Warm white</span></label><label><input type="radio" name="col" value="Multicolor"><span><i class="bl"><b style="background:#e53935"></b><b style="background:#43a047"></b><b style="background:#1e88e5"></b><b style="background:#fdd835"></b><b style="background:#fb8c00"></b><b style="background:#8e24aa"></b></i>Multicolor</span></label>
<label><input type="radio" name="col" value="Candy cane"><span><i class="bl"><b style="background:#e53935"></b><b style="background:#fff"></b><b style="background:#e53935"></b><b style="background:#fff"></b><b style="background:#e53935"></b><b style="background:#fff"></b></i>Candy cane</span></label>
<label><input type="radio" name="col" value="Custom"><span><i class="bl"><b style="background:#7e57c2"></b><b style="background:#26c6da"></b><b style="background:#ec407a"></b><b style="background:#ffcf6b"></b><b style="background:#43a047"></b><b style="background:#fff"></b></i>Custom</span></label>
</div>
<input id="cc" type="text" placeholder="Your colors, e.g. red &amp; white, or blue + white" style="margin:10px 0 0;display:none" maxlength="80"></div>
<p class="err" id="err2"></p><button type="button" class="nx" data-go="3">Next →</button>
<button type="button" class="back" data-go="1">← Back</button>
</div>
<div class="stp" data-s="3" hidden>
<div class="card"><p class="q">Want anything else lit up?</p><p class="qs"><b>Your rough estimate is for the roofline only.</b> Tap anything else you&#8217;d like and we&#8217;ll price it with you at your free design consultation.</p>
<div class="chips" id="more">
<label><input type="checkbox" value="Wreaths"><span>🎄 Wreaths</span></label><label><input type="checkbox" value="Windows"><span>🪟 Windows</span></label>
<label><input type="checkbox" value="Bushes"><span>🌳 Bushes</span></label><label><input type="checkbox" value="Trees"><span>🌲 Trees</span></label>
<label><input type="checkbox" value="Doorways"><span>🚪 Doorways</span></label><label><input type="checkbox" value="Pathway"><span>✨ Pathway</span></label></div>
<input id="moreo" type="text" maxlength="120" placeholder="Anything else? (optional)" style="margin:10px 0 0"></div>
<p class="err" id="err3"></p><button type="button" class="nx" data-go="4">Next →</button>
<button type="button" class="back" data-go="2">← Back</button>
</div>
<div class="stp" data-s="4" hidden>
<div class="card"><p class="q">Photos of your house <span style="font-weight:600;color:#a9b0bf">(optional)</span></p><p class="qs">Front first, then any other sides you picked (up to 4). Try to fit the <b>whole side</b> in each photo.</p>
<div class="thumbs" id="thumbs"></div>
<label class="photo" id="ph"><span id="phl">📷 Add photos</span><input id="pf" type="file" accept="image/*" multiple hidden></label></div>
<p class="err" id="err4"></p><button type="button" class="nx" data-go="5">Next →</button>
<button type="button" class="skip" data-go="5">Skip photos</button>
<button type="button" class="back" data-go="3">← Back</button>
</div>
<div class="stp" data-s="5" hidden>
<div class="card"><p class="q">Where should Jude send it?</p>
<div class="row"><div><label class="f" for="n">First name</label><input id="n" type="text" autocomplete="given-name" placeholder="First"></div>
<div><label class="f" for="ln">Last name</label><input id="ln" type="text" autocomplete="family-name" placeholder="Last"></div></div>
<label class="f" for="p">Mobile phone</label><input id="p" type="tel" inputmode="numeric" autocomplete="tel" placeholder="803-555-1234">
<label class="f" for="em">Email</label><input id="em" type="email" autocomplete="email" placeholder="you@email.com">
<p class="q" style="margin-top:8px">Your address</p>
<label class="f" for="s">Street address</label><input id="s" type="text" autocomplete="off" placeholder="Start typing your address">
<div class="row"><div><label class="f" for="c">City</label><input id="c" type="text" autocomplete="address-level2" placeholder="Rock Hill"></div>
<div style="flex:.5"><label class="f" for="st">State</label><select id="st"><option>SC</option><option>NC</option></select></div>
<div style="flex:.7"><label class="f" for="z">Zip</label><input id="z" type="text" inputmode="numeric" autocomplete="postal-code" placeholder="29730"></div></div>
<input class="hp" id="hp" type="text" tabindex="-1" autocomplete="off">
<p class="q" style="margin-top:8px">How did you hear about us?</p><p class="qs">A neighbor, Google, Facebook, a yard sign…</p>
<input id="heard" type="text" maxlength="200" placeholder="e.g. Saw your lights on Main St" style="margin:6px 0 0"></div>
<p class="err" id="err"></p>
<button id="go">Send me my rough estimate →</button>
<button type="button" class="back" data-go="4">← Back</button>
</div>
</div>
<div id="ok" class="done" hidden><h2>You&#8217;re all set! 🎄</h2><p class="sub">Jude will make your mockup and rough estimate and text it to you soon.</p>
<p class="wait">While you wait, learn more about the service 👇</p>
<a class="lit" href="https://heyjudeschristmaslights.com"><span class="bulbs"><i style="--c:#ff3b3b;--d:0.00s"></i><i style="--c:#ffcf3b;--d:0.15s"></i><i style="--c:#3bff6e;--d:0.30s"></i><i style="--c:#3bb4ff;--d:0.45s"></i><i style="--c:#ff7a3b;--d:0.60s"></i><i style="--c:#c43bff;--d:0.75s"></i><i style="--c:#ff3b3b;--d:0.90s"></i><i style="--c:#ffcf3b;--d:1.05s"></i><i style="--c:#3bff6e;--d:1.20s"></i><i style="--c:#3bb4ff;--d:1.35s"></i><i style="--c:#ff7a3b;--d:1.50s"></i><i style="--c:#c43bff;--d:1.65s"></i><i style="--c:#ff3b3b;--d:1.80s"></i><i style="--c:#ffcf3b;--d:1.95s"></i><i style="--c:#3bff6e;--d:2.10s"></i><i style="--c:#3bb4ff;--d:2.25s"></i><i style="--c:#ff7a3b;--d:2.40s"></i><i style="--c:#c43bff;--d:2.55s"></i></span><span class="lt">✨ Learn more about the service ✨</span><span class="ls">Watch the magic, see real houses, and everything we handle for you →</span></a></div>
</div>
<script>
// House drawing <-> side checkboxes: tap a side on the drawing or the button, both stay in step.
(function(){
  var boxes=[].slice.call(document.querySelectorAll('#sides input'));
  var paint=function(){ [].slice.call(document.querySelectorAll('#hsvg .hs')).forEach(function(g){ var b=boxes.filter(function(x){return x.value===g.getAttribute('data-v')})[0]; g.classList.toggle('on', !!(b&&b.checked)); }); };
  [].slice.call(document.querySelectorAll('#hsvg .hs')).forEach(function(g){ g.addEventListener('click',function(){ var b=boxes.filter(function(x){return x.value===g.getAttribute('data-v')})[0]; if(b){ b.checked=!b.checked; b.dispatchEvent(new Event('change',{bubbles:true})); paint(); } }); });
  boxes.forEach(function(b){ b.addEventListener('change',paint); });
  paint();
})();

// Embedded on heyjudeslawncare.com/lights (?embed=1): no logo/title, the page sizes the frame to fit.
(function(){
  if(!/[?&]embed=1/.test(location.search)) return;
  document.documentElement.classList.add('emb');
  var last=0; function tell(){ var w=document.querySelector('.w'); var h=w?Math.ceil(w.getBoundingClientRect().height)+8:document.body.scrollHeight; if(h!==last){ last=h; try{ parent.postMessage({hjForm:'height',h:h},'*'); }catch(e){} } }
  setInterval(tell,300); window.addEventListener('load',tell); tell();
})();
// Steps: sides → color → extras → photos (optional) → your info. One question per screen.
(function(){
  var names={1:'Which sides',2:'Your colors',3:'Anything else?',4:'Photos (optional)',5:'Your info'};
  var cur=0;
  function show(n){
    if(n>cur&&cur===1&&!document.querySelectorAll('#sides input:checked').length){ var e=document.getElementById('err1'); if(e) e.textContent='Pick at least one side.'; return; }
    if(n>cur&&cur===2){ var cc=document.querySelector('#color input:checked'); if(cc&&cc.value==='Custom'&&!document.getElementById('cc').value.trim()){ var e2=document.getElementById('err2'); if(e2) e2.textContent='Tell us your colors (or pick another option).'; return; } }
    [].forEach.call(document.querySelectorAll('.err'),function(x){x.textContent=''});
    cur=n;
    [].forEach.call(document.querySelectorAll('.stp'),function(d){d.hidden=d.getAttribute('data-s')!=String(n)});
    document.getElementById('prog').hidden=n===0; document.getElementById('plabel').hidden=true; // just the bar, no step text
    document.getElementById('pbar').style.width=(n*20)+'%';
    if(n) document.getElementById('plabel').textContent=names[n];
    if(document.documentElement.classList.contains('emb')){ try{ parent.postMessage({hjForm:'top'},'*'); }catch(e){} } else window.scrollTo({top:0,behavior:'smooth'});
  }
  [].forEach.call(document.querySelectorAll('[data-go]'),function(b){b.addEventListener('click',function(){show(Number(b.getAttribute('data-go')))})});
})();

(function(){
  var photos=[];
  function $(i){return document.getElementById(i)}
  function draw(){
    $('thumbs').innerHTML=photos.map(function(p,i){return '<div><img src="'+p+'" alt=""><button type="button" data-i="'+i+'">×</button></div>'}).join('');
    $('phl').textContent=photos.length?(photos.length<4?'📷 Add more':'Max 4 photos'):'📷 Add photos';
  }
  [].forEach.call(document.querySelectorAll('#color input'),function(r){r.addEventListener('change',function(){var on=r.value==='Custom'&&r.checked;$('cc').style.display=on?'block':'none';if(on)$('cc').focus();});});
  $('p').addEventListener('input',function(){
    var d=this.value.replace(/\\D/g,''); if(d.length===11&&d[0]==='1') d=d.slice(1); d=d.slice(0,10);
    this.value=d.length>6?d.slice(0,3)+'-'+d.slice(3,6)+'-'+d.slice(6):d.length>3?d.slice(0,3)+'-'+d.slice(3):d;
  });
  $('thumbs').addEventListener('click',function(e){var i=e.target.getAttribute('data-i'); if(i!==null){photos.splice(+i,1);draw();}});
  function shrink(f){return new Promise(function(ok){var r=new FileReader(); r.onload=function(){ var im=new Image(); im.onload=function(){
      var k=Math.min(1,1400/Math.max(im.width,im.height)), c=document.createElement('canvas');
      c.width=Math.round(im.width*k); c.height=Math.round(im.height*k); c.getContext('2d').drawImage(im,0,0,c.width,c.height);
      ok(c.toDataURL('image/jpeg',.78)); }; im.onerror=function(){ok('')}; im.src=r.result; }; r.readAsDataURL(f);});}
  $('pf').addEventListener('change',function(){
    var fs=[].slice.call(this.files||[]).slice(0,4-photos.length); this.value='';
    Promise.all(fs.map(shrink)).then(function(a){photos=photos.concat(a.filter(Boolean)).slice(0,4);draw();});
  });
  $('go').addEventListener('click',function(){
    var b=this, d={ first:$('n').value.trim(), last:$('ln').value.trim(), email:$('em').value.trim(), phone:$('p').value.trim(), street:$('s').value.trim(), city:$('c').value.trim(), state:$('st').value, zip:$('z').value.trim(),
      sides:[].slice.call(document.querySelectorAll('#sides input:checked')).map(function(x){return x.value}),
      color:(document.querySelector('#color input:checked')||{}).value||'', customColor:$('cc').value.trim(), heard:($('heard')||{value:''}).value.trim(), more:[].slice.call(document.querySelectorAll('#more input:checked')).map(function(x){return x.value}), moreOther:($('moreo')||{value:''}).value.trim(), photos:photos, hp:$('hp').value };
    var digits=d.phone.replace(/\\D/g,'');
    var miss=[!d.first&&'first name',!d.last&&'last name',digits.length<10&&'mobile phone',!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(d.email)&&'email',!d.heard&&'how you heard about us'].filter(Boolean);
    if(miss.length){ $('err').textContent='Please add your '+miss.join(', ')+'.'; return; }
    if(!d.street||!d.city||!d.zip){ $('err').textContent='Please add your full address (street, city and zip).'; return; }
    if(!d.sides.length){ $('err').textContent='Pick at least one side.'; return; }
    if(d.color==='Custom'&&!d.customColor){ $('err').textContent='Tell us your colors (or pick another option).'; return; }
    $('err').textContent=''; b.disabled=true; b.textContent='Sending…';
    fetch('/api/app-state?key=lights-form',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)})
      .then(function(r){return r.json().then(function(j){ if(!r.ok) throw new Error(j.error||'Something went wrong'); return j; })})
      .then(function(){ $('form').hidden=true; $('ok').hidden=false;
        // Meta Pixel: count this as a Lead (Facebook ads optimize on it). Embedded on the website → tell the page too.
        try{ if(window.fbq) window.fbq('track','Lead',{content_name:'Christmas lights rough estimate'}); }catch(e){}
        try{ parent.postMessage({hjForm:'lead'},'*'); }catch(e){}
        if(document.documentElement.classList.contains('emb')){ try{ parent.postMessage({hjForm:'top'},'*'); }catch(e){} } else window.scrollTo(0,0); })
      .catch(function(e){ $('err').textContent=e.message+' You can also text Jude at (803) 843-0699.'; b.disabled=false; b.textContent='Send me my rough estimate →'; });
  });
})();
</script>
<script>
function hjPlaces(){
  try{
    var g=google.maps, el=document.getElementById('s');
    // Rock Hill, SC area first (about 35 miles around), US only
    var near=new g.LatLngBounds({lat:34.45,lng:-81.6},{lat:35.4,lng:-80.45});
    var ac=new g.places.Autocomplete(el,{bounds:near,strictBounds:false,componentRestrictions:{country:'us'},types:['address'],fields:['address_components']});
    ac.addListener('place_changed',function(){
      var c=(ac.getPlace()||{}).address_components||[], get=function(t,short){var x=c.filter(function(a){return a.types.indexOf(t)>=0})[0];return x?(short?x.short_name:x.long_name):''};
      var street=(get('street_number')+' '+get('route')).trim(); if(street) el.value=street;
      var city=get('locality')||get('sublocality')||get('postal_town')||get('administrative_area_level_3'); if(city) document.getElementById('c').value=city;
      var st=get('administrative_area_level_1',true), sel=document.getElementById('st');
      if(st){ if(![].some.call(sel.options,function(o){return o.value===st})){var o=document.createElement('option');o.value=o.textContent=st;sel.appendChild(o);} sel.value=st; }
      var z=get('postal_code'); if(z) document.getElementById('z').value=z;
    });
    el.addEventListener('keydown',function(e){ if(e.key==='Enter') e.preventDefault(); });
  }catch(e){}
}
</script>
<script async src="https://maps.googleapis.com/maps/api/js?key=AIzaSyB9NZOyude8C_I92b1OHqa-V09E84Vsuso&libraries=places&callback=hjPlaces"></script>
</body></html>`;

// Simple lights form (default, 12-06): just their info + how big they're thinking, like the Facebook form. ?full=1 = old multi-step form.
const LIGHTS_SIMPLE_HTML = LIGHTS_FORM_HTML.slice(0, LIGHTS_FORM_HTML.indexOf('</style>') + 8) + `</head><body><div class="w">
<h1 class="top">Explore my Christmas light options 🎄</h1><p class="sub top">Takes 30 seconds. Jude texts you back.</p>
<form id="form" class="card" onsubmit="return false">
<div class="grp">
<div class="frow"><div class="fl"><input type="text" id="n" autocomplete="given-name" placeholder=" "><label for="n">First name</label></div><div class="fl"><input type="text" id="ln" autocomplete="family-name" placeholder=" "><label for="ln">Last name</label></div></div>
<div class="fl"><input type="tel" id="p" autocomplete="tel" placeholder=" "><label for="p">Mobile number</label></div>
<div class="fl"><input type="email" id="em" autocomplete="email" placeholder=" "><label for="em">Email</label></div>
<div class="fl"><input type="text" id="s" autocomplete="street-address" placeholder=" "><label for="s"><span class="ph">Start typing your address</span><span class="lb">Address</span></label></div>
</div>
<div style="display:none"><input type="text" id="c"><select id="st"><option>SC</option><option>NC</option></select><input type="text" id="z"></div>
<style>
.grp{border:1px solid rgba(255,255,255,.28);border-radius:14px;overflow:hidden;margin-bottom:18px;background:#07090f}
.grp .frow{display:flex}.grp .frow .fl{flex:1}.grp .frow .fl+.fl{border-left:1px solid rgba(255,255,255,.22)}
.grp .fl{position:relative;border-bottom:1px solid rgba(255,255,255,.22)}.grp>.fl:last-child{border-bottom:0}
.grp .fl input{width:100%;margin:0;border:0;border-radius:0;background:transparent;color:#f6f3ee;padding:24px 14px 8px;font:16px Poppins,system-ui,sans-serif;outline:none}
.grp .fl label{position:absolute;left:14px;top:16px;color:#8b93a3;font-size:16px;pointer-events:none;transition:all .15s ease}
.grp .fl input:focus+label,.grp .fl input:not(:placeholder-shown)+label{top:6px;font-size:11px;font-weight:700;color:#00DF00}
.grp .fl:focus-within{background:rgba(0,223,0,.05)}
.pac-container{z-index:9999}
.grp .fl .lb{display:none}.grp .fl input:focus+label .ph,.grp .fl input:not(:placeholder-shown)+label .ph{display:none}.grp .fl input:focus+label .lb,.grp .fl input:not(:placeholder-shown)+label .lb{display:inline}
</style>
<p class="q" style="margin-bottom:10px">What would you like lit up?</p>
<div class="grp opts" id="wants">
<label><input type="radio" name="w" value="Just the roofline"><span class="dot"></span>Just the roofline</label>
<label><input type="radio" name="w" value="Roofline + a few extras"><span class="dot"></span>Roofline + a few extras</label>
<label><input type="radio" name="w" value="Go all out"><span class="dot"></span>Go all out 🎄</label>
</div>
<style>
.opts label{display:flex;align-items:center;gap:12px;padding:16px 14px;font-size:16px;cursor:pointer;border-bottom:1px solid rgba(255,255,255,.22);user-select:none}
.opts label:last-child{border-bottom:0}
.opts input{display:none}
.opts .dot{flex:none;width:20px;height:20px;border-radius:50%;border:2px solid rgba(255,255,255,.35)}
.opts label:has(input:checked){background:rgba(0,223,0,.08);font-weight:700}
.opts label:has(input:checked) .dot{border-color:#00DF00;background:#00DF00;box-shadow:inset 0 0 0 3px #07090f}
</style>
<input type="text" id="hp" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true">
<p id="err" class="err" style="color:#ff6b6b;font-weight:700;min-height:1em"></p>
<button type="button" id="go">Explore my options →</button>
</form>
<div id="ok" class="card" hidden style="text-align:center"><p class="q" style="font-size:22px">Got it! 🎄</p><p class="qs" style="font-size:15px">Jude will text you from (803) 843-0699.</p></div>
</div>
<style>html.emb .top{display:none}</style>
<script>
var $=function(i){return document.getElementById(i)};
(function(){
  if(!/[?&]embed=1/.test(location.search)) return;
  document.documentElement.classList.add('emb');
  var last=0; function tell(){ var w=document.querySelector('.w'); var h=w?Math.ceil(w.getBoundingClientRect().height)+8:document.body.scrollHeight; if(h!==last){ last=h; try{ parent.postMessage({hjForm:'height',h:h},'*'); }catch(e){} } }
  setInterval(tell,300); window.addEventListener('load',tell); tell();
})();
$('go').addEventListener('click',function(){
  var b=this, d={ simple:true, first:$('n').value.trim(), last:$('ln').value.trim(), email:$('em').value.trim(), phone:$('p').value.trim(), street:$('s').value.trim(), city:$('c').value.trim(), state:$('st').value, zip:$('z').value.trim(), wants:(document.querySelector('#wants input:checked')||{}).value||'', hp:$('hp').value };
  var digits=d.phone.replace(/\\D/g,'');
  var miss=[!d.first&&'first name',!d.last&&'last name',digits.length<10&&'mobile phone',!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(d.email)&&'email'].filter(Boolean);
  if(miss.length){ $('err').textContent='Please add your '+miss.join(', ')+'.'; return; }
  if(d.street.length<6){ $('err').textContent='Please add your address.'; return; }
  if(!d.wants){ $('err').textContent='Pick what you would like lit up.'; return; }
  $('err').textContent=''; b.disabled=true; b.textContent='Sending…';
  fetch('/api/app-state?key=lights-form',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)})
    .then(function(r){return r.json().then(function(j){ if(!r.ok) throw new Error(j.error||'Something went wrong'); return j; })})
    .then(function(){ $('form').hidden=true; $('ok').hidden=false;
      try{ if(window.fbq) window.fbq('track','Lead',{content_name:'Christmas lights website form'}); }catch(e){}
      try{ parent.postMessage({hjForm:'lead'},'*'); }catch(e){}
      if(document.documentElement.classList.contains('emb')){ try{ parent.postMessage({hjForm:'top'},'*'); }catch(e){} } else window.scrollTo(0,0); })
    .catch(function(e){ $('err').textContent=e.message+' You can also text Jude at (803) 843-0699.'; b.disabled=false; b.textContent='Explore my options →'; });
});
</script>
` + LIGHTS_FORM_HTML.slice(LIGHTS_FORM_HTML.indexOf('<script>\nfunction hjPlaces'));

async function handleLightsForm(req, res) {
  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=300');
    // Meta Pixel (Facebook ads): set META_PIXEL_ID on the server to turn it on. PageView on open, Lead on submit.
    const pixel = String(process.env.META_PIXEL_ID || '1884094636032408').trim(); // "Hey Jude's Website" dataset
    const base = req.query.full ? LIGHTS_FORM_HTML : LIGHTS_SIMPLE_HTML;
    const html = /^\d{6,20}$/.test(pixel)
      ? base.replace('</head>', `<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init','${pixel}');fbq('track','PageView');</script><noscript><img height="1" width="1" style="display:none" src="https://www.facebook.com/tr?id=${pixel}&ev=PageView&noscript=1"/></noscript></head>`)
      : base;
    return res.status(200).send(html);
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const b = req.body || {};
  if (b.hp) return res.json({ ok: true }); // bot filled the hidden field
  const clean = (v, n = 120) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
  const firstName = clean(b.first, 40); const lastName = clean(b.last, 40); const name = `${firstName} ${lastName}`.trim(); const email = clean(b.email, 120).toLowerCase(); let street = clean(b.street); let city = clean(b.city, 60);
  const state = /^[A-Z]{2}$/.test(String(b.state || '')) ? b.state : 'SC'; let zip = clean(b.zip, 10);
  const digits = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const sides = (Array.isArray(b.sides) ? b.sides : []).filter((x) => ['Front', 'Left side', 'Right side', 'Back'].includes(x));
  const color = b.color === 'Custom' && clean(b.customColor, 80) ? `Custom: ${clean(b.customColor, 80)}`
    : ['Warm white', 'Multicolor', 'Candy cane'].includes(b.color) ? b.color : 'Warm white';
  const photos = (Array.isArray(b.photos) ? b.photos : [b.photo]).map(String)
    .filter((x) => /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(x) && x.length < 2_500_000).slice(0, 4);
  const photo = photos[0] || '';
  const heard = clean(b.heard, 200); // "How did you hear about us?" — typed in by them
  // Extras they want beyond the roofline (priced at the design visit, not in the rough estimate)
  const more = [...(Array.isArray(b.more) ? b.more : []).filter((x) => ['Wreaths', 'Windows', 'Bushes', 'Trees', 'Doorways', 'Pathway'].includes(x)), ...(clean(b.moreOther, 120) ? [clean(b.moreOther, 120)] : [])];
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  const simple = !!b.simple;
  // One address box: if they didn't pick from the dropdown, split "123 Main St, Rock Hill, SC 29730" ourselves.
  if (simple && (!city || !zip)) { const m = String(b.street || '').split(',').map((x) => x.trim()); if (m.length >= 2) { street = m[0]; city = city || m[1]; const z = /\b(\d{5})\b/.exec(m.slice(2).join(' ')); zip = zip || (z ? z[1] : ''); } city = city || 'Rock Hill'; }
  const wants = ['Just the roofline', 'Roofline + a few extras', 'Go all out'].includes(b.wants) ? b.wants : '';
  if (!firstName || !lastName || digits.length !== 10 || !street || !city || (!simple && (!zip || !sides.length || !heard))) return res.status(400).json({ error: 'Please fill in every field (photos are optional).' });

  const pretty = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  const title = (simple ? `Christmas Lights · Website form${wants ? ` · ${wants}` : ''}` : `Christmas Lights · C9 roofline · ${sides.join(', ')} · ${color}${more.length ? ` · + ${more.join(', ')}` : ''}`).slice(0, 250);
  let clientId = ''; let propertyId = ''; let requestUrl = ''; let jobberError = '';
  try {
    const { jobberQuery } = await import('../lib/jobberClient.js');
    const found = await jobberQuery(`query($s:String){ clients(first:10, searchTerm:$s){ nodes{ id firstName lastName isArchived phones{ number } emails{ address } properties{ id } } } }`, { s: digits });
    // Reuse a client ONLY when the phone AND the first + last name match. One phone can sit on several
    // clients (a spouse, a landlord, Jude's own number on a client as a 2nd contact), so phone alone isn't enough.
    const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z]/g, '');
    const match = (found?.clients?.nodes || []).find((c) => !c.isArchived
      && norm(c.firstName) === norm(firstName) && norm(c.lastName) === norm(lastName)
      && (c.phones || []).some((p) => String(p.number).replace(/\D/g, '').slice(-10) === digits));
    if (match) {
      clientId = match.id; propertyId = match.properties?.[0]?.id || '';
      // Only ADD what's missing (their email); never change what's already on the client.
      if (!(match.emails || []).some((e) => String(e.address).toLowerCase() === email)) {
        await jobberQuery(`mutation($id:EncodedId!,$i:ClientEditInput!){ clientEdit(clientId:$id, input:$i){ userErrors{ message } } }`,
          { id: clientId, i: { emailsToAdd: [{ address: email, primary: !(match.emails || []).length, description: 'MAIN' }] } }).catch(() => null);
      }
    }
    else {
      const made = await jobberQuery(`mutation($i:ClientCreateInput!){ clientCreate(input:$i){ client{ id properties{ id } } userErrors{ message } } }`, { i: {
        firstName, lastName,
        phones: [{ number: pretty, primary: true, smsAllowed: true, description: 'MOBILE' }],
        emails: [{ address: email, primary: true, description: 'MAIN' }],
        properties: [{ address: { street1: street, city, province: state, postalCode: zip || undefined, country: 'United States' } }],
      } });
      const errs = made?.clientCreate?.userErrors || [];
      if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
      clientId = made.clientCreate.client.id; propertyId = made.clientCreate.client.properties?.[0]?.id || '';
    }
    const rq = await jobberQuery(`mutation($i:RequestCreateInput!){ requestCreate(input:$i){ request{ id jobberWebUri } userErrors{ message } } }`, { i: {
      clientId, ...(propertyId ? { propertyId } : {}), title,
    } });
    const rErrs = rq?.requestCreate?.userErrors || [];
    if (rErrs.length) throw new Error(rErrs.map((e) => e.message).join('; '));
    requestUrl = rq.requestCreate.request.jobberWebUri || '';
    // Where they heard about us → a note on their Jobber client
    const noteLines = [heard && `How they heard about us: ${heard}`, more.length && `Also interested in: ${more.join(', ')}`].filter(Boolean);
    if (noteLines.length) await jobberQuery(`mutation($id:EncodedId!,$i:ClientCreateNoteInput!){ clientCreateNote(clientId:$id, input:$i){ userErrors{ message } } }`, { id: clientId, i: { message: `Lights form:\n${noteLines.join('\n')}` } }).catch(() => null);
  } catch (err) {
    jobberError = String(err.message || err).slice(0, 300); // still save the lead in the Hub below
  }

  const db = getSupabaseAdmin();
  const { data: orgRow } = await db.from('app_state').select('org_id').like('key', 'lq-meta:%').not('org_id', 'is', null).limit(1).maybeSingle();
  const org = orgRow?.org_id ? { org_id: orgRow.org_id } : {};
  const id = `le-${Date.now()}`;
  const address = `${street}, ${city}, ${state}${zip ? ` ${zip}` : ''}`;
  // first photo = the one the estimate reads; the rest are extra angles Jude can switch to in the builder
  for (const [i, src] of photos.entries()) await db.from('app_state').upsert({ key: `le-img:${id}:${i ? `x${i}` : 'photo'}`, value: { src }, ...org }, { onConflict: 'key' });
  const meta = { id, client: name, phone: pretty, email, address, sides, color, heard, more, ...(simple ? { simple: true, wants } : {}), lines: [], notes: '', confidence: '', has: { photo: !!photo }, extraPhotos: Math.max(0, photos.length - 1),
    form: true, jobberRequestUrl: requestUrl, jobberError, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), imgStamp: Date.now() };
  const { error } = await db.from('app_state').upsert({ key: `le-meta:${id}`, value: meta, ...org }, { onConflict: 'key' });
  if (error && !requestUrl) return res.status(500).json({ error: 'Could not send. Try again.' });
  return res.json({ ok: true });
}

// ── Lights crew view ──
// GET /api/app-state?key=lights-crew&token=… → only what the crew needs for that one job.
async function handleLightsCrew(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const token = String(req.query.token || '');
  if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) return res.status(404).json({ error: 'Not found' });
  const db = getSupabaseAdmin();
  // Fast path: token → quote id index row (the scan over every quote's meta is slow on a cold start).
  let metaRow = null;
  const { data: idx } = await db.from('app_state').select('value').eq('key', `lq-crewtok:${token}`).maybeSingle();
  if (idx?.value?.id) {
    const { data: m } = await db.from('app_state').select('key, value, org_id').eq('key', `lq-meta:${idx.value.id}`).maybeSingle();
    if (m?.value?.crewToken === token) metaRow = m;
  }
  if (!metaRow) {
    const { data: m, error } = await db.from('app_state').select('key, value, org_id')
      .like('key', 'lq-meta:%').eq('value->>crewToken', token).maybeSingle();
    if (error) return res.status(500).json({ error: 'Lookup failed' });
    if (!m) return res.status(404).json({ error: 'Not found' });
    metaRow = m;
    await db.from('app_state').upsert({ key: `lq-crewtok:${token}`, value: { id: m.key.slice('lq-meta:'.length) }, ...(m.org_id ? { org_id: m.org_id } : {}) }, { onConflict: 'key' });
  }
  const q = metaRow.value;
  const id = metaRow.key.slice('lq-meta:'.length);
  // POST: the crew saves what they actually measured on the roof → its own row (the quote is never touched).
  // Body: { actual: { "<side>-<line>": "28.5", "z<side>-<jump>": "12" }, by: "name" }
  if (req.method === 'POST') {
    // Body: { actual: { "<side>-<line>": "28.5", "z<side>-<jump>": "12" }, parts: { "<side>-<line>": [pieces] }, done: { "<side>-<line>": true } }
    // Merged into what's saved, so two crew phones don't wipe each other's numbers.
    const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
    const num = (v) => /^\d{0,4}(\.\d{0,2})?$/.test(String(v ?? ''));
    const actual = Object.fromEntries(Object.entries(obj(req.body?.actual))
      .filter(([k, v]) => /^(z|c|zc)?\d{1,2}-\d{1,3}$/.test(k) && num(v))
      .slice(0, 400).map(([k, v]) => [k, String(v)]));
    const parts = Object.fromEntries(Object.entries(obj(req.body?.parts))
      .filter(([k, v]) => /^c?\d{1,2}-\d{1,3}$/.test(k) && Array.isArray(v) && v.length <= 40)
      .slice(0, 400)
      .map(([k, v]) => [k, v.map((p) => (p?.m === 's' ? { m: 's', run: num(p.run) ? String(p.run ?? '') : '', deg: num(p.deg) ? String(p.deg ?? '') : '' } : { m: 't', ft: num(p?.ft) ? String(p?.ft ?? '') : '' }))]));
    const done = Object.fromEntries(Object.entries(obj(req.body?.done))
      .filter(([k]) => /^c?\d{1,2}-\d{1,3}$/.test(k)).slice(0, 400).map(([k, v]) => [k, !!v]));
    // groups: drawn lines the crew joined into one wire — replaced whole when sent.
    const groups = Array.isArray(req.body?.groups)
      ? req.body.groups.filter((g) => Array.isArray(g)).slice(0, 200)
        .map((g) => [...new Set(g.filter((k) => /^\d{1,2}-\d{1,3}$/.test(String(k))).map(String))].slice(0, 40)).filter((g) => g.length > 1)
      : null;
    const org = metaRow.org_id ? { org_id: metaRow.org_id } : {};
    // Crew photos taken on site: one row per photo. { pic: { pid, data } } adds one, { delPic: pid } removes one.
    if (req.body?.pic) {
      const { pid, data, thumb } = req.body.pic;
      const jpg = (x) => /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(String(x)) && x.length < 4_000_000;
      if (!/^[a-z0-9]{6,16}$/.test(String(pid)) || !jpg(data) || (thumb && !jpg(thumb))) return res.status(400).json({ error: 'Bad photo' });
      const { error: ep } = await db.from('app_state').upsert({ key: `lq-crewpic:${id}:${pid}`, value: { data, ...(thumb ? { thumb } : {}) }, ...org }, { onConflict: 'key' });
      if (ep) return res.status(500).json({ error: 'Save failed' });
      return res.json({ ok: true });
    }
    if (req.body?.delPic) {
      if (!/^[a-z0-9]{6,16}$/.test(String(req.body.delPic))) return res.status(400).json({ error: 'Bad photo' });
      await db.from('app_state').delete().eq('key', `lq-crewpic:${id}:${req.body.delPic}`);
      return res.json({ ok: true });
    }
    // The strands the crew drew on their photos — replaced whole.
    // { map: { photos: [{ pid, no, w, h, lines: [{ id, s, pts: [{x,y}], a: 'male'|'in', b: 'female'|'out' }] }], seq } }
    if (req.body?.map) {
      const m = req.body.map;
      const n = (v) => Math.round(Number(v) || 0);
      const photos = (Array.isArray(m.photos) ? m.photos : []).slice(0, 60)
        .filter((p) => /^[a-z0-9]{6,16}$/.test(String(p?.pid)))
        .map((p) => ({
          pid: String(p.pid), no: Math.min(99, Math.max(1, n(p.no))), w: n(p.w), h: n(p.h),
          lines: (Array.isArray(p.lines) ? p.lines : []).slice(0, 80).map((l) => {
            const pts = (Array.isArray(l?.pts) ? l.pts : []).slice(0, 60).map((q) => ({ x: n(q?.x), y: n(q?.y) }));
            const id = Math.min(999, Math.max(0, n(l?.id)));
            if (l?.k === 'zip') return { id, k: 'zip', s: 0, a: '', b: '', pts }; // zip cord, no lights
            return { id, ...(n(l?.v) ? { v: Math.min(9, n(l.v)) } : {}), s: Math.min(999, Math.max(1, n(l?.s))), pts, a: l?.a === 'in' ? 'in' : 'male', b: l?.b === 'out' ? 'out' : l?.b === 'female' ? 'female' : '' };
          }).filter((l) => l.pts.length >= 2),
        }));
      // Merge, don't replace: two crew phones draw at once. Only the photos this phone changed
      // (m.changed = pids) or removed (m.removed) are applied on top of what's saved.
      let outPhotos = photos;
      let seq = Math.min(999, n(m.seq));
      if (Array.isArray(m.changed) || Array.isArray(m.removed)) {
        const { data: prevMap } = await db.from('app_state').select('value').eq('key', `lq-crewmap:${id}`).maybeSingle();
        const prev = Array.isArray(prevMap?.value?.photos) ? prevMap.value.photos : [];
        const changed = new Set((m.changed || []).map(String));
        const removed = new Set((m.removed || []).map(String));
        const mine = new Map(photos.map((p) => [p.pid, p]));
        outPhotos = prev.filter((p) => !removed.has(p.pid)).map((p) => (changed.has(p.pid) && mine.has(p.pid) ? mine.get(p.pid) : p));
        photos.forEach((p) => { if (changed.has(p.pid) && !outPhotos.some((q) => q.pid === p.pid)) outPhotos.push(p); });
        seq = Math.max(seq, n(prevMap?.value?.seq));
      }
      const value = { photos: outPhotos, seq, savedAt: new Date().toISOString() };
      const { error: em } = await db.from('app_state').upsert({ key: `lq-crewmap:${id}`, value, ...org }, { onConflict: 'key' });
      if (em) return res.status(500).json({ error: 'Save failed' });
      return res.json({ ok: true, map: value });
    }
    const { data: prevRow } = await db.from('app_state').select('value').eq('key', `lq-actual:${id}`).maybeSingle();
    const prev = prevRow?.value || {};
    // Step 5: crew pressed Install → saved once + ping Jude's phone.
    if (req.body?.installed) {
      if (prev.installedAt) return res.json({ ok: true, installedAt: prev.installedAt });
      const installedAt = new Date().toISOString();
      const { error: ei } = await db.from('app_state').upsert({ key: `lq-actual:${id}`, value: { ...prev, installedAt }, ...org }, { onConflict: 'key' });
      if (ei) return res.status(500).json({ error: 'Save failed' });
      try { const { sendPush } = await import('../lib/push.js'); await sendPush({ title: `🎄 Installed: ${q.client || 'lights job'}`, body: `${q.clientInfo?.address || ''} · crew pressed Install`.replace(/^ · /, ''), url: '/lights-quoter' }); } catch { /* push is best effort */ }
      return res.json({ ok: true, installedAt });
    }
    const value = {
      ...(prev.installedAt ? { installedAt: prev.installedAt } : {}),
      actual: Object.fromEntries(Object.entries({ ...(prev.actual || {}), ...actual }).filter(([, v]) => v !== '')),
      parts: { ...(prev.parts || {}), ...parts },
      done: { ...(prev.done || {}), ...done },
      groups: groups || prev.groups || [],
      by: String(req.body?.by || prev.by || '').slice(0, 40), savedAt: new Date().toISOString(),
    };
    const { error: e2 } = await db.from('app_state').upsert({ key: `lq-actual:${id}`, value, ...(metaRow.org_id ? { org_id: metaRow.org_id } : {}) }, { onConflict: 'key' });
    if (e2) return res.status(500).json({ error: 'Save failed' });
    return res.json({ ok: true, savedAt: value.savedAt });
  }
  // GET …&mimg=<supply id>&v=… → one material's picture (cached in its own row; the supplies list is big).
  if (req.query.mimg != null) {
    const mid = String(req.query.mimg).slice(0, 80); const v = String(req.query.v || '');
    const { data: c } = await db.from('app_state').select('value').eq('key', `lq-matimg:${mid}`).maybeSingle();
    let src = c?.value?.v === v ? c.value.src : '';
    if (!src) {
      const { data: sr } = await db.from('app_state').select('value').eq('key', 'greenteam-lightsSupplies').maybeSingle();
      src = (Array.isArray(sr?.value) ? sr.value : []).find((x) => x.id === mid)?.image || '';
      if (src) await db.from('app_state').upsert({ key: `lq-matimg:${mid}`, value: { v, src }, ...(metaRow.org_id ? { org_id: metaRow.org_id } : {}) }, { onConflict: 'key' });
      else return res.status(404).end();
    }
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(src);
    if (!m) return res.status(404).end();
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    return res.status(200).send(Buffer.from(m[2], 'base64'));
  }
  // GET …&aimg=<add-on id> → that sold add-on's photo.
  if (req.query.aimg != null) {
    const { data: ba } = await db.from('app_state').select('value').eq('key', `lq-ba:${id}`).maybeSingle();
    const key = (ba?.value?.addons || []).find((a) => a.id === String(req.query.aimg))?.photo || '';
    if (!/^lq-img:/.test(key)) return res.status(404).end();
    const { data: im } = await db.from('app_state').select('p:value->>src').eq('key', key).maybeSingle();
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(im?.p || '');
    if (!m) return res.status(404).end();
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    return res.status(200).send(Buffer.from(m[2], 'base64'));
  }
  // GET …&cpic=<pid> → one crew photo.
  if (req.query.cpic != null) {
    const pid = String(req.query.cpic);
    if (!/^[a-z0-9]{6,16}$/.test(pid)) return res.status(404).end();
    // &t=1 → the small thumbnail (falls back to the photo for older uploads).
    const want = req.query.t ? 'p:value->>thumb' : 'p:value->>data';
    let { data: ph } = await db.from('app_state').select(want).eq('key', `lq-crewpic:${id}:${pid}`).maybeSingle();
    if (req.query.t && !ph?.p) ({ data: ph } = await db.from('app_state').select('p:value->>data').eq('key', `lq-crewpic:${id}:${pid}`).maybeSingle());
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(ph?.p || '');
    if (!m) return res.status(404).end();
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    return res.status(200).send(Buffer.from(m[2], 'base64'));
  }
  // GET …&photo=<angle index | power>&v=… → one plan photo as an image (cached on the phone).
  if (req.query.photo != null) {
    const ix = String(req.query.photo);
    if (!/^(\d{1,2}|power)$/.test(ix)) return res.status(404).end();
    // Each photo gets its own small cached row: reading it out of the quote's all-photos row takes ~2 s a photo.
    const ckey = `lq-crewimg:${id}:${ix}`;
    const v = String(req.query.v || '');
    const { data: cached } = await db.from('app_state').select('value').eq('key', ckey).maybeSingle();
    let src = cached?.value?.v === v && v ? cached.value.src : '';
    if (!src) {
      const path = ix === 'power' ? 'p:value->>powerPhoto' : `p:value->angles->${Number(ix)}->>plain`;
      const { data: ph } = await db.from('app_state').select(path).eq('key', `lq-data:${id}`).maybeSingle();
      src = ph?.p || '';
      if (src && v) await db.from('app_state').upsert({ key: ckey, value: { v, src }, ...(metaRow.org_id ? { org_id: metaRow.org_id } : {}) }, { onConflict: 'key' });
    }
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(src);
    if (!m) return res.status(404).end();
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    return res.status(200).send(Buffer.from(m[2], 'base64'));
  }
  // The plan without photos, cached in its own small row and rebuilt only when the quote's photos row changes
  // (pulling every photo out of the database takes 5–8 s).
  // Everything else at once (supplies/measurements/map don't depend on the plan).
  const restP = Promise.all([
    db.from('app_state').select('value').eq('key', 'greenteam-lightsSupplies').maybeSingle(),
    db.from('app_state').select('value').eq('key', `lq-actual:${id}`).maybeSingle(),
    db.from('app_state').select('value').eq('key', `lq-crewmap:${id}`).maybeSingle(),
    db.from('app_state').select('value').eq('key', `lq-ba:${id}`).maybeSingle(),
    db.from('app_state').select('value').eq('key', `lq-jq:${id}`).maybeSingle(),
  ]);
  const [{ data: stampRow }, { data: cacheRow }] = await Promise.all([
    db.from('app_state').select('updated_at').eq('key', `lq-data:${id}`).maybeSingle(),
    db.from('app_state').select('value').eq('key', `lq-crewplan:${id}`).maybeSingle(),
  ]);
  const stamp = String(stampRow?.updated_at || '');
  let plan = cacheRow?.value && cacheRow.value.stamp === stamp && stamp && cacheRow.value.sides?.length ? cacheRow.value : null;
  if (!plan) {
    const { data: photoRow, error: photoErr } = await db.from('app_state').select('value').eq('key', `lq-data:${id}`).maybeSingle();
    const v = photoRow?.value || {};
    plan = {
      stamp,
      hasPower: !!v.powerPhoto,
      sides: (v.angles || []).map((a, ai) => ({ a, ai })).filter(({ a }) => a.plain).map(({ a, ai }) => ({
        ai, w: a.w, h: a.h, lines: a.lines || [], jumps: a.jumps || [], outlets: a.outlets || [], inlines: a.inlines || [],
      })),
    };
    // Only cache a good read: a failed/timed-out read cached as 0 sections and the crew saw no plan (Joe Connelly 11-24).
    if (stamp && !photoErr && photoRow && (plan.sides.length || !(v.angles || []).length)) {
      const org = metaRow.org_id ? { org_id: metaRow.org_id } : {};
      await db.from('app_state').upsert({ key: `lq-crewplan:${id}`, value: plan, ...org }, { onConflict: 'key' });
      // We already have every photo in hand: cache each one in its own row so the crew's photos load fast.
      const pics = [...plan.sides.map(({ ai }) => [String(ai), v.angles[ai].plain]), ...(v.powerPhoto ? [['power', v.powerPhoto]] : [])];
      await db.from('app_state').upsert(pics.map(([ix, src]) => ({ key: `lq-crewimg:${id}:${ix}`, value: { v: stamp, src }, ...org })), { onConflict: 'key' });
    }
  }
  const photoUrl = (ix) => `/api/app-state?key=lights-crew&token=${encodeURIComponent(token)}&photo=${ix}&v=${encodeURIComponent(stamp)}`;
  const [{ data: suppliesRow }, { data: actualRow }, { data: mapRow }, { data: baRow }, { data: jqRow }] = await restP;
  // Add-ons the client said yes to (the Jobber quote's list when it was made, else the ones switched on).
  const yesAddons = jqRow?.value?.addons;
  const addons = (baRow?.value?.addons || []).filter((a) => (Array.isArray(yesAddons) ? yesAddons.includes(a.id) : a.on))
    .map((a) => ({ id: a.id, label: a.label || '', sub: a.sub || '', strands: a.strands || '', photo: a.photo ? `/api/app-state?key=lights-crew&token=${encodeURIComponent(token)}&aimg=${encodeURIComponent(a.id)}&v=${encodeURIComponent(a.photo.split(':').pop())}` : '' }));
  const supplies = Array.isArray(suppliesRow?.value) ? suppliesRow.value : [];
  // Same as the quote screen: a timer + 10 male / 10 female plugs (black) unless the quote already has that kind.
  const mats = { ...(q.materials || {}) };
  const nameOf = (id) => supplies.find((s) => s.id === id)?.name || '';
  [[/timer/i, 1], [/\bmale\b/i, 10, /female/i], [/female/i, 10]].forEach(([re, qty, not]) => {
    const match = (n) => re.test(n) && !(not && not.test(n));
    if (Object.keys(mats).some((id) => match(nameOf(id)))) return;
    const it = supplies.find((s) => match(s.name) && /black/i.test(s.name)) || supplies.find((s) => match(s.name));
    if (it) mats[it.id] = qty;
  });
  // Pictures go by URL (cached on the phone), not inside the JSON. v changes when the picture does.
  const imgUrl = (itemId, img) => {
    if (!img) return '';
    if (!/^data:/.test(img)) return img;
    let h = 0; for (let i = 0; i < img.length; i += 97) h = (h * 31 + img.charCodeAt(i)) | 0;
    return `/api/app-state?key=lights-crew&token=${encodeURIComponent(token)}&mimg=${encodeURIComponent(itemId)}&v=${img.length}-${(h >>> 0).toString(36)}`;
  };
  const materials = Object.entries(mats)
    .filter(([, qty]) => Number(qty) > 0)
    .map(([itemId, qty]) => {
      const it = supplies.find((s) => s.id === itemId);
      return { id: itemId, name: it?.name || itemId, unit: it?.unit || 'ea', qty: Number(qty), image: imgUrl(itemId, it?.image), note: q.matNotes?.[itemId] || '' };
    });
  const sides = plan.sides.map(({ ai, ...sd }) => ({ plain: photoUrl(ai), ...sd }));
  res.setHeader('Cache-Control', 'no-store');
  return res.json({
    client: q.client || '',
    address: [q.clientInfo?.address, q.clientInfo?.city, q.clientInfo?.state === 'South Carolina' ? 'SC' : q.clientInfo?.state].filter(Boolean).join(', '),
    installDate: q.installDate || '',
    takedownDate: q.takedownDate || '',
    power: q.power || '',
    powerPhoto: plan.hasPower ? photoUrl('power') : '',
    gutterGuard: q.disc?.gutterGuard || '',
    style: q.style || '',
    customColor: q.customColor || '',
    extras: q.extras || [],
    addons,
    perks: (baRow?.value?.perks || []).map((x) => ({ title: x.title || '', sub: x.sub || '', cat: x.cat || '' })),
    materials,
    sides,
    actual: actualRow?.value?.actual || {},
    parts: actualRow?.value?.parts || {},
    done: actualRow?.value?.done || {},
    groups: actualRow?.value?.groups || [],
    wire: q.wire || '',
    crewMap: mapRow?.value || { photos: [], seq: 0 },
    actualSavedAt: actualRow?.value?.savedAt || '',
    installedAt: actualRow?.value?.installedAt || '',
    // Install time goal: labor = 14% of the job, at $20/man-hour (no prices sent to the crew, just hours).
    installManHours: Number(q.total || q.calcTotal) > 0 ? Math.round(((Number(q.total || q.calcTotal) * 0.14) / 20) * 10) / 10 : 0,
  });
}

export default async function handler(req, res) {
  try {
    // Team auth: POST to /api/app-state?key=team-auth OR POST to /api/team-auth
    if (req.method === 'POST' && (req.query.key === 'team-auth' || req.url?.includes('team-auth'))) {
      return handleTeamAuth(req, res);
    }

    // GHL proxy: any method to /api/app-state?key=ghl&action=...
    if (req.query.key === 'ghl') {
      return ghlHandler(req, res);
    }

    // Bushes-only lights quote: client link /bushes/<token> + owner save (lib/bushPresent.js)
    if (req.query.key === 'bush-present') {
      return handleBushPresent(req, res);
    }
    // Crew view (no login): one lights job's plan + materials, by its secret crew token. No prices.
    if (req.query.key === 'lights-crew') {
      return handleLightsCrew(req, res);
    }
    // C9 roofline lead form (no login): /lights-start.
    // Address autocomplete for the quote form (Google Places, ~0.2s). GET ?key=addr&q=… → suggestions; &id=… → street/city/zip.
    if (req.query.key === 'addr') {
      const o = String(req.headers.origin || '');
      if (/^https:\/\/(www\.)?heyjudeslawncare\.com$|^https:\/\/hub\.heyjudeslawncare\.com$|^http:\/\/localhost(:\d+)?$/.test(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
      const KEY = process.env.GOOGLE_PLACES_KEY || 'AIzaSyB9NZOyude8C_I92b1OHqa-V09E84Vsuso';
      const H = { 'Content-Type': 'application/json', 'X-Goog-Api-Key': KEY, Referer: 'https://hub.heyjudeslawncare.com/' };
      const tok = String(req.query.s || '').slice(0, 64);
      try {
        if (req.query.id) {
          const r = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(String(req.query.id).slice(0, 200))}${tok ? `?sessionToken=${encodeURIComponent(tok)}` : ''}`, { headers: { ...H, 'X-Goog-FieldMask': 'addressComponents' }, signal: AbortSignal.timeout(5000) });
          const d = await r.json();
          const c = (t) => (d.addressComponents || []).find((x) => (x.types || []).includes(t));
          const street = [c('street_number')?.longText, c('route')?.shortText].filter(Boolean).join(' ');
          return res.json({ street, city: (c('locality') || c('sublocality') || c('administrative_area_level_3'))?.longText || '', zip: c('postal_code')?.longText || '', st: c('administrative_area_level_1')?.shortText || '' });
        }
        const q = String(req.query.q || '').slice(0, 120);
        if (q.length < 3) return res.json({ list: [] });
        const r = await fetch('https://places.googleapis.com/v1/places:autocomplete', { method: 'POST', headers: H, signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ input: q, includedRegionCodes: ['us'], includedPrimaryTypes: ['street_address', 'premise', 'subpremise', 'route'], ...(tok ? { sessionToken: tok } : {}),
            locationBias: { circle: { center: { latitude: 34.92, longitude: -81.03 }, radius: 50000 } } }) });
        const d = await r.json();
        const list = (d.suggestions || []).map((x) => x.placePrediction).filter(Boolean).slice(0, 5)
          .map((p) => ({ id: p.placeId, main: p.structuredFormat?.mainText?.text || p.text?.text || '', sub: (p.structuredFormat?.secondaryText?.text || '').replace(/, USA$/, '') }));
        return res.json({ list });
      } catch (e) { return res.json({ list: [], error: e.message }); }
    }
    // Our quote form on its own page (hub.heyjudeslawncare.com/get-quote): same widget as the website, faster than Jobber's.
    if (req.query.key === 'get-quote-page') {
      const mo = new Date().getMonth(); const pfp = mo >= 8 || mo === 0 ? '/holiday-logo.png' : '/logo.png';
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Free Quote · Hey Jude's</title><meta name="description" content="Get a free quote from Hey Jude's in Rock Hill, SC.">
<link rel="icon" href="/favicon.png"><link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;700;900&display=swap" rel="stylesheet">
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(120% 50% at 50% 0%,#1d3a57 0%,#0F2236 60%,#0a1826 100%);font-family:Inter,system-ui,sans-serif;padding:18px 14px 40px}
.top{max-width:620px;margin:0 auto 14px;display:flex;align-items:center;gap:12px;color:#fff}.top img{width:54px;height:54px;border-radius:50%;background:#0F2236;box-shadow:0 0 0 3px #8BC53F;object-fit:contain;padding:3px}
.top h1{font-size:20px;font-weight:900;margin:0}.top p{margin:2px 0 0;color:#b8c7d9;font-size:13px}.top a{margin-left:auto;color:#b8c7d9;font-size:13px;text-decoration:none;font-weight:700}
.card{max-width:620px;margin:0 auto;background:#fff;border-radius:22px;padding:18px;box-shadow:0 16px 50px rgba(0,0,0,.4)}</style></head><body>
<div class="top"><img src="${pfp}" alt="Hey Jude's"><div><h1>Get a free quote</h1><p>Takes about 30 seconds · (803) 902-7447</p></div><a href="/links">‹ Back</a></div>
<div class="card"><div id="hj-qf"></div></div>
<script src="/quote-form.js" defer></script></body></html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.status(200).send(html);
    }
    // Link-in-bio page (hub.heyjudeslawncare.com/links): one link for Instagram + Facebook bios.
    if (req.query.key === 'links-page') {
      // Live Google rating + review count (Places API, refreshed at most every 12h, saved in app_state google-rating).
      const PLACE = 'ChIJ6ULx_zvnsW4R1iEO631OEXA';
      let g = null;
      try {
        const db = getSupabaseAdmin();
        const { data: gr } = await db.from('app_state').select('value').eq('key', 'google-rating').maybeSingle();
        g = gr?.value || null;
        // Same Google key the Hub's maps already use (the page itself is public, so is this key).
        const PLACES_KEY = process.env.GOOGLE_PLACES_KEY || 'AIzaSyB9NZOyude8C_I92b1OHqa-V09E84Vsuso';
        if (PLACES_KEY && (!g?.at || Date.now() - new Date(g.at) > 12 * 3600e3)) {
          const r = await fetch(`https://places.googleapis.com/v1/places/${PLACE}`, { headers: { 'X-Goog-Api-Key': PLACES_KEY, 'X-Goog-FieldMask': 'rating,userRatingCount', Referer: 'https://hub.heyjudeslawncare.com/' }, signal: AbortSignal.timeout(5000) });
          const d = await r.json();
          if (r.ok && d.userRatingCount) {
            g = { rating: d.rating, count: d.userRatingCount, at: new Date().toISOString() };
            const org = (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
            await db.from('app_state').upsert({ key: 'google-rating', value: g, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
          }
        }
      } catch { /* show the plain badge */ }
      const ratingText = g?.count ? `${Number(g.rating || 5).toFixed(1)} · ${g.count} Google reviews` : '5.0 on Google · read reviews';
      const m = new Date().getMonth(); const lightsSeason = m >= 8 || m === 0; // Sept–Jan: Christmas lights on top
      const src = 'src=bio';
      const form = (service) => `/get-quote?heard=${encodeURIComponent('Facebook or Instagram post')}${service ? `&service=${encodeURIComponent(service)}` : ''}`;
      // Clean line icons (no emoji) in tinted badges.
      const IC = {
        tree: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 7 10h3l-4 6h12l-4-6h3z"/><path d="M12 16v5"/></svg>',
        leaf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.5 19 2c1 2 2 4.2 2 8 0 5.5-4.8 10-10 10Z"/><path d="M2 21c0-3 1.9-5.4 5.1-6"/></svg>',
        phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2Z"/></svg>',
        chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
        arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
      };
      const btn = (href, icon, title, sub, tone, img) => `<a class="b ${tone}" href="${href}" style="--img:url('${img}')"><span class="t"><b>${title}</b></span><span class="a">${IC.arrow}</span></a>`;
      const lights = btn(`https://heyjudeschristmaslights.com/?${src}`, 'tree', 'Christmas lights', 'How it works, our installs + free mockup', 'red', '/bio-lights.jpg?v=3');
      const rest = btn(`https://heyjudeslawncare.com/?${src}`, 'leaf', 'Landscaping', 'Beds, mulch, pine needles, plants', 'green', '/bio-land.jpg?v=2');
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Hey Jude's · Rock Hill, SC</title>
<meta name="description" content="Free quotes for landscaping and Christmas lights in Rock Hill, SC and surrounding areas.">
<meta property="og:title" content="Hey Jude's"><meta property="og:description" content="Get a free quote: landscaping and Christmas lights."><meta property="og:image" content="https://hub.heyjudeslawncare.com/logo.png">
<link rel="icon" href="/favicon.png"><link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;600;800;900&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0}body{min-height:100vh;background:#0B1B2B radial-gradient(90% 55% at 50% 0%,#1B3550 0%,rgba(11,27,43,0) 100%);color:#fff;font-family:Inter,system-ui,sans-serif;display:flex;justify-content:center;padding:36px 18px 44px}
.w{width:100%;max-width:400px;text-align:center}
.logo{width:128px;height:128px;border-radius:50%;background:#0F2236;box-shadow:0 0 0 3px #8BC53F,0 14px 40px rgba(0,0,0,.45);object-fit:contain;padding:8px}
h1{font-size:26px;font-weight:900;margin-top:18px;letter-spacing:-.4px}.sub{color:#9fb2c8;font-size:14px;margin-top:4px}
.stars{display:inline-flex;gap:7px;align-items:center;margin-top:14px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);padding:7px 14px;border-radius:999px;font-size:13px;font-weight:600;color:#e6edf5;text-decoration:none}.stars span{color:#FFC94A;letter-spacing:1px;font-size:12px}
.stack{display:flex;flex-direction:column;gap:12px;margin-top:26px}
.cta{position:relative;overflow:hidden;display:block;padding:19px;border-radius:18px;background:linear-gradient(135deg,#9BD54A,#7CB82F);color:#0B1B2B;font-weight:900;font-size:18px;text-decoration:none;box-shadow:0 10px 28px rgba(139,197,63,.28);transition:transform .15s}.cta:hover{transform:translateY(-2px)}.cta small{display:block;font-weight:600;font-size:12px;opacity:.7;margin-top:2px}
.cta::after{content:"";position:absolute;top:0;left:-60%;width:40%;height:100%;background:linear-gradient(100deg,transparent,rgba(255,255,255,.55),transparent);transform:skewX(-20deg);animation:sh 3.2s ease-in-out infinite}@keyframes sh{0%,55%{left:-60%}100%{left:130%}}
.bulbs{display:flex;justify-content:center;gap:16px;height:22px;margin:-8px 0 10px;position:relative}.bulbs::before{content:"";position:absolute;left:8%;right:8%;top:4px;height:10px;border-bottom:2px solid #2b3b2b;border-radius:0 0 50% 50%}
.bulbs i{width:9px;height:13px;border-radius:50% 50% 45% 45%;margin-top:9px;animation:tw 1.6s ease-in-out infinite;box-shadow:0 0 10px currentColor;background:currentColor}
.bulbs i:nth-child(4n+1){color:#ff4d5e}.bulbs i:nth-child(4n+2){color:#ffd166;animation-delay:.4s}.bulbs i:nth-child(4n+3){color:#4dd47f;animation-delay:.8s}.bulbs i:nth-child(4n){color:#5aa9ff;animation-delay:1.2s}
@keyframes tw{0%,100%{opacity:1;filter:brightness(1.2)}50%{opacity:.35;filter:brightness(.7)}}
.w>*{animation:up .6s both}.w>*:nth-child(2){animation-delay:.05s}.w>*:nth-child(3){animation-delay:.1s}.w>*:nth-child(4){animation-delay:.15s}.w>*:nth-child(5){animation-delay:.2s}.w>*:nth-child(6){animation-delay:.25s}@keyframes up{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
.b{position:relative;overflow:hidden;display:flex;align-items:flex-end;gap:12px;text-align:left;min-height:118px;padding:16px;border-radius:20px;border:1px solid rgba(255,255,255,.14);color:#fff;text-decoration:none;isolation:isolate;box-shadow:0 12px 30px rgba(0,0,0,.35);transition:transform .25s,box-shadow .25s}
.b::before{content:"";position:absolute;inset:0;z-index:-2;background:var(--img) center/cover;transform:scale(1.02);transition:transform .6s}.b::after{content:"";position:absolute;inset:0;z-index:-1;background:linear-gradient(180deg,rgba(8,20,32,.05) 0%,rgba(8,20,32,.78) 100%)}
.b:hover{transform:translateY(-3px);box-shadow:0 18px 40px rgba(0,0,0,.45)}.b:hover::before{transform:scale(1.08)}
.b.red::before{background-position:center 47%}.b.green::before{background-position:center 55%}.b.red{box-shadow:0 12px 34px rgba(224,64,80,.25)}.b.green{box-shadow:0 12px 34px rgba(139,197,63,.2)}
.i{flex:none;width:40px;height:40px;border-radius:12px;display:flex;align-items:center;justify-content:center;backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}.i svg{width:20px;height:20px}
.i.red{background:rgba(179,18,31,.75);color:#fff}.i.green{background:rgba(110,168,40,.8);color:#fff}
.t{flex:1;min-width:0}.t b{display:block;font-size:21px;font-weight:900;letter-spacing:-.3px;text-shadow:0 2px 12px rgba(0,0,0,.5)}.t small{display:block;color:#9fb2c8;font-size:13px;margin-top:2px}
.a{flex:none;width:34px;height:34px;border-radius:50%;background:rgba(255,255,255,.18);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);color:#fff;display:flex;align-items:center;justify-content:center;transition:transform .25s}.b:hover .a{transform:translateX(3px)}.a svg{width:18px;height:18px}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}.row a{display:flex;align-items:center;justify-content:center;gap:8px;padding:13px;border-radius:14px;border:1px solid rgba(255,255,255,.12);color:#e6edf5;text-decoration:none;font-weight:700;font-size:14.5px;transition:background .15s}.row a:hover{background:rgba(255,255,255,.06)}.row svg{width:17px;height:17px;color:#9fd65a}
.site{display:inline-block;margin-top:22px;color:#9fb2c8;font-size:14px;font-weight:600;text-decoration:none;border-bottom:1px solid rgba(159,178,200,.35);padding-bottom:2px}.site:hover{color:#fff}
.foot{color:#6f86a0;font-size:12.5px;margin-top:28px}.foot a{color:#9fb2c8;text-decoration:none;font-weight:600}
</style></head><body><div class="w">
<img class="logo" src="${lightsSeason ? '/holiday-logo.png' : '/logo.png'}" alt="Hey Jude's">
<h1>Hey Jude's</h1>
<a class="stars" href="https://search.google.com/local/reviews?placeid=ChIJ6ULx_zvnsW4R1iEO631OEXA"><span>★★★★★</span> ${ratingText}</a>
<div class="stack">
<a class="cta" href="${form('')}">Get my FREE quote<small>Form takes about 30 seconds</small></a>
${lightsSeason ? lights + rest : rest + lights}
<div class="row"><a href="tel:+18039027447">${IC.phone} Call</a><a href="sms:+18039027447">${IC.chat} Text</a></div>
</div>
<a class="site" href="https://heyjudeslawncare.com/?${src}">See our website →</a>
</div></body></html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.status(200).send(html);
    }
    if (req.query.key === 'lights-form') {
      return handleLightsForm(req, res);
    }
    // Website quote form (heyjudeslawncare.com/quote) + its photos.
    if (req.query.key === 'meta-leads') { const { handleMetaLeadsWebhook } = await import('../lib/metaLeads.js'); return handleMetaLeadsWebhook(req, res); }
    if (req.query.key === 'quote-form') { const { handleQuoteForm } = await import('../lib/quoteForm.js'); return handleQuoteForm(req, res); }
    if (req.query.key === 'quote-img') { const { handleQuoteImg } = await import('../lib/quoteForm.js'); return handleQuoteImg(req, res); }
    // Lights price-range estimate (no login): /estimate/:token.
    if (req.query.key === 'estimate-page') {
      return handleEstimatePage(req, res);
    }
    if (req.query.key === 'lights-estimate') {
      return handleLightsEstimate(req, res);
    }
    // Qualification price range (no login): /range/:token.
    // AI Agents page: GET list + settings + log; POST { id, on } or { run: id }  (owner only)
    if (req.query.key === 'ai-agents-api') {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const { data: who } = tok ? await getSupabaseAdmin().auth.getUser(tok) : { data: null };
      if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Owner only' });
      const A = await import('../lib/agents.js');
      const db = getSupabaseAdmin();
      if (req.method === 'POST' && req.body?.run) return res.json(await A.runAgent(String(req.body.run)));
      if (req.method === 'POST' && req.body?.id) {
        const s0 = await A.agentSettings(db);
        const v = { ...s0, [String(req.body.id)]: { ...(s0[req.body.id] || {}), on: !!req.body.on } };
        const { data: o } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
        await db.from('app_state').upsert({ key: 'ai-agents', value: v, ...(o?.org_id ? { org_id: o.org_id } : {}) }, { onConflict: 'key' });
      }
      // Subscription watch: Keep / Cancel / clear on one item.
      if (req.method === 'POST' && req.body?.bill) {
        const { data: bw } = await db.from('app_state').select('value').eq('key', 'bills-watch').maybeSingle();
        const items = { ...(bw?.value?.items || {}) }; const k = String(req.body.bill);
        if (items[k]) {
          if (req.body.decision === 'remove') delete items[k];
          else items[k] = { ...items[k], decision: ['keep', 'cancel', 'canceled'].includes(req.body.decision) ? req.body.decision : '' };
          await db.from('app_state').update({ value: { ...(bw.value || {}), items } }).eq('key', 'bills-watch');
        }
      }
      const { data: bwRow } = await db.from('app_state').select('value').eq('key', 'bills-watch').maybeSingle();
      const settings = await A.agentSettings(db);
      const { data: lg } = await db.from('app_state').select('value').eq('key', 'ai-agents-log').maybeSingle();
      const { data: sp } = await db.from('app_state').select('value').eq('key', 'speed-report').maybeSingle();
      return res.json({ agents: A.AGENTS.map(({ run, ...a }) => ({ ...a, scheduled: !!run && !a.manual, runnable: !!run, on: settings[a.id]?.on ?? a.defaultOn ?? true })), log: Array.isArray(lg?.value) ? lg.value : [], bills: bwRow?.value || null, speed: sp?.value || null });
    }
    // Social auto-post (owner): GET ?key=social-post → accounts + posts (and finishes anything due)
    //   POST { action:'create', ideaId, title, videoUrl, captions, targets:[{platform,accountId}], at } | { action:'cancel', id }
    if (req.query.key === 'social-post') {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const { data: who } = tok ? await getSupabaseAdmin().auth.getUser(tok) : { data: null };
      if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Owner only' });
      const S = await import('../lib/social.js');
      try {
        if (req.method === 'POST' && req.body?.action === 'create') return res.json({ post: await S.createPost(req.body) });
        if (req.method === 'POST' && req.body?.action === 'cancel') await S.cancelPost(String(req.body.id || ''));
        // Analytics: the saved snapshot right away (?past=1), or fresh numbers (?past=fresh, ~3s).
        if (req.method === 'GET' && req.query.past) {
          const snap = req.query.past === 'fresh' ? null : await S.cachedVideos();
          const v = snap || await S.refreshVideos();
          return res.json({ videos: v.videos, at: v.at });
        }
        // Claude looks at past videos (captions, numbers, thumbnails of the best + worst) and says what's working.
        if (req.method === 'POST' && req.body?.action === 'analyze') {
          const vids = ((await S.cachedVideos())?.videos || await S.pastVideos()).filter((v) => v.views != null || v.likes != null);
          if (!vids.length) return res.status(400).json({ error: 'No past videos with numbers yet.' });
          const score = (v) => v.views ?? (v.likes || 0) * 20;
          const ranked = [...vids].sort((a, b) => score(b) - score(a));
          const pics = [...ranked.slice(0, 5), ...ranked.slice(-4)].filter((v, i, a) => v.thumb && a.indexOf(v) === i);
          const table = ranked.map((v, i) => `#${i + 1} ${v.platform} ${v.kind} ${String(v.date).slice(0, 10)} · views ${v.views ?? '?'} · reach ${v.reach ?? '?'} · likes ${v.likes ?? '?'} · comments ${v.comments ?? '?'} · shares ${v.shares ?? '?'} · saves ${v.saves ?? '?'} · avg watch ${v.avgWatch ?? '?'}s${v.length ? ` of ${v.length}s` : ''}${v.hold3 != null ? ` · ${v.hold3}% watched past halfway (retention)` : ''}\nCaption: ${String(v.caption).replace(/\s+/g, ' ').slice(0, 300) || '(none)'}`).join('\n\n');
          const { default: Anthropic } = await import('@anthropic-ai/sdk');
          const SCHEMA = { type: 'object', additionalProperties: false, required: ['summary', 'working', 'not_working', 'next_videos'], properties: {
            summary: { type: 'string' }, working: { type: 'array', items: { type: 'string' } }, not_working: { type: 'array', items: { type: 'string' } },
            next_videos: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['title', 'hook', 'why'], properties: { title: { type: 'string' }, hook: { type: 'string' }, why: { type: 'string' } } } } } };
          const content = [{ type: 'text', text: `Past social posts for Hey Jude's Lawn Care (Rock Hill SC lawn care + Christmas lights), ranked best to worst:\n\n${table}\n\nThumbnails of the top and bottom videos follow (in rank order).` }];
          // Meta's image servers block outside fetchers, so download the thumbnails here and send them inline.
          const imgs = await Promise.all(pics.slice(0, 9).map(async (v) => {
            try {
              const r = await fetch(v.thumb, { signal: AbortSignal.timeout(8000) });
              const type = (r.headers.get('content-type') || 'image/jpeg').split(';')[0];
              if (!r.ok || !/^image\/(jpeg|png|gif|webp)$/.test(type)) return null;
              const buf = Buffer.from(await r.arrayBuffer());
              return buf.length < 4e6 ? { v, type, data: buf.toString('base64') } : null;
            } catch { return null; }
          }));
          for (const x of imgs.filter(Boolean)) content.push({ type: 'text', text: `Thumbnail: #${ranked.indexOf(x.v) + 1} (${x.v.platform}, ${x.v.views ?? '?'} views)` }, { type: 'image', source: { type: 'base64', media_type: x.type, data: x.data } });
          const r = await new Anthropic().beta.messages.create({
            model: 'claude-opus-5-5', max_tokens: 4000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
            output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
            system: 'You are a short-form video coach for a small local service business. Be concrete and plain-spoken (the owner reads at a glance). Compare winners vs losers: topic, first words of the caption (the hook proxy; you cannot hear the audio), thumbnail/first frame, length, watch time, post timing, season. Small sample sizes: say so, don\'t overclaim. working / not_working: 3-6 short bullets each. next_videos: 5 specific video ideas with a hook line, based on what worked. Say "clients", never "customers".',
            messages: [{ role: 'user', content }],
          });
          return res.json({ analysis: JSON.parse(r.content.find((x) => x.type === 'text')?.text || '{}'), count: vids.length });
        }
        const [accounts, due] = await Promise.all([
          S.socialAccounts(!!req.query.fresh).then(S.publicAccounts).catch((e) => ({ error: e.message })),
          S.processDue().catch(() => null),
        ]);
        return res.json({ accounts: Array.isArray(accounts) ? accounts : [], accountsError: accounts.error || '', posts: due?.posts || await S.listPosts() });
      } catch (e) { return res.status(500).json({ error: e.message }); }
    }
    // Social studio (owner): POST ?key=social-ai { action: 'upload-url', name } → signed upload to social-videos
    //                        { action: 'hooks', title, script, format, notes } → Claude hooks + captions per platform
    if (req.query.key === 'social-ai' && req.method === 'POST') {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const { data: who } = tok ? await getSupabaseAdmin().auth.getUser(tok) : { data: null };
      if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Owner only' });
      const b = req.body || {};
      if (b.action === 'upload-url') {
        const safe = String(b.name || 'video.mp4').replace(/[^\w.-]+/g, '-').slice(-60);
        const path = `${new Date().toISOString().slice(0, 10)}/${Date.now().toString(36)}-${safe}`;
        const { data, error } = await getSupabaseAdmin().storage.from('social-videos').createSignedUploadUrl(path);
        if (error) return res.status(500).json({ error: error.message });
        const { data: pub } = getSupabaseAdmin().storage.from('social-videos').getPublicUrl(path);
        return res.json({ path, token: data.token, url: pub.publicUrl });
      }
      if (b.action === 'hooks') {
        const { default: Anthropic } = await import('@anthropic-ai/sdk');
        const SCHEMA = { type: 'object', additionalProperties: false, required: ['hooks', 'captions'], properties: {
          hooks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text', 'style', 'score', 'why'], properties: {
            text: { type: 'string' }, style: { type: 'string', enum: ['curiosity', 'result-first', 'pattern-break', 'question', 'local', 'story', 'number'] },
            score: { type: 'integer' }, why: { type: 'string' } } } },
          captions: { type: 'object', additionalProperties: false, required: ['instagram', 'facebook', 'tiktok', 'youtube_title', 'youtube'], properties: {
            instagram: { type: 'string' }, facebook: { type: 'string' }, tiktok: { type: 'string' }, youtube_title: { type: 'string' }, youtube: { type: 'string' } } },
        } };
        const r = await new Anthropic().beta.messages.create({
          model: 'claude-opus-5-5', max_tokens: 3000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
          output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
          system: `You write short-form video hooks and captions for Hey Jude's Lawn Care (Rock Hill / York County SC: lawn maintenance, leaf cleanups, landscaping, Christmas light installs). Phone (803) 902-7447. Audience: local homeowners scrolling Reels/TikTok/Shorts/Facebook.
Hooks: the first 1–3 seconds, spoken or on-screen text, max ~12 words, no clickbait lies, no "free", no promises the business can't always keep. Give 5 different styles. score = your honest 1–10 guess of how well it stops the scroll; why = one short sentence.
Captions: one or two short sentences, plain words, end with the phone number on IG/FB/TikTok; a few local hashtags (#rockhillsc #yorkcountysc …) on IG/TikTok only. YouTube Shorts: a title under 70 chars + a one-line description. Say "clients", never "customers".`,
          messages: [{ role: 'user', content: `Video idea: ${String(b.title || '').slice(0, 300)}\nFormat: ${b.format || 'video'}\nScript / notes: ${String(b.script || '').slice(0, 2000) || '(none)'}${b.notes ? `\nPast results to learn from: ${String(b.notes).slice(0, 2000)}` : ''}` }],
        });
        if (r.stop_reason === 'refusal') return res.status(422).json({ error: 'Claude declined this one.' });
        return res.json(JSON.parse(r.content.find((x) => x.type === 'text')?.text || '{}'));
      }
      return res.status(400).json({ error: 'Unknown action' });
    }
    // Speed check: POST ?key=perf-log { load } | { errors } from any logged-in Hub device.
    if (req.query.key === 'perf-log' && req.method === 'POST') {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const { data: who } = tok ? await getSupabaseAdmin().auth.getUser(tok) : { data: null };
      if (!who?.user) return res.status(401).json({ error: 'Log in' });
      const db = getSupabaseAdmin();
      const { data: row } = await db.from('app_state').select('value, org_id').eq('key', 'perf-log').maybeSingle();
      const v = { loads: [], errors: [], ...(row?.value || {}) };
      const at = new Date().toISOString();
      const user = String(who.user.user_metadata?.name || who.user.email || '').split('@')[0].slice(0, 30);
      const L = req.body?.load;
      if (L && typeof L === 'object') {
        const num = (x) => (Number.isFinite(Number(x)) ? Math.round(Number(x)) : null);
        v.loads = [{ at, user, page: String(L.page || '').slice(0, 80), shown: num(L.shown), data: num(L.data), kb: num(L.kb), phone: !!L.phone, app: !!L.app, net: String(L.net || '').slice(0, 10) }, ...v.loads].slice(0, 300);
      }
      if (Array.isArray(req.body?.errors)) {
        v.errors = [...req.body.errors.slice(0, 5).map((e) => ({ at, user, msg: String(e?.msg || '').slice(0, 300), where: String(e?.where || '').slice(0, 200), page: String(e?.page || '').slice(0, 80) })), ...v.errors].slice(0, 300);
      }
      const org = row?.org_id || (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
      await db.from('app_state').upsert({ key: 'perf-log', value: v, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
      return res.json({ ok: true });
    }
    // Bell log: GET ?key=notif-log → every notification the Hub sent (owner only).
    if (req.query.key === 'notif-log') {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const { data: who } = tok ? await getSupabaseAdmin().auth.getUser(tok) : { data: null };
      if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Owner only' });
      const { data: nl } = await getSupabaseAdmin().from('app_state').select('value').eq('key', 'notif-log').maybeSingle();
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ list: Array.isArray(nl?.value) ? nl.value : [] });
    }
    // Hub push notifications: GET ?key=push-key → public key; POST ?key=push-sub { subscription | test } (owner only).
    if (req.query.key === 'push-key') return res.json({ publicKey: process.env.VAPID_PUBLIC_KEY || '' });
    if (req.query.key === 'push-sub' && req.method === 'POST') {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const { data: who } = tok ? await getSupabaseAdmin().auth.getUser(tok) : { data: null };
      if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Owner only' });
      const { saveSub, sendPush } = await import('../lib/push.js');
      if (req.body?.subscription) await saveSub(req.body.subscription, req.headers['user-agent']);
      if (req.body?.test) return res.json(await sendPush({ title: "Hey Jude's", body: 'Notifications are on ✅', url: '/' }));
      return res.json({ ok: true });
    }
    if (req.query.key === 'range-page') {
      return handleRangePage(req, res);
    }
    // Client presentation (no login): one quote's Present page by its secret share token.
    if (req.query.key === 'lights-present') {
      return handleLightsPresent(req, res);
    }
    // GET ?key=lights-item-img&id=<supply id> → that material's picture (public; Jobber pulls it as the expense receipt).
    if (req.query.key === 'lights-item-img') {
      const iid = String(req.query.id || '');
      if (!/^[a-z0-9-]{1,60}$/i.test(iid)) return res.status(404).end();
      const { data } = await getSupabaseAdmin().from('app_state').select('value').eq('key', 'greenteam-lightsSupplies').maybeSingle();
      const it = (Array.isArray(data?.value) ? data.value : []).find((x) => x.id === iid);
      const m = String(it?.image || '').match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
      if (!m) return res.status(404).end();
      res.setHeader('Content-Type', m[1]);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(Buffer.from(m[2], 'base64'));
    }
    if (req.query.key === 'lights-refer') {
      return handleLightsRefer(req, res);
    }
    // /refer/<token> → the app's page, with its own link preview (texts show this instead of "Management App").
    if (req.query.key === 'refer-page') {
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      const origin = `https://${host}`;
      let html = '';
      try { html = await (await fetch(`${origin}/index.html`)).text(); } catch { html = ''; }
      if (!html) return res.redirect(302, `/index.html`);
      const title = 'Hook a friend up 🎁';
      const desc = 'Give a friend $50 off their Christmas lights — get $50 when Jude sells.';
      const img = `${origin}/refer-og.jpg?v=3`; // bump v when the image changes (texts cache it)
      const meta = `<meta property="og:title" content="${title}"><meta property="og:description" content="${desc}"><meta property="og:image" content="${img}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:type" content="website"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${img}"><meta name="description" content="${desc}">`;
      html = html.replace(/<title>[^<]*<\/title>/, `<title>${title}</title>${meta}`);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=300');
      return res.status(200).send(html);
    }

    const db = getSupabaseAdmin();
    const { key } = req.query;

    if (!key) return res.status(400).json({ error: 'key param required' });

    if (req.method === 'GET') {
      const { data, error } = await db.from('app_state').select('value').eq('key', key).maybeSingle();
      if (error) return res.status(500).json({ error: error.message });
      return res.json({ value: data?.value ?? null });
    }

    if (req.method === 'PUT') {
      const { value } = req.body;
      const { error } = await db.from('app_state').upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
      if (error) return res.status(500).json({ error: error.message });
      return res.json({ ok: true });
    }

    // Also handle POST for team-auth via body action
    if (req.method === 'POST' && req.body?.action) {
      return handleTeamAuth(req, res);
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
