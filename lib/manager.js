// Hub Manager: reads every open Quo thread (texts + calls) and the work Gmail inbox, decides what's
// done and what needs Jude, and drafts the next step for each. Nothing is sent or changed here:
// Jude taps every action in the Manager page. It learns from what Jude does with each suggestion.
//
//   GET  /api/quo?action=manager            → { items, tools, rules } (only changed threads go to Claude)
//   POST /api/quo?action=manager            → same, body { force: true } re-reads everything
//   POST /api/quo?action=manager-after-call → the call Jude just hung up from → every follow-up from it
//   POST /api/quo?action=manager-feedback   → { srcId, key, idx, label, type, outcome, before, after, who }
//   POST /api/quo?action=manager-rule       → { text } adds a rule, { remove: i } deletes one
//   POST /api/quo?action=manager-handled    → { srcId, key } hides an item until something new happens
//
// app_state keys: manager-cache = { [srcId]: { key, item, handledKey, doneIdx: [] } }
//                 manager-brain = { rules: [{ text, at }], log: [...last 80], tools: { [idea]: { n, last, who: [] } } }
import Anthropic from '@anthropic-ai/sdk';
import { loadQuoThreads, callDetails, DRAFT_RULES, quo } from '../api/quo.js';

const CACHE = 'manager-cache';
const OWN_PHONES = new Set(['8033237125']); // Jude's own cell
const BRAIN = 'manager-brain';
const DAYS = 21;        // threads with activity in the last 3 weeks
const MAX_ITEMS = 45;   // safety cap per run
const BATCH = 6;        // threads per Claude call

const tz = 'America/New_York';
const fmt = (iso) => new Date(iso).toLocaleString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const pretty = (p) => { const d = last10(p); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : p; };

