// Hub "AI Agents": small automations Jude can switch on/off, run now, and see the last result of.
// Settings: app_state ai-agents = { [id]: { on } }. Log: app_state ai-agents-log = [{ id, at, ok, text }].
import { getSupabaseAdmin } from './supabaseAdmin.js';
import { sendPush } from './push.js';

const orgOf = async (db) => (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;

export async function agentSettings(db = getSupabaseAdmin()) {
  const { data } = await db.from('app_state').select('value').eq('key', 'ai-agents').maybeSingle();
  return data?.value && typeof data.value === 'object' ? data.value : {};
}
export async function isAgentOn(id) {
  const s = await agentSettings();
  const a = AGENTS.find((x) => x.id === id);
  return s[id]?.on ?? a?.defaultOn ?? true;
}
export async function logAgent(id, ok, text) {
  try {
    const db = getSupabaseAdmin();
    const { data } = await db.from('app_state').select('value').eq('key', 'ai-agents-log').maybeSingle();
    const list = [{ id, at: new Date().toISOString(), ok, text: String(text).slice(0, 300) }, ...(Array.isArray(data?.value) ? data.value : [])].slice(0, 100);
    const org = await orgOf(db);
    await db.from('app_state').upsert({ key: 'ai-agents-log', value: list, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
  } catch { /* logging never breaks an agent */ }
}

// Tomorrow's Rock Hill weather → work or not. Judged on 8 AM–5 PM rain, overnight rain is a heads-up.
async function weatherReport() {
  const u = 'https://api.open-meteo.com/v1/forecast?latitude=34.92&longitude=-81.03&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max&hourly=precipitation_probability,precipitation&temperature_unit=fahrenheit&precipitation_unit=inch&wind_speed_unit=mph&timezone=America%2FNew_York&forecast_days=2';
  const w = await (await fetch(u, { signal: AbortSignal.timeout(8000) })).json();
  const d = w.daily; const day = d.time[1];
  const hrs = w.hourly.time.map((t, k) => ({ h: +t.slice(11, 13), day: t.slice(0, 10), p: w.hourly.precipitation_probability[k], mm: w.hourly.precipitation[k] }));
  const work = hrs.filter((x) => x.day === day && x.h >= 8 && x.h <= 17);
  const workPop = Math.max(0, ...work.map((x) => x.p));
  const workIn = work.reduce((t, x) => t + (x.mm || 0), 0);
  const overnight = hrs.filter((x) => (x.day === d.time[0] && x.h >= 18) || (x.day === day && x.h < 8)).reduce((t, x) => t + (x.mm || 0), 0);
  const verdict = workPop < 40 && workIn < 0.1 ? '✅ Work day' : workPop < 70 && workIn < 0.3 ? '⚠️ Maybe: watch the radar' : '❌ Rain day';
  const dayName = new Date(`${day}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long' });
  const title = `${verdict} ${dayName}`;
  const body = `High ${Math.round(d.temperature_2m_max[1])}° / low ${Math.round(d.temperature_2m_min[1])}° · ${workPop}% rain 8a–5p${workIn >= 0.01 ? ` (${workIn.toFixed(2)}")` : ''}${overnight >= 0.05 ? ` · ${overnight.toFixed(2)}" overnight, wet grass early` : ''} · wind ${Math.round(d.wind_speed_10m_max[1])} mph`;
  const r = await sendPush({ title, body, url: '/', tag: `wx-${day}` });
  return `${title}: ${body}${r.sent ? '' : ' (no phone got it)'}`;
}

// id, emoji, name, what it does, when it runs, run() for scheduled ones (event ones fire from their webhook).
export const AGENTS = [
  { id: 'weather', emoji: '🌦️', name: 'Weather report', what: 'Tomorrow’s Rock Hill forecast and whether to work: rain chance during work hours (8–5), overnight rain, temps and wind.', when: 'Every evening at 7 PM', run: weatherReport, defaultOn: true },
  { id: 'new-lead', emoji: '🆕', name: 'New lead alert', what: 'Pings your phone the moment a new request lands in Jobber (website form, lights form, or added by hand).', when: 'Instantly, on every new request', defaultOn: true },
  { id: 'estimate-alerts', emoji: '👀', name: 'Estimate alerts', what: 'Pings you when a client opens their price range page, and when they tap Yes / More than expected / Not right now.', when: 'Instantly, when they open or answer', defaultOn: true },
];

export async function runAgent(id, why = 'manual') {
  const a = AGENTS.find((x) => x.id === id);
  if (!a?.run) return { ok: false, text: 'This one runs on its own when something happens.' };
  try { const text = await a.run(); await logAgent(id, true, `${why === 'cron' ? '' : 'Run now · '}${text}`); return { ok: true, text }; }
  catch (e) { await logAgent(id, false, e.message); return { ok: false, text: e.message }; }
}
