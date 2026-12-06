// Facebook / Instagram Instant Form leads → phone ping + Jobber client & request (+ Hub copy).
// Two ways in, same handler:
//  1. Meta webhook (instant): POST /api/app-state?key=meta-leads with { entry:[{ changes:[{ field:'leadgen', value:{ leadgen_id } }] }] }
//     GET with hub.challenge = Meta's one-time verify (verify token: META_LEADS_VERIFY env or 'hey-judes-leads').
//  2. Sweep (backup): checks every form on the Page for leads we haven't handled (runs with the daily agents cron + "Check now").
// Each lead is handled once: app_state fb-lead:<leadgen id> = { name, phone, …, requestUrl, jobberError }.
// Needs META_SYSTEM_TOKEN with leads_retrieval + pages_manage_ads + pages_manage_metadata.
import { getSupabaseAdmin } from './supabaseAdmin.js';

const G = 'https://graph.facebook.com/v25.0';
const VERIFY = process.env.META_LEADS_VERIFY || 'hey-judes-leads';

async function graph(path, params = {}, token = process.env.META_SYSTEM_TOKEN, method = 'GET') {
  if (!token) throw new Error('META_SYSTEM_TOKEN is not set.');
  const qs = new URLSearchParams({ ...params, access_token: token });
  const r = await fetch(method === 'GET' ? `${G}${path}?${qs}` : `${G}${path}`, {
    method, ...(method === 'GET' ? {} : { body: qs, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }), signal: AbortSignal.timeout(20000),
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok || b.error) throw new Error(b.error?.message || `Meta error ${r.status}`);
  return b;
}

async function pages() {
  const { data = [] } = await graph('/me/accounts', { fields: 'id,name,access_token' });
  return data;
}

// Meta's form answers → plain fields. Anything we don't recognize goes into notes.
function readFields(fieldData = []) {
  const out = { first: '', last: '', full: '', phone: '', email: '', street: '', city: '', zip: '', extra: [] };
  for (const f of fieldData) {
    const k = String(f.name || '').toLowerCase(); const v = String((f.values || [])[0] || '').trim();
    if (!v) continue;
    if (k === 'first_name') out.first = v;
    else if (k === 'last_name') out.last = v;
    else if (k === 'full_name' || k === 'name') out.full = v;
    else if (k.includes('phone')) out.phone = v;
    else if (k.includes('email')) out.email = v;
    else if (k === 'street_address' || k === 'address') out.street = v;
    else if (k === 'city') out.city = v;
    else if (k === 'zip_code' || k === 'post_code' || k === 'zip') out.zip = v;
    else out.extra.push(`${String(f.name).replace(/_/g, ' ').replace(/\?$/, '')}: ${v}`);
  }
  if (!out.first && out.full) { const [a, ...b] = out.full.split(/\s+/); out.first = a; out.last = b.join(' '); }
  return out;
}

export async function toJobber(L) {
  const { jobberQuery } = await import('./jobberClient.js');
  const digits = L.phone.replace(/\D/g, '').slice(-10);
  const pretty = digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : L.phone;
  const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z]/g, '');
  let clientId = ''; let propertyId = '';
  if (digits.length === 10) {
    const found = await jobberQuery(`query($s:String){ clients(first:10, searchTerm:$s){ nodes{ id firstName lastName isArchived phones{ number } properties{ id } } } }`, { s: digits });
    const m = (found?.clients?.nodes || []).find((c) => !c.isArchived && norm(c.firstName) === norm(L.first) && norm(c.lastName) === norm(L.last)
      && (c.phones || []).some((p) => String(p.number).replace(/\D/g, '').slice(-10) === digits));
    if (m) { clientId = m.id; propertyId = m.properties?.[0]?.id || ''; }
  }
  // Landlines (or junk numbers) can't take texts: Jobber rejects smsAllowed for them, so retry with texts off, then with no phone at all.
  for (const sms of [true, false, null]) {
    if (clientId) break;
    const phoneOk = digits.length === 10 && sms !== null;
    const made = await jobberQuery(`mutation($i:ClientCreateInput!){ clientCreate(input:$i){ client{ id properties{ id } } userErrors{ message } } }`, { i: {
      firstName: L.first || 'Facebook', lastName: L.last || 'Lead',
      ...(phoneOk ? { phones: [{ number: pretty, primary: true, smsAllowed: sms, description: sms ? 'MOBILE' : 'MAIN' }] } : {}),
      ...(L.email ? { emails: [{ address: L.email, primary: true, description: 'MAIN' }] } : {}),
      sourceAttribution: { sourceText: 'Facebook ad' },
      ...(L.street ? { properties: [{ address: { street1: L.street, city: L.city || undefined, province: 'SC', postalCode: L.zip || undefined, country: 'United States' } }] } : {}),
    } });
    const errs = made?.clientCreate?.userErrors || [];
    if (errs.length) { if (sms === null || !/phone|text|number/i.test(errs.map((e) => e.message).join(' '))) throw new Error(errs.map((e) => e.message).join('; ')); continue; }
    clientId = made.clientCreate.client.id; propertyId = made.clientCreate.client.properties?.[0]?.id || '';
  }
  // If the phone had to be left off, keep it in the request so Jude still sees it.
  if (L.phone && digits.length !== 10) L.extra.push(`Phone (as typed): ${L.phone}`);
  const title = `${L.form || 'Facebook lead'} · Facebook ad${L.ad ? ` (${L.ad})` : ''}`.slice(0, 120);
  const rq = await jobberQuery(`mutation($i:RequestCreateInput!){ requestCreate(input:$i){ request{ id jobberWebUri } userErrors{ message } } }`, { i: { clientId, ...(propertyId ? { propertyId } : {}), title,
    requestDetails: { form: { sections: [{ label: 'Request details', items: [
      { label: 'What do you need done?', answerText: L.extra.join('\n') || `${L.form || 'Facebook'} (Instant Form)` },
      { label: 'How did you hear about us?', answerText: `Facebook ad${L.ad ? `: ${L.ad}` : ''}` },
    ] }] } } } });
  const rErrs = rq?.requestCreate?.userErrors || [];
  if (rErrs.length) throw new Error(rErrs.map((e) => e.message).join('; '));
  return rq.requestCreate.request.jobberWebUri || '';
}