async function getKey(db, key, fallback) {
  const { data } = await db.from('app_state').select('value').eq('key', key).maybeSingle();
  return data?.value && typeof data.value === 'object' ? data.value : fallback;
}
async function setKey(db, key, value) {
  const org = (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
  await db.from('app_state').upsert({ key, value, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
}

/* ── Sources ── */

// Jobber: open requests nobody has quoted yet + quotes waiting on the client, grouped by phone so
// each person shows up once (merged into their Quo thread when there is one).
const money = (n) => `$${Math.round(n).toLocaleString()}`;
async function jobberByPhone(db) {
  const { loadLeads } = await import('../api/jobber-data.js');
  const { requests = [], quotes = [] } = await loadLeads();
  const cutoff = Date.now() - 30 * 864e5;
  const map = {};
  const add = (phone, entry) => { const k = last10(phone) || `name:${entry.client}`; (map[k] = map[k] || []).push(entry); };
  for (const r of requests) {
    if (new Date(r.createdAt) < cutoff) continue;
    const step = r.assessed ? 'assessment done, no quote yet' : r.assessmentAt ? `assessment visit ${new Date(r.assessmentAt) < new Date() ? 'was' : 'is'} ${fmt(r.assessmentAt)}` : 'nothing scheduled yet';
    add(r.phone, { kind: 'request', id: r.id, requestId: r.id, client: r.client, phone: r.phone, url: r.url, at: r.createdAt,
      sig: `${r.id}:${r.status}:${r.assessmentAt || ''}:${r.assessed ? 1 : 0}`,
      line: `JOBBER REQUEST (made ${fmt(r.createdAt)}, status ${r.status}, ${step}): ${r.title || r.need || '(no details)'}${r.street ? ` at ${r.street}` : ''}` });
  }
  // What's on each quote (names only), so drafts say "your lights", not "the yard".
  const recentQ = quotes.filter((q) => new Date(q.sentAt || q.createdAt) >= cutoff).slice(0, 15);
  if (recentQ.length) {
    const { jobberQuery } = await import('./jobberClient.js');
    const d = await jobberQuery(`{ ${recentQ.map((q, i) => `q${i}: quote(id: "${q.id}") { lineItems(first: 12) { nodes { name } } }`).join('\n')} }`).catch(() => ({}));
    recentQ.forEach((q, i) => { q.items = (d?.[`q${i}`]?.lineItems?.nodes || []).map((l) => l.name).filter(Boolean); });
  }
  for (const q of quotes) {
    const at = q.sentAt || q.createdAt;
    if (new Date(at) < cutoff) continue;
    const what = q.status === 'draft' ? 'DRAFT, never sent' : q.status === 'changes_requested' ? 'client asked for CHANGES' : `sent ${fmt(at)}, no answer yet`;
    add(q.phone, { kind: 'quote', id: q.id, client: q.client, phone: q.phone, url: q.url, at,
      sig: `${q.id}:${q.status}`,
      line: `JOBBER QUOTE #${q.number} ${money(q.total)} (${what}): ${[q.title, q.items?.length ? `includes ${q.items.join(', ')}` : ''].filter(Boolean).join(' · ')}` });
  }
  await addQualifying(db, map).catch((e) => console.warn('[manager] qualifying', e.message));
  return map;
}
// Qualifying (Work leads): our rough-estimate records, matched to people by phone.
//   qual:<requestId> = { stage: 'photos' | 'sent', service, low, high, sentAt, views, answer: { a: yes|high|no } }
//   le-meta:<id> (+ le-yes:<id>, le-views:<id>) = a Christmas lights rough estimate
const day = (iso) => (iso ? fmt(iso).split(',').slice(0, 2).join(',') : '');
async function addQualifying(db, map) {
  const [{ data: quals }, { data: le }, { data: yes }, { data: views }] = await Promise.all([
    db.from('app_state').select('value').like('key', 'qual:%'),
    db.from('app_state').select('key, value').like('key', 'le-meta:%'),
    db.from('app_state').select('key, value').like('key', 'le-yes:%'),
    db.from('app_state').select('key, value').like('key', 'le-views:%'),
  ]);
  const opened = (v) => (v?.count ? `opened it ${v.count}× (last ${day(v.last)})` : 'has NOT opened it yet');
  const range = (q) => (q.low || q.high ? ` $${Math.round(q.low || 0)}–$${Math.round(q.high || 0)}` : '');
  const OPT = { woods: 'blow into the woods', curb: 'pile at the curb', haul: 'full haul away' };
  const ANS = { yes: 'said YES, it works for them (qualified)', high: 'tapped REVISE SCOPE (wants to adjust what is included to lower the price; offer a smaller scope or the cheaper leaf option)', no: 'DECLINED' };
  const put = (phone, who, entry) => { const k = last10(phone); if (k.length === 10) (map[k] = map[k] || []).push({ client: who, phone, ...entry }); };
  for (const { value: q } of quals || []) {
    if (!q?.phone) continue;
    const a = q.answer?.a;
    const line = q.stage === 'photos' && !a
      ? `QUALIFYING (${q.service}): Jude asked for photos${q.updatedAt ? ` on ${day(q.updatedAt)}` : ''}, no rough estimate sent yet`
      : `ROUGH ESTIMATE (${q.service}${(q.options || []).length > 1 ? `, options: ${q.options.map((o) => `${OPT[o.k] || o.k} $${o.low}–$${o.high}`).join('; ')}` : range(q)}) sent ${day(q.sentAt)} by text link; they ${opened(q.views)}. Answer: ${a ? ANS[a] || a : 'none yet'}${q.answer?.pick ? ` (picked: ${OPT[q.answer.pick] || q.answer.pick})` : ''}`;
    put(q.phone, q.client, { kind: 'qual', id: q.requestId, requestId: q.requestId, at: q.sentAt || q.updatedAt, sig: `q:${q.requestId}:${q.stage}:${a || ''}:${q.views?.count || 0}`, line });
  }
  const said = Object.fromEntries((yes || []).map((r) => [r.key.slice(7), r.value]));
  const seen = Object.fromEntries((views || []).map((r) => [r.key.slice(9), r.value]));
  for (const { key, value: e } of le || []) {
    if (!e?.phone || e.off || (e.form && !e.token)) continue;
    if (Date.now() - new Date(e.createdAt) > 40 * 864e5) continue;
    const id = key.slice(8);
    const ans = said[id];
    const a = ans?.declined ? 'NOT INTERESTED' : ans ? 'said YES, wants the consultation (qualified)' : 'none yet';
    put(e.phone, e.client, { kind: 'qual', id, at: e.createdAt, sig: `le:${id}:${ans ? (ans.declined ? 'n' : 'y') : ''}:${seen[id]?.count || 0}`,
      line: `CHRISTMAS LIGHTS ROUGH ESTIMATE made ${day(e.createdAt)}; they ${opened(seen[id])}. Answer: ${a}` });
  }
}

const jobberSig = (list) => (list || []).map((e) => e.sig).sort().join(',');
const jobberText = (list) => (list || []).map((e) => e.line).join('\n');

// A Quo thread → a plain-text transcript with call summaries (and the full call when asked).
// A thread's cache key: changes on any new text/call, and every 2 days while we're waiting on them
// so a follow-up comes due on its own.
const quoKey = (t, jb) => {
  const base = t.kind === 'waiting' ? `${t.lastMessageId}:d${Math.floor((Date.now() - new Date(t.lastAt)) / (2 * 864e5))}` : t.lastMessageId;
  const sig = jobberSig(jb?.[last10(t.phone)]);
  return sig ? `${base}|${sig}` : base;
};

async function quoSource(t, { fullCallId, jb } = {}) {
  const recent = t.messages.slice(-18);
  const calls = recent.filter((m) => m.type === 'call' && m.duration > 0 && /^AC/.test(m.id || '')).slice(-2);
  const info = Object.fromEntries(await Promise.all(calls.map(async (m) => [m.id, await callDetails(m.id).catch(() => null)])));
  if (fullCallId && !info[fullCallId]) info[fullCallId] = await callDetails(fullCallId).catch(() => null);
  const name = t.name || t.guessedName || pretty(t.phone);
  const lines = recent.map((m) => {
    if (m.type === 'call') {
      const d = info[m.id];
      const head = `[${fmt(m.at)}] CALL ${m.dir === 'incoming' ? `${name} called Jude` : `Jude called ${name}`} (${m.duration ? `${Math.max(1, Math.round(m.duration / 60))} min` : m.status || 'no answer'})`;
      const parts = [];
      if (d?.summary?.length) parts.push(`Summary: ${d.summary.join(' ')}`);
      if (d?.nextSteps?.length) parts.push(`Next steps: ${d.nextSteps.join('; ')}`);
      if (d?.voicemail?.transcript) parts.push(`Voicemail: "${d.voicemail.transcript}"`);
      if (m.id === fullCallId && d?.transcript?.length) {
        parts.push(`Full call:\n${d.transcript.map((x) => `${x.jude ? 'Jude' : name}: ${x.text}`).join('\n').slice(-9000)}`);
      }
      return [head, ...parts].join('\n  ');
    }
    const n = (m.media || []).length;
    return `[${fmt(m.at)}] ${m.dir === 'incoming' ? name : 'Jude'}: ${m.text}${n ? ` [${n} photo${n > 1 ? 's' : ''}]` : ''}${/undeliver|fail/i.test(m.status || '') ? ' (UNDELIVERED: they never got this text)' : ''}`;
  });
  const mine = jb?.[last10(t.phone)];
  if (mine?.length) lines.push(`\nIn Jobber for this person:\n${jobberText(mine)}`);
  return {
    srcId: `quo:${t.id}`,
    key: quoKey(t, jb),
    jobberUrl: mine?.find((e) => e.url)?.url,
    requestId: mine?.find((e) => e.kind === 'request')?.requestId,
    source: 'text',
    who: name,
    isClient: t.isClient,
    phone: t.phone,
    phoneNumberId: t.phoneNumberId,
    conversationId: t.id,
    lastAt: t.lastAt,
    lastWasUs: t.kind === 'waiting',
    text: lines.join('\n'),
  };
}

// People with an open Jobber request/quote and no Quo thread yet: nobody has texted or called them.
// Their Quo history is still read (a thread marked done in Quo isn't in the open list).
// Quo only matches +1XXXXXXXXXX, so Jobber's "8035551234" / "(803) 555-1234" get normalized first.
async function quoHistory(phone, phoneNumberId) {
  const d = last10(phone);
  if (d.length !== 10 || !phoneNumberId) return [];
  const who = `phoneNumberId=${phoneNumberId}&participants=${encodeURIComponent(`+1${d}`)}`;
  const [msgs, calls] = await Promise.all([
    quo(`/messages?${who}&maxResults=15`).catch(() => ({ data: [] })),
    quo(`/calls?${who}&maxResults=5`).catch(() => ({ data: [] })),
  ]);
  const talked = await Promise.all((calls.data || []).filter((c) => c.duration > 20).slice(0, 2).map(async (c) => {
    const info = await callDetails(c.id).catch(() => null);
    const sum = [info?.summary?.join(' '), info?.nextSteps?.length ? `Next steps: ${info.nextSteps.join('; ')}` : ''].filter(Boolean).join(' ');
    return { ...c, text: `[CALL ${c.direction === 'incoming' ? 'they called Jude' : 'Jude called them'}, ${Math.round(c.duration / 60)} min] ${sum || '(no summary)'}` };
  }));
  return [...(msgs.data || []).filter((m) => m.text), ...talked].sort((x, y) => new Date(x.createdAt) - new Date(y.createdAt));
}
async function jobberOnlySources(jb, quoPhones) {
  const nums = await quo('/phone-numbers').then((r) => r.data || []).catch(() => []);
  const main = (nums.find((n) => /9027447$/.test(n.number)) || nums[0])?.id;
  return pool(Object.entries(jb).filter(([k, list]) => !quoPhones.has(k) && list.some((e) => e.kind !== 'qual')), 4, async ([k, list]) => {
    const latest = list.filter((e) => e.kind !== 'qual').reduce((a, b) => (new Date(b.at) > new Date(a.at) ? b : a));
    const phone = list.find((e) => e.phone)?.phone || '';
    const hist = (await Promise.all(nums.map(async (n) => (await quoHistory(phone, n.id)).map((m) => ({ ...m, pn: n.id })))))
      .flat().sort((x, y) => new Date(x.createdAt) - new Date(y.createdAt));
    const phoneNumberId = hist[hist.length - 1]?.pn || main;
    const lastMsg = hist[hist.length - 1];
    const lastAt = lastMsg && new Date(lastMsg.createdAt) > new Date(latest.at) ? lastMsg.createdAt : latest.at;
    const days = Math.floor((Date.now() - new Date(lastAt)) / 864e5);
    const talk = hist.length
      ? `Texts and calls with them in Quo (conversation marked done in Quo):\n${hist.map((m) => `[${fmt(m.createdAt)}] ${m.direction === 'incoming' ? latest.client : 'Jude'}: ${m.text}`).join('\n')}`
      : 'No texts or calls with them in Quo yet.';
    return {
      srcId: `jobber:${k}`,
      key: `${jobberSig(list)}:${lastMsg?.id || ''}:d${Math.floor(days / 2)}`,
      source: 'text',
      who: latest.client,
      phone,
      phoneNumberId: phone ? phoneNumberId : undefined,
      jobberUrl: latest.url,
      requestId: list.find((e) => e.kind === 'request')?.requestId,
      lastAt,
      text: `${talk}\n${jobberText(list)}`,
    };
  });
}

// Work Gmail threads where someone else wrote last (Gmail's "needs reply" bucket).
async function gmailSources(db) {
  const { data: accts } = await db.from('app_state').select('key').like('key', 'gmail-acct:%');
  const { handleInbox } = await import('../api/gmail.js');
  const out = [];
  for (const a of accts || []) {
    const account = a.key.slice('gmail-acct:'.length);
    let rows = [];
    await handleInbox({ query: { account } }, { json: (b) => { rows = b.threads || []; }, status: () => ({ json: () => {} }) }, db).catch(() => {});
    for (const r of rows) {
      if (r.bucket !== 'reply' || !r.inInbox || r.cat) continue;
      if (Date.now() - new Date(r.at) > DAYS * 864e5) continue;
      out.push({
        srcId: `mail:${r.id}`,
        key: `${r.id}:${r.at}`,
        source: 'email',
        who: r.contact || r.fromName,
        account,
        threadId: r.id,
        lastAt: r.at,
        text: `[${fmt(r.at)}] EMAIL to ${account} from ${r.lastFrom}\nSubject: ${r.subject}\n${r.snippet} (${r.count} message${r.count > 1 ? 's' : ''} in thread)`,
      });
    }
  }
  return out.slice(0, 15);
}

/* ── Confirm tomorrow: every assessment and one-off visit on tomorrow's Jobber schedule ── */
// No AI: a fixed confirmation text per person, and a check whether one already went out in Quo.
function etDay(offset) {
  const d = new Date(Date.now() + offset * 864e5);
  const ymd = d.toLocaleDateString('en-CA', { timeZone: tz });
  const off = new Date(`${ymd}T12:00:00Z`).toLocaleString('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).match(/GMT([+-]\d+)/)?.[1] || '-5';
  const start = new Date(`${ymd}T00:00:00${off.startsWith('-') ? '-' : '+'}${String(Math.abs(off)).padStart(2, '0')}:00`);
  return { ymd, start, end: new Date(start.getTime() + 864e5 - 1000) };
}
let tomorrowCache = { at: 0, data: null };
async function tomorrowList(db) {
  if (tomorrowCache.data && Date.now() - tomorrowCache.at < 3 * 60 * 1000) return tomorrowCache.data;
  const { jobberQuery } = await import('./jobberClient.js');
  // Before 5 AM "tomorrow" still means the day that's starting (Jude checks this late at night).
  const early = Number(new Date().toLocaleString('en-US', { timeZone: tz, hour: 'numeric', hour12: false })) % 24 < 5;
  const { start, end, ymd } = etDay(early ? 0 : 1);
  const word = early ? 'today' : 'tomorrow';
  const cl = 'client { id name firstName phones { number primary } }';
  const d = await jobberQuery(`{
    visits(first: 60, filter: { startAt: { after: "${start.toISOString()}", before: "${end.toISOString()}" } }) { nodes { id title startAt allDay isComplete ${cl} property { address { street1 } } job { jobType jobberWebUri } } }
    scheduledItems(first: 60, filter: { occursWithin: { startAt: "${start.toISOString()}", endAt: "${end.toISOString()}" } }) { nodes { __typename id title startAt allDay ... on Assessment { isComplete ${cl} property { address { street1 } } request { jobberWebUri } } } }
  }`);
  const rows = [
    ...(d.visits?.nodes || []).filter((v) => v.job?.jobType !== 'RECURRING').map((v) => ({ ...v, kind: 'visit', url: v.job?.jobberWebUri })),
    ...(d.scheduledItems?.nodes || []).filter((n) => n.__typename === 'Assessment').map((n) => ({ ...n, kind: 'look', url: n.request?.jobberWebUri })),
  ].filter((r) => !r.isComplete && r.client);
  const brain = await getKey(db, BRAIN, {});
  const sentIds = brain.confirmed || {};
  const quoNums = await quo('/phone-numbers').then((r) => r.data || []).catch(() => []);
  const mainNumber = (quoNums.find((n) => /9027447$/.test(n.number)) || quoNums.find((n) => /biz/i.test(n.name || '')) || quoNums[0])?.id;
  const byClient = new Map();
  for (const r of rows.sort((a, b) => new Date(a.startAt) - new Date(b.startAt))) if (!byClient.has(r.client.id)) byClient.set(r.client.id, r);
  const dayName = new Date(start.getTime() + 12 * 36e5).toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' });
  const list = await pool([...byClient.values()], 4, async (r) => {
    const phone = (r.client.phones || []).find((p) => p.primary)?.number || r.client.phones?.[0]?.number || '';
    const time = r.allDay ? '' : new Date(r.startAt).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).replace(':00', '');
    const first = r.client.firstName || r.client.name.split(' ')[0];
    const doing = r.kind === 'look' ? 'stop by to take a look' : 'be out for your service';
    // Read both lines; text back from whichever one they last talked on.
    const hist = (await Promise.all(quoNums.map(async (n) => (await quoHistory(phone, n.id)).map((m) => ({ ...m, pn: n.id })))))
      .flat().sort((x, y) => new Date(x.createdAt) - new Date(y.createdAt));
    const recentOut = hist.filter((m) => m.direction !== 'incoming' && Date.now() - new Date(m.createdAt) < 36 * 36e5);
    const sent = !!sentIds[r.id] || recentOut.some((m) => /tomorrow|confirm|see you|for \d|at \d/i.test(m.text || ''));
    return {
      id: r.id, who: r.client.name, phone, phoneNumberId: hist[hist.length - 1]?.pn || mainNumber, url: r.url, kind: r.kind,
      when: time ? `${time}` : 'Anytime', what: r.title || (r.kind === 'look' ? 'Assessment' : 'Visit'), street: r.property?.address?.street1 || '',
      sent,
      draft: `Hi ${first}, it's Jude with Hey Jude's. Just confirming we'll ${doing} ${word} (${dayName})${time ? ` around ${time}` : ''}. Reply here if anything changes!`,
    };
  });
  // Today: open Jobber tasks (today or overdue, last 2 weeks) + today's assessments not done yet.
  const t0 = etDay(0);
  const td = await jobberQuery(`{
    tasks(first: 40, filter: { startAt: { after: "${new Date(t0.start.getTime() - 14 * 864e5).toISOString()}", before: "${t0.end.toISOString()}" } }) { nodes { id title startAt allDay isComplete client { name } } }
    scheduledItems(first: 40, filter: { occursWithin: { startAt: "${t0.start.toISOString()}", endAt: "${t0.end.toISOString()}" } }) { nodes { __typename id title startAt allDay ... on Assessment { isComplete client { name } property { address { street1 } } request { jobberWebUri } } } }
  }`).catch(() => ({}));
  const confirmIds = new Set(list.map((x) => x?.id));
  const hhmm = (r) => (r.allDay ? '' : new Date(r.startAt).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).replace(':00', ''));
  const today = [
    ...(td.scheduledItems?.nodes || []).filter((n) => n.__typename === 'Assessment' && !n.isComplete && !confirmIds.has(n.id))
      .map((n) => ({ id: n.id, kind: 'look', who: n.client?.name || n.title, line: [hhmm(n), 'Assessment', n.property?.address?.street1].filter(Boolean).join(' · '), url: n.request?.jobberWebUri, at: n.startAt })),
    ...(td.tasks?.nodes || []).filter((n) => !n.isComplete)
      .map((n) => ({ id: n.id, kind: 'task', who: n.title, line: [new Date(n.startAt) < t0.start ? `Overdue since ${fmt(n.startAt).split(',').slice(0, 2).join(',')}` : hhmm(n) || 'Today', n.client?.name].filter(Boolean).join(' · '), url: 'https://secure.getjobber.com/calendar', at: n.startAt })),
  ].filter((x) => !sentIds[x.id]).sort((a, b) => new Date(a.at) - new Date(b.at));
  const data = { day: ymd, word, list: list.filter((x) => x && !x.error), today };
  tomorrowCache = { at: Date.now(), data };
  return data;
}

/* ── The thinking ── */

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: {
    items: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      required: ['id', 'section', 'status', 'urgency', 'due', 'headline', 'actions'],
      properties: {
        id: { type: 'string' },
        section: { type: 'string', enum: ['new_lead', 'owe', 'follow_up', 'confirm'], description: 'Where it goes on Jude\'s checklist. new_lead = nobody has answered this new lead yet. owe = Jude owes them something (a quote, a link, an answer, a time, a call back). follow_up = Jude is waiting on them and it is time to nudge. confirm = only for confirming a visit that is already booked.' },
        status: { type: 'string', enum: ['needs_you', 'waiting_on_them', 'done'], description: 'needs_you = Jude owes something. waiting_on_them = ball is in their court and it is not yet time to nudge. done = nothing left to do.' },
        urgency: { type: 'string', enum: ['now', 'today', 'this_week', 'later'] },
        due: { type: 'string', description: 'YYYY-MM-DD when nothing can be done before a set day (e.g. "call me back in January" → 2027-01-02, a visit set for Monday → Sunday). Empty when it can be done now.' },
        headline: { type: 'string', description: 'One short plain line: what is going on and what is owed. e.g. "Said yes to $275 leaf cleanup, waiting on deposit OK"' },
        actions: { type: 'array', description: 'Empty when done. Otherwise the next concrete steps, most important first, max 3.', items: {
          type: 'object', additionalProperties: false,
          required: ['type', 'label', 'why', 'draft', 'move_to', 'tool_idea'],
          properties: {
            move_to: { type: 'string', description: 'For type reschedule or schedule: the agreed start of their Jobber assessment visit as YYYY-MM-DDTHH:MM (Eastern, 24h), e.g. 2026-12-07T16:30. Empty if no time is agreed yet, and empty for every other type.' },
            type: { type: 'string', enum: ['text', 'email', 'call', 'schedule', 'reschedule', 'estimate', 'quote', 'archive', 'money', 'order', 'jobber', 'note'], description: 'schedule = book a NEW assessment visit in Jobber on their request when they have none yet (fill move_to if a day/time was agreed). reschedule = move their already-booked Jobber assessment to a new agreed time (fill move_to). estimate = make/send their rough estimate (range). quote = turn the request into a real quote. archive = archive their Jobber request (they said no, or went quiet for good).' },
            label: { type: 'string', description: 'Button words, starting with a verb. e.g. "Text Natalie the deposit link"' },
            why: { type: 'string', description: 'Half a sentence of why, from the thread.' },
            draft: { type: 'string', description: 'For text/email: the exact message to send, in Jude\'s voice, with [brackets] for anything unknown. Empty for other types.' },
            tool_idea: { type: 'string', description: 'If a Hub button could do this whole step for Jude (beyond sending a text), name that tool in 3-6 words, e.g. "Send Stripe deposit link", "Book visit in Jobber". Empty if a text/email is enough.' },
          },
        } },
      },
    } },
  },
};

