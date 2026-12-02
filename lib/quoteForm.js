// Website quote form (heyjudeslawncare.com/quote) → Jobber client + request, with their photos attached.
// The form widget is public/quote-form.js (loaded on the WordPress page); it POSTs here cross-origin.
// New request → the Jobber webhook already adds them to Quo and pings Jude's phone.
import { getSupabaseAdmin } from './supabaseAdmin.js';

export const QUOTE_SERVICES = ['Lawn mowing', 'Leaf cleanup', 'Bush trimming', 'Christmas lights', 'Landscaping', 'Other'];
const ORIGINS = /^https:\/\/(www\.)?heyjudeslawncare\.com$|^http:\/\/localhost(:\d+)?$/;

function cors(req, res) {
  const o = String(req.headers.origin || '');
  if (ORIGINS.test(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

// GET ?key=quote-img&id=<lead id>&n=<0-3> → one of their photos (public; Jobber copies it into the request note).
export async function handleQuoteImg(req, res) {
  const id = String(req.query.id || ''); const n = Number(req.query.n);
  if (!/^qf-\d+-[a-z0-9]{6}$/.test(id) || !(n >= 0 && n < 4)) return res.status(404).end();
  const { data } = await getSupabaseAdmin().from('app_state').select('value').eq('key', `qf-img:${id}:${n}`).maybeSingle();
  const m = /^data:(image\/jpeg);base64,(.+)$/s.exec(String(data?.value?.src || ''));
  if (!m) return res.status(404).end();
  res.setHeader('Content-Type', m[1]);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  return res.status(200).send(Buffer.from(m[2], 'base64'));
}

export async function handleQuoteForm(req, res) {
  cors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const b = req.body || {};
  if (b.hp) return res.json({ ok: true }); // bot filled the hidden field
  const clean = (v, n = 120) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
  const firstName = clean(b.first, 40); const lastName = clean(b.last, 40); const company = clean(b.company, 80);
  const email = clean(b.email, 120).toLowerCase(); const street = clean(b.street); const unit = clean(b.unit, 40); const city = clean(b.city, 60); const zip = clean(b.zip, 10);
  const digits = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const services = (Array.isArray(b.services) ? b.services : []).filter((x) => QUOTE_SERVICES.includes(x));
  const plan = clean(b.plan, 40); const need = clean(b.need, 1500); const notes = clean(b.notes, 1500); const heard = clean(b.heard, 200);
  const photos = (Array.isArray(b.photos) ? b.photos : []).map(String)
    .filter((x) => /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(x) && x.length < 2_500_000).slice(0, 4);
  if (!firstName || !lastName || digits.length !== 10 || !street || !city || (!services.length && need.length < 3)) return res.status(400).json({ error: 'Please fill in your name, phone, address and what you need.' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Please check your email.' });

  const pretty = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  const title = (need ? need.replace(/\s+/g, ' ') : `${services.join(', ')}${plan ? ` · ${plan} plan` : ''}`).slice(0, 120);
  const id = `qf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const db = getSupabaseAdmin();
  const { data: orgRow } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
  const org = orgRow?.org_id ? { org_id: orgRow.org_id } : {};
  // Photos first (public URLs Jobber can fetch).
  for (const [i, src] of photos.entries()) await db.from('app_state').upsert({ key: `qf-img:${id}:${i}`, value: { src }, ...org }, { onConflict: 'key' });
  // Always the live Hub (Jobber's servers download these), as plain .jpg links.
  const photoUrls = photos.map((_, i) => `https://hub.heyjudeslawncare.com/qf-photo/${id}/${i}.jpg`);

  // Save the lead FIRST and answer right away (fast thank-you), then create it in Jobber in the background.
  const lead = { id, need, company, smsMarketing: !!b.smsMarketing, emailMarketing: !!b.emailMarketing, unit, first: firstName, last: lastName, phone: pretty, email, street, city, zip, services, plan, notes, heard, photos: photos.length, requestUrl: '', jobberError: '', pending: true, at: new Date().toISOString() };
  const { error: saveErr } = await db.from('app_state').upsert({ key: `qf-lead:${id}`, value: lead, ...org }, { onConflict: 'key' });
  if (saveErr) return res.status(500).json({ error: 'Could not send. Please call or text (803) 902-7447.' });
  res.json({ ok: true });
  const work = toJobber();
  try { const { waitUntil } = await import('@vercel/functions'); waitUntil(work); } catch { /* local server keeps running anyway */ }
  return work;

  async function toJobber() {
  let requestUrl = ''; let jobberError = '';
  try {
    const { jobberQuery } = await import('./jobberClient.js');
    const found = await jobberQuery(`query($s:String){ clients(first:10, searchTerm:$s){ nodes{ id firstName lastName isArchived phones{ number } emails{ address } properties{ id address{ street } } } } }`, { s: digits });
    // Reuse a client only when phone AND first + last name match (one phone can sit on several clients).
    const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z]/g, '');
    const match = (found?.clients?.nodes || []).find((c) => !c.isArchived && norm(c.firstName) === norm(firstName) && norm(c.lastName) === norm(lastName)
      && (c.phones || []).some((p) => String(p.number).replace(/\D/g, '').slice(-10) === digits));
    let clientId = ''; let propertyId = '';
    if (match) {
      clientId = match.id;
      propertyId = (match.properties || []).find((p) => norm(p.address?.street).startsWith(norm(street).slice(0, 8)))?.id || match.properties?.[0]?.id || '';
      if (email && !(match.emails || []).some((e) => String(e.address).toLowerCase() === email)) {
        await jobberQuery(`mutation($id:EncodedId!,$i:ClientEditInput!){ clientEdit(clientId:$id, input:$i){ userErrors{ message } } }`,
          { id: clientId, i: { emailsToAdd: [{ address: email, primary: !(match.emails || []).length, description: 'MAIN' }] } }).catch(() => null);
      }
    } else {
      const made = await jobberQuery(`mutation($i:ClientCreateInput!){ clientCreate(input:$i){ client{ id properties{ id } } userErrors{ message } } }`, { i: {
        firstName, lastName, ...(company ? { companyName: company } : {}),
        phones: [{ number: pretty, primary: true, smsAllowed: true, description: 'MOBILE' }],
        ...(email ? { emails: [{ address: email, primary: true, description: 'MAIN' }] } : {}),
        ...(heard ? { sourceAttribution: { sourceText: heard.slice(0, 100) } } : {}),
        properties: [{ address: { street1: street, ...(unit ? { street2: unit } : {}), city, province: 'SC', postalCode: zip || undefined, country: 'United States' } }],
      } });
      const errs = made?.clientCreate?.userErrors || [];
      if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
      clientId = made.clientCreate.client.id; propertyId = made.clientCreate.client.properties?.[0]?.id || '';
    }
    const rq = await jobberQuery(`mutation($i:RequestCreateInput!){ requestCreate(input:$i){ request{ id jobberWebUri } userErrors{ message } } }`, { i: { clientId, ...(propertyId ? { propertyId } : {}), title,
      // Fill Jobber's own request boxes (what they need, how they heard) so it reads like a normal Jobber request.
      requestDetails: { form: { sections: [{ label: 'Request details', items: [
        { label: 'What do you need done?', answerText: need || services.join(', ') || '—' },
        ...(services.length ? [{ label: 'Services', answerText: services.join(', ') + (plan ? ` · ${plan} plan` : '') }] : []),
        { label: 'How did you hear about us?', answerText: heard || '—' },
        ...(photoUrls.length ? [{ label: 'Photos', answerText: `${photoUrls.length} attached in the notes below` }] : []),
      ] }] } } } });
    const rErrs = rq?.requestCreate?.userErrors || [];
    if (rErrs.length) throw new Error(rErrs.map((e) => e.message).join('; '));
    const reqId = rq.requestCreate.request.id; requestUrl = rq.requestCreate.request.jobberWebUri || '';
    const msg = [`Website form`, need && `What they need: ${need}`, services.length && `Wants: ${services.join(', ')}`, plan && `Plan: ${plan}`, notes && `Notes: ${notes}`, heard && `How they heard about us: ${heard}`, `Address: ${street}${unit ? ` ${unit}` : ''}, ${city}${zip ? ` ${zip}` : ''}`, `Texts: transactional consent given · marketing SMS ${b.smsMarketing ? 'YES' : 'no'} · marketing email ${b.emailMarketing ? 'YES' : 'no'}`].filter(Boolean).join('\n');
    // Note with their photos attached (Jobber downloads each URL into the request).
    const note = await jobberQuery(`mutation($id:EncodedId!,$i:RequestCreateNoteInput!){ requestCreateNote(requestId:$id, input:$i){ userErrors{ message } } }`,
      { id: reqId, i: { message: msg, ...(photoUrls.length ? { attachments: photoUrls.map((url) => ({ url })) } : {}) } }).catch((e) => ({ err: e.message }));
    const nErr = note?.err || note?.requestCreateNote?.userErrors?.[0]?.message;
    if (nErr && photoUrls.length) {
      // Photos didn't attach: keep the note, with links instead.
      await jobberQuery(`mutation($id:EncodedId!,$i:RequestCreateNoteInput!){ requestCreateNote(requestId:$id, input:$i){ userErrors{ message } } }`,
        { id: reqId, i: { message: `${msg}\nPhotos: ${photoUrls.join(' ')}` } }).catch(() => null);
    }
  } catch (err) {
    jobberError = String(err.message || err).slice(0, 300);
  }
  // Update the saved lead with how Jobber went (a Jobber hiccup never loses the lead).
  await db.from('app_state').upsert({ key: `qf-lead:${id}`, value: { ...lead, requestUrl, jobberError, pending: false }, ...org }, { onConflict: 'key' });
  if (jobberError) {
    const { sendPush } = await import('./push.js');
    await sendPush({ title: `🆕 New lead (not in Jobber!): ${firstName} ${lastName}`, body: `${services.join(', ')} · ${pretty} · Jobber error: ${jobberError.slice(0, 80)}`, url: '/work-leads' });
  }
  }
}