// Handle one lead id: fetch it, save it, ping Jude, add to Jobber. Safe to call twice (second call does nothing).
export async function handleLead(leadId, pageToken, seedOnly = false) {
  const id = String(leadId || '').replace(/\D/g, '');
  if (!id) return { skipped: 'no id' };
  const db = getSupabaseAdmin();
  const key = `fb-lead:${id}`;
  const { data: had } = await db.from('app_state').select('key').eq('key', key).maybeSingle();
  if (had) return { skipped: 'already handled' };
  const lead = await graph(`/${id}`, { fields: 'id,created_time,field_data,ad_name,adset_name,campaign_name,form_id,platform' }, pageToken || process.env.META_SYSTEM_TOKEN);
  const f = readFields(lead.field_data);
  let form = '';
  if (lead.form_id) form = (await graph(`/${lead.form_id}`, { fields: 'name' }, pageToken || process.env.META_SYSTEM_TOKEN).catch(() => ({}))).name || '';
  const L = { ...f, form, ad: lead.ad_name || '', campaign: lead.campaign_name || '', platform: lead.platform || '', at: lead.created_time || new Date().toISOString() };
  const { data: orgRow } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
  const org = orgRow?.org_id ? { org_id: orgRow.org_id } : {};
  // Claim it first so a webhook + sweep at the same moment can't double-create.
  const { error: claimErr } = await db.from('app_state').insert({ key, value: { ...L, pending: true }, ...org });
  if (claimErr) return { skipped: 'claimed elsewhere' };
  const name = `${L.first} ${L.last}`.trim() || 'New lead';
  // First-time setup: leads from before this was on are just recorded (Jude already has them), no ping, no Jobber.
  if (seedOnly) { await db.from('app_state').upsert({ key, value: { ...L, seeded: true, pending: false }, ...org }, { onConflict: 'key' }); return { ok: true, name, seeded: true }; }
  let requestUrl = ''; let jobberError = '';
  try { requestUrl = await toJobber(L); } catch (e) { jobberError = String(e.message || e).slice(0, 300); }
  // Ping after Jobber is safe (the home-value lookup can take a few seconds).
  const { sendPush } = await import('./push.js');
  // Ping = "New lead" + home value (hot/ok/cold) + what they want + offer + street.
  const { homeValue, leadHeat, interestFrom } = await import('./homeValue.js');
  const hv = L.street ? await homeValue([L.street, L.city, 'SC', L.zip].filter(Boolean).join(', ')) : null;
  const h = leadHeat(hv?.value, hv?.nearby);
  const offer = /\$150/.test(L.form) ? '$150 off' : /door/i.test(L.form) ? 'Free door lights' : /wreath/i.test(L.form) ? 'Free wreath' : '';
  await sendPush({ title: `🆕 ${name} · ${h.icon} ${h.word}`, body: [interestFrom(L.extra.join(' ')), offer, L.street].filter(Boolean).join(' · '), url: '/work-leads', tag: key }).catch(() => null);
  await db.from('app_state').upsert({ key, value: { ...L, requestUrl, jobberError, pending: false }, ...org }, { onConflict: 'key' });
  // Lights bot: start texting them (test mode = only Jude's own number; approve mode = Jude OKs each text).
  if (/light/i.test(L.form)) { try { const { startLive } = await import('./lightsLive.js'); await startLive({ ...L, homeValue: hv?.nearby ? null : hv?.value }); } catch { /* never block a lead */ } }
  if (jobberError) await sendPush({ title: `⚠️ ${name} didn't make it into Jobber`, body: jobberError.slice(0, 120), url: '/work-leads' }).catch(() => null);
  return { ok: true, name, requestUrl, jobberError };
}