function systemPrompt(brain) {
  const rules = (brain.rules || []).map((r) => `- ${r.text}`).join('\n');
  const recent = (brain.log || []).slice(0, 30).map((l) => {
    if (l.outcome === 'edited') return `- ${l.who}: suggested "${l.label}". Jude changed the draft from "${(l.before || '').slice(0, 160)}" to "${(l.after || '').slice(0, 160)}"`;
    return `- ${l.who}: suggested "${l.label}" (${l.type}) → Jude ${l.outcome === 'did' ? 'did it' : l.outcome === 'skipped' ? 'SKIPPED it (not needed)' : l.outcome}`;
  }).join('\n');
  return `You are the office manager for Jude, owner of Hey Jude's Lawn Care in Rock Hill, SC (lawn mowing plans, leaf and bush cleanups, Christmas light installs). Each evening you read every conversation and tell Jude what is finished and what still needs him, and you prepare each next step so he only has to tap.

How to judge a conversation:
- done: the last exchange closed the loop (thanks, confirmed, canceled, season over, nothing promised). Spam and wrong numbers are done.
- needs_you: the other person asked something, said yes to something, sent info Jude needed, Jude promised something (a quote, a call back, a confirmation, a reschedule), or a call's next steps belong to Jude.
- waiting_on_them: Jude asked last and it has been under 2 days, or they said they will get back.
- If Jude asked last and it has been 2+ days with no answer on a live lead or open job, that is needs_you with a short follow-up text.
- Undelivered texts: needs_you, suggest a call.
- Leads (lights, leaves, quotes) go before everything else. Money owed to Jude is urgent.
- Supplier threads (e.g. Lights At Wholesale) count too: missing replies on orders are needs_you.
- due: when the next step can't happen before a set day (they said call back in January, the visit is Monday), set due to that day so it stays off Jude's list until then. Otherwise leave it empty.
- The newest messages win. If they said no (too expensive, went with someone else, not interested, not this year), it is done: never keep selling, never draft an estimate or a nudge, even if Jobber or the follow-up flag says otherwise. If Jude already replied kindly, nothing is owed.
- How Jude works a new lead (follow it exactly): 1) get their info (name, address) and make sure they're a client in Jobber, and ask for photos of the job; 2) follow up every 2 days until the photos come; 3) once photos are in, send their ROUGH ESTIMATE (type estimate: "Make Jane's rough estimate"); 4) follow up every 2 days until they answer the rough estimate (yes or no; they can answer by text or on the estimate page); 5) said yes → no visit: text them the 20% deposit link to get on the schedule (type money, "Send Jane the 20% deposit link"), then schedule the job; the final price (inside their range) is sent after the job; said no / more than expected / not right now → type archive ("Archive Jane's request") with a kind one-line text first if Jude hasn't already replied. Lines starting QUALIFYING / ROUGH ESTIMATE tell you which step they are on. Photos they texted show as [n photos].
- section for these: step 1 with no reply from Jude yet = new_lead; photos in and no estimate yet, or they said yes, or they said no = owe; waiting on photos or on their answer for 2+ days = follow_up (waiting under 2 days = waiting_on_them).
- Jobber lines show where the lead stands in Jobber. A new request with no texts or calls yet is needs_you now: draft the first text. An assessment done with no quote = needs_you, make the quote. A quote draft never sent = needs_you, send it. A sent quote with no answer for 2+ days = needs_you, a short follow-up text. Client asked for changes = needs_you.

Drafts follow these texting rules:
${DRAFT_RULES}

Emails: same voice, a bit fuller, a short greeting is fine.

Rules Jude taught you (always follow):
${rules || '- (none yet)'}

What Jude did with your recent suggestions (learn from it: stop suggesting what he skips, write like his edits):
${recent || '- (nothing yet)'}`;
}

async function think(client, brain, sources, focus) {
  const today = new Date().toLocaleString('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const follow = brain.follow || {};
  const body = sources.map((s) => `### id: ${s.srcId}\n${s.source === 'email' ? 'Email' : 'Text/phone'} with ${s.who}${s.isClient ? ' (existing client)' : ''}${follow[s.srcId] ? `\n⚑ KEEP FOLLOWING UP: Jude asked you to keep following up with ${s.who} until they give a clear answer. If Jude texted last and it has been 2+ days, this is needs_you with a fresh, short nudge (different wording from past nudges, never pushy). If they answered, handle their answer normally.` : ''}\n${s.text}`).join('\n\n');
  const r = await client.beta.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 12000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    system: systemPrompt(brain),
    messages: [{ role: 'user', content: `Now: ${today}.\n${focus || 'For each conversation below give one item with the same id.'}\n\n${body}` }],
  });
  const text = r.content.find((b) => b.type === 'text')?.text;
  return text ? JSON.parse(text).items : [];
}

async function pool(items, size, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n]).catch((e) => ({ error: e.message })); }
  }));
  return out;
}

function tallyTools(brain, item, who) {
  brain.tools = brain.tools || {};
  for (const a of item.actions || []) {
    const idea = (a.tool_idea || '').trim();
    if (!idea) continue;
    const k = Object.keys(brain.tools).find((x) => x.toLowerCase() === idea.toLowerCase()) || idea;
    const t = brain.tools[k] || { n: 0, who: [] };
    t.n += 1; t.last = new Date().toISOString();
    if (!t.who.includes(who)) t.who = [who, ...t.who].slice(0, 6);
    brain.tools[k] = t;
  }
}