// Backup sweep: every form on every Page, leads from the last 3 days we haven't handled yet.
export async function sweepLeads(seedOnly = false) {
  const since = Math.floor(Date.now() / 1000) - (seedOnly ? 60 : 3) * 86400;
  const done = [];
  for (const p of await pages()) {
    const { data: forms = [] } = await graph(`/${p.id}/leadgen_forms`, { fields: 'id,name', limit: '50' }, p.access_token);
    for (const fm of forms) {
      const { data: leads = [] } = await graph(`/${fm.id}/leads`, { fields: 'id', limit: '50', filtering: JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: since }]) }, p.access_token);
      for (const l of leads) { const r = await handleLead(l.id, p.access_token, seedOnly).catch((e) => ({ error: e.message })); if (r.ok || r.error) done.push({ id: l.id, ...r }); }
    }
  }
  return done;
}

// Turn on the Page → Hub webhook (needs pages_manage_metadata). The app's callback URL is set once in the Meta app dashboard.
export async function subscribePages() {
  const out = [];
  for (const p of await pages()) out.push({ page: p.name, ...(await graph(`/${p.id}/subscribed_apps`, { subscribed_fields: 'leadgen' }, p.access_token, 'POST')) });
  return out;
}

export async function handleMetaLeadsWebhook(req, res) {
  if (req.method === 'GET') {
    // ?do=setup → turn on the Page subscription + record the last 60 days of leads as already-seen (no ping, no Jobber). Both are safe to repeat; only counts come back.
    if (req.query.do === 'setup') {
      const out = {};
      try { out.subscribed = (await subscribePages()).map((x) => `${x.page}: ${x.success ? 'on' : 'failed'}`); } catch (e) { out.subscribeError = e.message; }
      try { const r = await sweepLeads(true); out.leadsHandled = r.length; out.leads = r.map((x) => `${x.name || x.id}${x.jobberError ? ' (Jobber failed)' : x.error ? ' (error)' : ''}`); } catch (e) { out.sweepError = e.message; }
      return res.json(out);
    }
    // ?do=test → Meta makes a fake "test lead" on the newest form; it then arrives through the real webhook like any lead.
    if (req.query.do === 'test') {
      try {
        const [p] = await pages();
        const { data: forms = [] } = await graph(`/${p.id}/leadgen_forms`, { fields: 'id,name,status', limit: '10' }, p.access_token);
        const fm = forms.find((f) => f.status === 'ACTIVE') || forms[0];
        const old = await graph(`/${fm.id}/test_leads`, {}, p.access_token).catch(() => ({ data: [] }));
        for (const t of old.data || []) await graph(`/${t.id}`, {}, p.access_token, 'DELETE').catch(() => null); // Meta allows one test lead per form
        // &sample=1 → realistic made-up answers (fictional 555 phone, example.com email) so Jude sees how a real lead looks.
        let params = {};
        if (req.query.sample) {
          const { questions = [] } = await graph(`/${fm.id}`, { fields: 'questions' }, p.access_token);
          const SAMPLE = { full_name: 'Sarah Mitchell', first_name: 'Sarah', last_name: 'Mitchell', email: 'sarah.mitchell@example.com', phone_number: '+18035550147',
            street_address: '1427 Example Ridge Dr', city: 'Rock Hill', state: 'SC', zip_code: '29732', post_code: '29732' };
          const field_data = questions.map((q) => {
            const k = q.key || q.type?.toLowerCase();
            let v = SAMPLE[k] || SAMPLE[String(q.type || '').toLowerCase()];
            if (!v && q.options?.length) v = q.options[0].value || q.options[0].key;
            if (!v) v = 'Roofline and the two front bushes, warm white. Two-story house.';
            return { name: k, values: [v] };
          });
          params = { field_data: JSON.stringify(field_data) };
        }
        const made = await graph(`/${fm.id}/test_leads`, params, p.access_token, 'POST');
        return res.json({ ok: true, form: fm.name, testLead: made.id || true });
      } catch (e) { return res.json({ error: e.message }); }
    }
    if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === VERIFY) return res.status(200).send(String(req.query['hub.challenge'] || ''));
    return res.status(403).end();
  }
  if (req.method !== 'POST') return res.status(405).end();
  // Every lead id is re-fetched from Meta with our own token, so a fake POST can't create anything.
  const ids = [];
  for (const e of req.body?.entry || []) for (const c of e.changes || []) if (c.field === 'leadgen' && c.value?.leadgen_id) ids.push(c.value.leadgen_id);
  const work = (async () => { for (const id of ids) await handleLead(id).catch(() => null); })();
  try { const { waitUntil } = await import('@vercel/functions'); waitUntil(work); } catch { /* local */ }
  res.status(200).json({ ok: true });
  return work;
}