const todayYmd = () => new Date().toLocaleDateString('en-CA', { timeZone: tz });
// Hidden until its day: the AI's due date, or Jude's "Later" (a new message brings it back sooner).
const notYet = (c) => (c.item?.due && c.item.due > todayYmd()) || (c.later && c.later.key === c.key && c.later.until > todayYmd());
function view(cache, brain) {
  const later = Object.entries(cache).filter(([, c]) => c.item && c.item.status !== 'done' && c.handledKey !== c.key && notYet(c))
    .map(([srcId, c]) => ({ srcId, who: c.src?.who, until: c.later?.key === c.key ? c.later.until : c.item.due, headline: c.item.headline, waiting: c.item.status === 'waiting_on_them' }))
    .sort((a, b) => (a.until > b.until ? 1 : -1));
  const items = Object.entries(cache)
    .filter(([, c]) => c.item && c.handledKey !== c.key && !notYet(c))
    .map(([srcId, c]) => ({ ...c.item, srcId, key: c.key, src: c.src, doneIdx: c.doneIdx || [] }))
    .sort((a, b) => new Date(b.src?.lastAt || 0) - new Date(a.src?.lastAt || 0));
  const tools = Object.entries(brain.tools || {}).map(([idea, t]) => ({ idea, ...t })).sort((a, b) => b.n - a.n).slice(0, 12);
  const follow = Object.entries(brain.follow || {}).map(([srcId, f]) => ({ srcId, ...f, status: cache[srcId]?.item?.status || 'unknown', headline: cache[srcId]?.item?.headline || '', lastAt: cache[srcId]?.src?.lastAt }));
  return { items, later, tools, rules: brain.rules || [], learned: (brain.log || []).length, follow };
}

const pub = (s) => ({ source: s.source, who: s.who, phone: s.phone, phoneNumberId: s.phoneNumberId, conversationId: s.conversationId, account: s.account, threadId: s.threadId, lastAt: s.lastAt, isClient: s.isClient, jobberUrl: s.jobberUrl, requestId: s.requestId });

async function run(db, { force } = {}) {
  const [cache, brain, quo, mail, jb] = await Promise.all([
    getKey(db, CACHE, {}),
    getKey(db, BRAIN, { rules: [], log: [], tools: {} }),
    loadQuoThreads(db, { includeDone: true }),
    gmailSources(db).catch(() => []),
    jobberByPhone(db).catch((e) => { console.warn('[manager] jobber', e.message); return {}; }),
  ]);
  const cutoff = Date.now() - DAYS * 864e5;
  const followed = brain.follow || {};
  // Done in Quo = Jude handled it. Keep those only for people we're already tracking or with open Jobber work.
  quo.threads = quo.threads.filter((t) => !t.done || cache[`quo:${t.id}`] || jb[last10(t.phone)] || followed[`quo:${t.id}`])
    // Jude's own phone (test texts) isn't a client.
    .filter((t) => !/^jude wilson$/i.test(t.name || '') && !OWN_PHONES.has(last10(t.phone)));
  // Same person on both Quo lines: only the newest thread counts (an old thread on the other line is stale).
  const newest = {};
  for (const t of quo.threads) { const k = last10(t.phone); if (!newest[k] || new Date(t.lastAt) > new Date(newest[k].lastAt)) newest[k] = t; }
  quo.threads = quo.threads.filter((t) => newest[last10(t.phone)] === t);
  const quoThreads = quo.threads.filter((t) => followed[`quo:${t.id}`] || new Date(t.lastAt) > cutoff).slice(0, MAX_ITEMS);
  // Jobber leads match any Quo thread (even an older one) so each person shows up once.
  const quoPhones = new Set(quo.threads.map((t) => last10(t.phone)));
  const jbThreads = quo.threads.filter((t) => jb[last10(t.phone)] && !quoThreads.includes(t));
  quoThreads.push(...jbThreads);
  const jbOnly = (await jobberOnlySources(jb, quoPhones)).filter((x) => x && !x.error);
  const live = new Set([...quoThreads.map((t) => `quo:${t.id}`), ...mail.map((m) => m.srcId), ...jbOnly.map((s) => s.srcId)]);
  // Drop threads that went quiet, were marked done in Quo, or left the inbox.
  for (const k of Object.keys(cache)) if (!live.has(k)) delete cache[k];

  const changedQuo = quoThreads.filter((t) => force || cache[`quo:${t.id}`]?.key !== quoKey(t, jb));
  const changedMail = mail.filter((m) => force || cache[m.srcId]?.key !== m.key);
  const changedJb = jbOnly.filter((s) => force || cache[s.srcId]?.key !== s.key);
  const sources = [...await pool(changedQuo, 4, (t) => quoSource(t, { jb })), ...changedMail, ...changedJb].filter((s) => s && !s.error);

  let thought = 0;
  if (sources.length) {
    if (!process.env.ANTHROPIC_API_KEY) throw Object.assign(new Error('ANTHROPIC_API_KEY is not set on the Hub server.'), { status: 500 });
    const client = new Anthropic();
    const batches = [];
    for (let i = 0; i < sources.length; i += BATCH) batches.push(sources.slice(i, i + BATCH));
    const results = await pool(batches, 3, (b) => think(client, brain, b));
    results.forEach((items, bi) => {
      if (!Array.isArray(items)) return;
      for (const s of batches[bi]) {
        const item = items.find((x) => x.id === s.srcId);
        if (!item) continue;
        thought++;
        cache[s.srcId] = { key: s.key, item, src: pub(s), doneIdx: [] };
        if (item.status === 'needs_you') tallyTools(brain, item, s.who);
        // They gave a clear answer and nothing is left to do → off the follow-up list on its own.
        if (item.status === 'done' && brain.follow) {
          for (const [k, f] of Object.entries(brain.follow)) if (k === s.srcId || (f.who && f.who === s.who)) delete brain.follow[k];
        }
      }
    });
  }
  // Keep the tiny bits that change without a new message fresh (names, etc.).
  for (const t of quoThreads) { const c = cache[`quo:${t.id}`]; if (c?.src) c.src.who = t.name || t.guessedName || c.src.who; }
  await Promise.all([setKey(db, CACHE, cache), setKey(db, BRAIN, brain)]);
  return { ...view(cache, brain), thought, checked: quoThreads.length + mail.length + jbOnly.length };
}

async function afterCall(db) {
  const [cache, brain, quo] = await Promise.all([getKey(db, CACHE, {}), getKey(db, BRAIN, { rules: [], log: [], tools: {} }), loadQuoThreads(db, { includeDone: true })]);
  let best = null;
  for (const t of quo.threads) for (const m of t.messages) {
    if (m.type === 'call' && m.duration > 20 && (!best || new Date(m.at) > new Date(best.m.at))) best = { t, m };
  }
  if (!best) return { error: 'No recent call found in Quo.' };
  const s = await quoSource(best.t, { fullCallId: best.m.id });
  const client = new Anthropic();
  const [item] = await think(client, brain, [s], `Jude just hung up from the call marked "Full call" below. List every follow-up he owes from that call (up to 3 actions, most important first): texts to send now (e.g. confirm what was agreed, send a link, recap the price), things to schedule, quotes to make, money to collect. Status should be needs_you unless truly nothing is owed. Give one item with id ${s.srcId}.`);
  if (!item) return { error: 'Could not read that call. Try again.' };
  cache[s.srcId] = { key: s.key, item, src: pub(s), doneIdx: [] };
  tallyTools(brain, item, s.who);
  await Promise.all([setKey(db, CACHE, cache), setKey(db, BRAIN, brain)]);
  return { item: { ...item, srcId: s.srcId, key: s.key, src: pub(s), doneIdx: [] }, callAt: best.m.at };
}

export async function handleManager(req, res, db, action) {
  if (action === 'manager') {
    if (req.method === 'GET' && !req.query?.run) {
      const [cache, brain] = await Promise.all([getKey(db, CACHE, {}), getKey(db, BRAIN, { rules: [], log: [], tools: {} })]);
      return res.json({ ...view(cache, brain), cached: true });
    }
    return res.json(await run(db, { force: !!req.body?.force }));
  }
  if (action === 'manager-tomorrow') {
    if (req.method === 'POST' && req.body?.id) {
      const brain = await getKey(db, BRAIN, { rules: [], log: [], tools: {} });
      brain.confirmed = Object.fromEntries(Object.entries({ ...(brain.confirmed || {}), [req.body.id]: new Date().toISOString() }).filter(([, at]) => Date.now() - new Date(at) < 21 * 864e5));
      await setKey(db, BRAIN, brain);
      tomorrowCache = { at: 0, data: null };
      return res.json({ ok: true });
    }
    return res.json(await tomorrowList(db));
  }
  if (action === 'manager-later' && req.method === 'POST') {
    const { srcId, key, until } = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until || '')) return res.status(400).json({ error: 'Pick a date' });
    const [cache, brain] = await Promise.all([getKey(db, CACHE, {}), getKey(db, BRAIN, { rules: [], log: [], tools: {} })]);
    if (cache[srcId]) cache[srcId].later = { until, key };
    await setKey(db, CACHE, cache);
    return res.json(view(cache, brain));
  }
  if (action === 'manager-move' && req.method === 'POST') {
    // Move a request's assessment in Jobber to a new start (Eastern wall clock), keeping its length (30 min default).
    const { requestId, when, minutes } = req.body || {};
    const m = String(when || '').match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/);
    if (!requestId || !m) return res.status(400).json({ error: 'Pick a day and time' });
    const { jobberQuery } = await import('./jobberClient.js');
    const r = await jobberQuery(`{ request(id: "${String(requestId).replace(/"/g, '')}") { assessment { id startAt endAt } } }`);
    const as = r?.request?.assessment;
    if (!as?.id) return res.status(404).json({ error: 'No assessment on that request in Jobber' });
    const len = Number(minutes) || (as.startAt && as.endAt ? Math.round((new Date(as.endAt) - new Date(as.startAt)) / 6e4) : 30) || 30;
    const endMin = Math.min(23 * 60 + 59, Number(m[2]) * 60 + Number(m[3]) + len);
    const endT = `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}:00`;
    const d = await jobberQuery('mutation($id: EncodedId!, $input: AssessmentEditInput!) { assessmentEdit(assessmentId: $id, input: $input) { userErrors { message } } }',
      { id: as.id, input: { schedule: { startAt: { date: m[1], time: `${m[2]}:${m[3]}:00`, timezone: tz }, endAt: { date: m[1], time: endT, timezone: tz } } } });
    const e = d?.assessmentEdit?.userErrors?.[0]?.message;
    if (e) return res.status(422).json({ error: e });
    tomorrowCache = { at: 0, data: null };
    return res.json({ ok: true });
  }
  if (action === 'manager-task' && req.method === 'POST') {
    // Today list: rename a Jobber task and/or move it to another day (all-day on that date).
    const { id, title, date } = req.body || {};
    const input = {};
    if (String(title || '').trim()) input.title = String(title).trim().slice(0, 200);
    if (date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Pick a date' });
      const off = new Date(`${date}T12:00:00Z`).toLocaleString('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).match(/GMT([+-]\d+)/)?.[1] || '-5';
      const start = new Date(`${date}T00:00:00${off.startsWith('-') ? '-' : '+'}${String(Math.abs(off)).padStart(2, '0')}:00`);
      Object.assign(input, { startAt: start.toISOString(), endAt: new Date(start.getTime() + 864e5 - 1000).toISOString(), allDay: true });
    }
    if (!id || !Object.keys(input).length) return res.status(400).json({ error: 'Nothing to change' });
    const { jobberQuery } = await import('./jobberClient.js');
    const d = await jobberQuery('mutation($id: EncodedId!, $input: TaskEditInput!) { taskEdit(taskId: $id, input: $input) { userErrors { message } } }', { id, input });
    const e = d?.taskEdit?.userErrors?.[0]?.message;
    if (e) return res.status(422).json({ error: e });
    tomorrowCache = { at: 0, data: null };
    return res.json({ ok: true });
  }
  if (action === 'manager-complete' && req.method === 'POST') {
    // Today list: an assessment is marked complete in Jobber; a task is only hidden (Jobber's API can't complete tasks).
    const { id, kind } = req.body || {};
    if (kind === 'look') {
      const { jobberQuery } = await import('./jobberClient.js');
      const d = await jobberQuery('mutation($id: EncodedId!) { assessmentComplete(assessmentId: $id) { userErrors { message } } }', { id });
      const e = d?.assessmentComplete?.userErrors?.[0]?.message;
      if (e) return res.status(422).json({ error: e });
    }
    const brain = await getKey(db, BRAIN, { rules: [], log: [], tools: {} });
    brain.confirmed = { ...(brain.confirmed || {}), [id]: new Date().toISOString() };
    await setKey(db, BRAIN, brain);
    tomorrowCache = { at: 0, data: null };
    return res.json({ ok: true });
  }
  if (action === 'manager-after-call') {
    const r = await afterCall(db);
    return res.status(r.error ? 404 : 200).json(r);
  }
  if (action === 'manager-feedback' && req.method === 'POST') {
    const { srcId, key, idx, label, type, outcome, before, after, who } = req.body || {};
    const [cache, brain] = await Promise.all([getKey(db, CACHE, {}), getKey(db, BRAIN, { rules: [], log: [], tools: {} })]);
    brain.log = [{ at: new Date().toISOString(), who: String(who || '').slice(0, 60), label: String(label || '').slice(0, 120), type, outcome, before: String(before || '').slice(0, 400), after: String(after || '').slice(0, 400) }, ...(brain.log || [])].slice(0, 80);
    const c = cache[srcId];
    if (c && c.key === key && Number.isInteger(idx)) {
      c.doneIdx = [...new Set([...(c.doneIdx || []), idx])];
      if (c.doneIdx.length >= (c.item?.actions || []).length) c.handledKey = c.key; // every step handled → off the list
    }
    await Promise.all([setKey(db, CACHE, cache), setKey(db, BRAIN, brain)]);
    return res.json({ ok: true, learned: brain.log.length });
  }
  if (action === 'manager-handled' && req.method === 'POST') {
    const { srcId, key } = req.body || {};
    const cache = await getKey(db, CACHE, {});
    if (cache[srcId]) cache[srcId].handledKey = key;
    await setKey(db, CACHE, cache);
    return res.json({ ok: true });
  }
  if (action === 'manager-redraft' && req.method === 'POST') {
    const { srcId, key, idx, current, instruction } = req.body || {};
    const ask = String(instruction || '').trim().slice(0, 600);
    if (!ask) return res.status(400).json({ error: 'Say how to change it.' });
    const [cache, brain] = await Promise.all([getKey(db, CACHE, {}), getKey(db, BRAIN, { rules: [], log: [], tools: {} })]);
    const c = cache[srcId];
    if (!c) return res.status(404).json({ error: 'Check everything again first.' });
    let history = '';
    if (c.src?.source === 'text' && c.src.phone && c.src.phoneNumberId) {
      const { data } = await quo(`/messages?phoneNumberId=${c.src.phoneNumberId}&participants=${encodeURIComponent(c.src.phone)}&maxResults=25`).catch(() => ({ data: [] }));
      history = (data || []).filter((m) => m.text).sort((x, y) => new Date(x.createdAt) - new Date(y.createdAt))
        .map((m) => `[${fmt(m.createdAt)}] ${m.direction === 'incoming' ? c.src.who : 'Jude'}: ${m.text}`).join('\n');
    }
    const a = c.item?.actions?.[idx] || {};
    const client = new Anthropic();
    const r = await client.beta.messages.create({
      model: 'claude-opus-5-5', max_tokens: 3000,
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object', additionalProperties: false, required: ['draft'], properties: { draft: { type: 'string' } } } } },
      system: systemPrompt(brain),
      messages: [{ role: 'user', content: `Conversation with ${c.src?.who}:\n${history || c.item?.headline || ''}\n\nYou drafted this ${a.type === 'email' ? 'email' : 'text'} for "${a.label}":\n"${current || a.draft}"\n\nJude wants it rewritten like this: ${ask}\n\nWrite the new version only.` }],
    });
    const text = r.content.find((b) => b.type === 'text')?.text;
    const draft = text ? JSON.parse(text).draft : '';
    if (!draft) return res.status(502).json({ error: 'No draft came back. Try again.' });
    if (c.key === key && c.item?.actions?.[idx]) c.item.actions[idx].draft = draft;
    brain.log = [{ at: new Date().toISOString(), who: c.src?.who || '', label: a.label || '', type: a.type, outcome: `asked to redo it: "${ask.slice(0, 200)}"` }, ...(brain.log || [])].slice(0, 80);
    await Promise.all([setKey(db, CACHE, cache), setKey(db, BRAIN, brain)]);
    return res.json({ draft });
  }
  if (action === 'manager-follow' && req.method === 'POST') {
    const { srcId, who, on } = req.body || {};
    const [cache, brain] = await Promise.all([getKey(db, CACHE, {}), getKey(db, BRAIN, { rules: [], log: [], tools: {} })]);
    brain.follow = brain.follow || {};
    if (on) brain.follow[srcId] = { who: String(who || '').slice(0, 60), since: new Date().toISOString() };
    else delete brain.follow[srcId];
    // Following up = off "Needs you" until the next nudge comes due (the thread's key moves every 2 days, or on a new message).
    if (on && cache[srcId]) cache[srcId].handledKey = cache[srcId].key;
    await Promise.all([setKey(db, CACHE, cache), setKey(db, BRAIN, brain)]);
    return res.json(view(cache, brain));
  }
  if (action === 'manager-rule' && req.method === 'POST') {
    const brain = await getKey(db, BRAIN, { rules: [], log: [], tools: {} });
    brain.rules = brain.rules || [];
    if (Number.isInteger(req.body?.remove)) brain.rules.splice(req.body.remove, 1);
    else if (String(req.body?.text || '').trim()) brain.rules.push({ text: String(req.body.text).trim().slice(0, 300), at: new Date().toISOString() });
    await setKey(db, BRAIN, brain);
    return res.json({ rules: brain.rules });
  }
  return res.status(400).json({ error: 'Unknown manager action' });
}
