import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import LeadAreaMap from '../components/LeadAreaMap';
import LightsLivePanel from '../components/LightsLivePanel';
import LightsAutomations from '../components/LightsAutomations';

// Lights text bot, test mode: you play the Facebook lead, the bot texts back. Nothing is ever sent.
// Teach it with rules; switch it on per ad form (live texting comes after testing).

const newId = () => `t${Math.random().toString(36).slice(2, 10)}`;
const offerText = (form = '') => { const f = form.toLowerCase(); return f.includes('$150') ? '$150 off their install' : f.includes('door') ? 'Free front door lights with install' : f.includes('wreath') ? 'Free wreath with install' : ''; };
function Row({ k, v }) { return <div className="flex gap-3 py-1 text-sm"><span className="w-24 shrink-0 text-muted">{k}</span><span className="text-primary">{v || <span className="text-muted">—</span>}</span></div>; }
function Section({ title, children }) { return <div className="pt-3 mt-3 border-t border-border-default"><p className="text-[11px] font-bold uppercase tracking-wide text-muted mb-1">{title}</p>{children}</div>; }
const FORMS = ['Lights - $150 off (Dec 202)', 'Lights - Free door lights', 'Lights - Free wreath', 'Lights - Price quote'];
const STATUS = { asking: ['Asking', 'bg-surface-alt text-secondary'], qualified: ['✅ Qualified → Jude', 'bg-green-500/15 text-green-600'], handoff: ['🙋 Needs Jude', 'bg-amber-500/15 text-amber-600'], stop: ['🛑 Stopped', 'bg-red-500/15 text-red-500'], skipped: ['⏭️ Skipped, not texted', 'bg-red-500/15 text-red-500'] };

export default function LightsBot() {
  const { session } = useAuth();
  const token = session?.access_token || '';
  const [lead, setLead] = useState({ first: 'Jude', last: 'Wilson', phone: '(803) 902-7447', email: '', street: '1678 Saybrook Court', city: 'Rock Hill', form: FORMS[2], extra: ['what would you like lit up: go_all_out'], homeValue: 250000 });
  const [history, setHistory] = useState([]);
  const [facts, setFacts] = useState(null);
  const [status, setStatus] = useState('');
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [rules, setRules] = useState('');
  const [rulesSaved, setRulesSaved] = useState(true);
  const [cfg, setCfg] = useState({ on: {}, forms: [] });
  const [convos, setConvos] = useState([]);
  const [geo, setGeo] = useState(null);
  const [cid, setCid] = useState(() => newId());
  const [tab, setTab] = useState('live');
  const end = useRef(null);

  const api = useCallback(async (action, body) => {
    const r = await fetch(`/api/quo?action=${action}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
    return d;
  }, [token]);

  useEffect(() => {
    if (!token) return;
    api('lightsbot-rules').then((d) => setRules(d.rules || '')).catch(() => {});
    api('lightsbot-config').then(setCfg).catch(() => {});
    api('lightsbot-convos').then((d) => setConvos(d.convos || [])).catch(() => {});
  }, [api, token]);
  const loadConvos = () => api('lightsbot-convos').then((d) => setConvos(d.convos || [])).catch(() => {});
  const open = (c) => { setCid(c.id); setLead(c.lead || lead); setHistory(c.history || []); setFacts(c.facts || null); setStatus(c.status || ''); setNote(c.note || ''); setErr(''); };
  const remove = async (id) => { await api('lightsbot-convos', { remove: id }).catch(() => {}); if (id === cid) reset(); loadConvos(); };
  // Exact map pin for the test lead's address (debounced while typing).
  useEffect(() => {
    if (!token || !lead.street) return undefined;
    const addr = `${lead.street}, ${lead.city || 'Rock Hill'}, SC`;
    const t = setTimeout(() => { api(`lightsbot-geo&addr=${encodeURIComponent(addr)}`).then((g) => setGeo({ addr, ...g })).catch(() => setGeo(null)); }, 600);
    return () => clearTimeout(t);
  }, [api, token, lead.street, lead.city]);
  // Scroll only the chat inside the phone, never the whole page.
  useEffect(() => { const el = end.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); }, [history, busy]);

  const turn = async (mode, h) => {
    setBusy(true); setErr('');
    try {
      const g = geo?.street ? geo : null;
      const out = await api('lightsbot-sim', { id: cid, lead: { ...lead, housePhoto: g ? true : (geo?.addr === `${lead.street}, ${lead.city || 'Rock Hill'}, SC` ? false : undefined), houseAddr: geo?.short || '', miles: geo?.miles }, history: h, mode });
      setFacts(out.facts); setStatus(out.status); setNote(out.note || '');
      setHistory(out.reply ? [...h, ...(out.sendHousePhoto && geo?.street ? [{ from: 'bot', img: geo.street, text: '' }] : []), { from: 'bot', text: out.reply, waits: out.waits }] : h);
      loadConvos();
    } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  const send = () => { const t = msg.trim(); if (!t || busy) return; const h = [...history, { from: 'lead', text: t }]; setHistory(h); setMsg(''); turn('reply', h); };
  const reset = () => { setCid(newId()); setHistory([]); setFacts(null); setStatus(''); setNote(''); setErr(''); };
  const saveRules = async () => { await api('lightsbot-rules', { rules }).catch((e) => setErr(e.message)); setRulesSaved(true); };
  const flip = async (form) => { const on = { ...cfg.on, [form]: !cfg.on[form] }; setCfg({ ...cfg, on }); await api('lightsbot-config', { on, minValue: cfg.minValue, nextOpen: cfg.nextOpen, maxMiles: cfg.maxMiles }).catch((e) => setErr(e.message)); };
  const allForms = [...new Set([...FORMS, ...(cfg.forms || [])])];

  return (
    <div className="p-4 space-y-4">
    <div className="flex gap-1 border-b border-border-default">
      {[['live', '📲 Live leads'], ['auto', '⚙️ Automations'], ['test', '🧪 Test chat']].map(([k, l]) => (
        <button key={k} type="button" onClick={() => setTab(k)} className={`px-3 py-2 text-sm font-semibold cursor-pointer border-b-2 -mb-px ${tab === k ? 'border-[#0a84ff] text-primary' : 'border-transparent text-muted'}`}>{l}</button>
      ))}
    </div>
    {tab === 'live' && <LightsLivePanel api={api} />}
    {tab === 'auto' && <LightsAutomations api={api} />}
    {tab === 'test' && (
    <div className="grid gap-6 lg:grid-cols-[260px_1fr_320px]">
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-sm font-bold text-primary">Conversations</p>
          <button type="button" onClick={reset} className="rounded-lg bg-[#0a84ff] px-2.5 py-1 text-xs font-bold text-white cursor-pointer">+ New test</button>
        </div>
        {!convos.length && <p className="text-xs text-muted">No conversations yet. Real leads show up here once the bot is live.</p>}
        {convos.map((c) => {
          const last = (c.history || []).slice(-1)[0];
          return (
            <div key={c.id} onClick={() => open(c)} className={`group rounded-xl border p-2.5 cursor-pointer ${c.id === cid ? 'border-[#0a84ff] bg-[#0a84ff]/10' : 'border-border-default hover:bg-surface-alt/40'}`}>
              <div className="flex items-center gap-2">
                <p className="flex-1 truncate text-sm font-semibold text-primary">{`${c.lead?.first || ''} ${c.lead?.last || ''}`.trim() || 'Lead'}</p>
                {c.test && <span className="rounded bg-surface-alt px-1 text-[10px] font-bold text-muted">TEST</span>}
                <button type="button" onClick={(e) => { e.stopPropagation(); remove(c.id); }} className="hidden group-hover:block text-xs text-muted cursor-pointer" title="Delete this test">✕</button>
              </div>
              {c.status && <span className={`inline-block mt-1 rounded-full px-1.5 py-0.5 text-[10px] font-bold ${STATUS[c.status]?.[1]}`}>{STATUS[c.status]?.[0]}</span>}
              <p className="mt-1 truncate text-xs text-muted">{last ? `${last.from === 'bot' ? 'Bot: ' : ''}${last.text}` : c.note || ''}</p>
            </div>
          );
        })}
      </div>
      <div className="flex flex-col items-center gap-3">
        <div className="flex items-center gap-2 flex-wrap justify-center">
          <span className="text-xs text-muted">You're the lead, on their iPhone. Nothing gets texted.</span>
          {status && <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${STATUS[status]?.[1]}`}>{STATUS[status]?.[0]}</span>}
        </div>
        {/* iPhone */}
        <div className="w-[390px] max-w-full h-[780px] max-h-[82vh] rounded-[52px] border-[10px] border-[#1c1c1e] bg-black shadow-2xl flex flex-col overflow-hidden relative" style={{ fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif' }}>
          <div className="absolute top-2 left-1/2 -translate-x-1/2 w-28 h-7 rounded-full bg-black z-10" />
          <div className="flex justify-between px-7 pt-3 pb-1 text-[13px] font-semibold text-white"><span>9:41</span><span>5G ▮</span></div>
          <div className="flex flex-col items-center pt-4 pb-2 border-b border-white/10 bg-[#1c1c1e]/80">
            <div className="w-12 h-12 rounded-full bg-gradient-to-b from-[#a1a1a6] to-[#6e6e73] flex items-center justify-center text-white text-lg font-semibold">HJ</div>
            <p className="text-[11px] text-white mt-1">Hey Jude's ›</p>
          </div>
          <div ref={end} className="flex-1 overflow-y-auto px-3 py-3 space-y-1">
            {!history.length && !busy && (
              <button type="button" onClick={() => turn('start', [])} className="mx-auto block mt-24 rounded-full bg-[#0a84ff] px-5 py-2 text-sm font-semibold text-white cursor-pointer">▶ Start: they get the first text</button>
            )}
            {history.length > 0 && <p className="text-center text-[11px] text-[#8e8e93] pb-2">Text Message · Today</p>}
            {history.map((m, i) => {
              const mine = m.from === 'lead'; const lastOfRun = history[i + 1]?.from !== m.from;
              return (
                <div key={i} className={`flex ${mine ? 'justify-end' : 'justify-start'} ${lastOfRun ? 'pb-1.5' : ''}`}>
                  {m.img ? <img src={m.img} alt="" className="max-w-[75%] rounded-[18px]" /> : <p className={`max-w-[75%] px-3 py-[7px] text-[15px] leading-snug whitespace-pre-wrap ${mine ? 'bg-[#0a84ff] text-white' : 'bg-[#26252a] text-white'} ${lastOfRun ? (mine ? 'rounded-[18px] rounded-br-[4px]' : 'rounded-[18px] rounded-bl-[4px]') : 'rounded-[18px]'}`}>{m.text}</p>}
                  {m.waits && <span className="self-end ml-1 text-[10px] text-[#8e8e93]">⏰ sends 8 AM</span>}
                </div>
              );
            })}
            {busy && <div className="flex"><p className="rounded-[18px] bg-[#26252a] px-4 py-2 text-[#8e8e93] tracking-widest">•••</p></div>}
          </div>
          <div className="flex items-center gap-2 px-3 pt-2 pb-6">
            <span className="w-8 h-8 rounded-full bg-[#26252a] text-[#8e8e93] flex items-center justify-center text-xl">+</span>
            <div className="flex-1 flex items-center rounded-full border border-[#3a3a3c] pl-3 pr-1 py-1">
              <input value={msg} onChange={(e) => setMsg(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && send()} disabled={!history.length || busy}
                placeholder="Text Message" className="flex-1 bg-transparent text-[15px] text-white placeholder-[#636366] outline-none" />
              <button type="button" onClick={send} disabled={!msg.trim() || busy} className="w-7 h-7 rounded-full bg-[#0a84ff] text-white font-bold cursor-pointer disabled:opacity-0">↑</button>
            </div>
          </div>
          <div className="absolute bottom-1.5 left-1/2 -translate-x-1/2 w-32 h-1 rounded-full bg-white/80" />
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => turn('nudge', history)} disabled={!history.length || busy} title="Pretend they went quiet" className="rounded-lg border border-border-default px-3 py-2 text-sm font-bold text-secondary cursor-pointer disabled:opacity-40">😶 Ghost (they go quiet)</button>
          <button type="button" onClick={reset} className="rounded-lg border border-border-default px-3 py-2 text-sm text-muted cursor-pointer">Reset</button>
        </div>
        {note && <p className="max-w-[390px] text-xs text-center text-secondary">📝 For Jude: {note}</p>}
        {err && <p className="text-xs text-center text-red-500">{err}</p>}
      </div>

      <div className="space-y-4">
        {(() => {
          const addr = `${lead.street}, ${lead.city || 'Rock Hill'}, SC`;
          const g = lead.street && geo?.addr === addr ? geo : null;
          const q = g?.lat ? `${g.lat},${g.lng}` : encodeURIComponent(addr);
          const far = Number.isFinite(g?.miles) && g.miles > (cfg.maxMiles ?? 15);
          const nice = (v) => String(v || '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
          const answers = (lead.extra || []).map((x) => { const [k, ...v] = String(x).split(':'); return [nice(k), nice(v.join(':').trim())]; });
          return (
            <div className="rounded-xl border border-border-default p-4">
              <div className="flex items-start gap-2">
                <div className="flex-1">
                  <p className="text-lg font-bold text-primary">{`${lead.first || ''} ${lead.last || ''}`.trim() || 'Lead'}</p>
                  <p className="text-xs text-muted">Facebook ad · {lead.form}</p>
                </div>
                {status && <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${STATUS[status]?.[1]}`}>{STATUS[status]?.[0]}</span>}
              </div>

              <Section title="Contact">
                <Row k="Phone" v={lead.phone} />
                <Row k="Email" v={lead.email} />
                <Row k="Address" v={g?.short || lead.street} />
              </Section>

              <Section title="Offer">
                <p className="text-sm font-semibold text-primary">🎁 {offerText(lead.form) || 'No offer (price quote form)'}</p>
              </Section>

              {answers.length > 0 && <Section title="Their form answers">{answers.map(([k, v]) => <Row key={k} k={k} v={v} />)}</Section>}

              <Section title="Qualified by the bot">
                <Row k="Lit up" v={facts?.areas} />
                <Row k="Color" v={facts?.color} />
                <Row k="When" v={facts?.when} />
                {note && <p className="mt-1 text-xs text-secondary">📝 {note}</p>}
              </Section>

              {lead.street && (
                <Section title="House">
                  {g?.home && <LeadAreaMap home={g.home} lead={g} miles={g.miles} maxMiles={cfg.maxMiles ?? 15} far={far} />}
                  {Number.isFinite(g?.miles) && <p className={`mt-1 text-xs font-bold ${far ? 'text-red-500' : 'text-green-600'}`}>{g.miles} mi from you (832 Wren Dr) · {g.milesDowntown} mi from downtown Rock Hill{far ? ' · outside your area' : ''}</p>}
                  {g?.street && <img src={g.street} alt="Front of their house" className="mt-2 w-full rounded-lg" />}
                  <iframe title="map" src={`https://maps.google.com/maps?q=${q}&t=k&z=18&output=embed`} className="mt-2 w-full h-48 rounded-lg border-0" loading="lazy" />
                  <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                    {lead.homeValue ? <span className="text-secondary">Worth ~${Number(lead.homeValue).toLocaleString()} <span className="text-muted">(test)</span></span> : null}
                    {g?.streetDate && <span className="text-muted">Photo {g.streetDate}</span>}
                  </div>
                  {g?.notFound && <p className="mt-1 text-xs font-bold text-amber-500">⚠️ Couldn't find this exact address. Ask them for a photo.</p>}
                  <div className="mt-2 flex gap-3 text-xs font-bold">
                    <a href={g?.lat ? `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${g.lat},${g.lng}` : `https://www.google.com/maps/search/?api=1&query=${q}`} target="_blank" rel="noreferrer" className="text-[#0a84ff]">Street View ↗</a>
                    <a href={`https://www.zillow.com/homes/${q}_rb/`} target="_blank" rel="noreferrer" className="text-[#0a84ff]">Zillow ↗</a>
                  </div>
                </Section>
              )}
            </div>
          );
        })()}

        <details className="rounded-xl border border-border-default p-3">
          <summary className="text-sm font-bold text-primary cursor-pointer">✏️ Edit test lead</summary>
          <div className="mt-2 space-y-2">
            {[['first', 'First'], ['last', 'Last'], ['phone', 'Phone'], ['email', 'Email'], ['street', 'Street address'], ['city', 'City']].map(([k, ph]) => (
              <input key={k} value={lead[k] || ''} onChange={(e) => setLead({ ...lead, [k]: e.target.value })} placeholder={ph} className="w-full rounded border border-border-default bg-transparent px-2 py-1 text-sm text-primary" />
            ))}
            <label className="flex items-center gap-2 text-sm text-secondary">Home worth $
              <input type="number" step="10000" value={lead.homeValue || ''} onChange={(e) => { setLead({ ...lead, homeValue: Number(e.target.value) }); reset(); }} className="flex-1 rounded border border-border-default bg-transparent px-2 py-1 text-sm text-primary" />
            </label>
            <select value={lead.form} onChange={(e) => { setLead({ ...lead, form: e.target.value }); reset(); }} className="w-full rounded border border-border-default bg-transparent px-2 py-1 text-sm text-primary">
              {FORMS.map((f) => <option key={f}>{f}</option>)}
            </select>
          </div>
        </details>

        <div className="rounded-xl border border-border-default p-3 space-y-2">
          <p className="text-sm font-bold text-primary">🎓 Teach it</p>
          <p className="text-xs text-muted">One rule per line. These win over its script. e.g. "Never say 'awesome'" · "Ask for the photo first".</p>
          <textarea value={rules} onChange={(e) => { setRules(e.target.value); setRulesSaved(false); }} rows={6} className="w-full rounded border border-border-default bg-transparent px-2 py-1 text-sm text-primary" />
          <button type="button" onClick={saveRules} disabled={rulesSaved} className="rounded-lg bg-[#b4ff00] px-3 py-1.5 text-xs font-bold text-black cursor-pointer disabled:opacity-40">{rulesSaved ? 'Saved' : 'Save rules'}</button>
        </div>

        <div className="rounded-xl border border-border-default p-3 space-y-2">
          <p className="text-sm font-bold text-primary">Live switch per ad form</p>
          <label className="flex items-center gap-2 text-sm text-secondary">Next open installs
            <input value={cfg.nextOpen || ''} onChange={(e) => setCfg({ ...cfg, nextOpen: e.target.value })} onBlur={() => api('lightsbot-config', { on: cfg.on, minValue: cfg.minValue, nextOpen: cfg.nextOpen, maxMiles: cfg.maxMiles }).catch((er) => setErr(er.message))} placeholder="e.g. Dec 14" className="flex-1 rounded border border-border-default bg-transparent px-2 py-1 text-sm text-primary" />
          </label>
          <label className="flex items-center gap-2 text-sm text-secondary">Max distance (miles)
            <input type="number" value={cfg.maxMiles ?? 15} onChange={(e) => setCfg({ ...cfg, maxMiles: Number(e.target.value) })} onBlur={() => api('lightsbot-config', { on: cfg.on, minValue: cfg.minValue, nextOpen: cfg.nextOpen, maxMiles: cfg.maxMiles }).catch((er) => setErr(er.message))} className="w-20 rounded border border-border-default bg-transparent px-2 py-1 text-sm text-primary" />
          </label>
          <label className="flex items-center gap-2 text-sm text-secondary">Don't text homes under $
            <input type="number" step="10000" value={cfg.minValue ?? 100000} onChange={(e) => setCfg({ ...cfg, minValue: Number(e.target.value) })} onBlur={() => api('lightsbot-config', { on: cfg.on, minValue: cfg.minValue, nextOpen: cfg.nextOpen, maxMiles: cfg.maxMiles }).catch((er) => setErr(er.message))} className="w-28 rounded border border-border-default bg-transparent px-2 py-1 text-sm text-primary" />
          </label>
          <p className="text-xs text-muted">Texts only go out 8 AM–7 PM. Not live yet: real texting turns on after testing.</p>
          {allForms.map((f) => (
            <label key={f} className="flex items-center justify-between gap-2 text-sm text-secondary cursor-pointer">
              <span className="truncate">{f}</span>
              <input type="checkbox" checked={!!cfg.on[f]} onChange={() => flip(f)} />
            </label>
          ))}
        </div>
      </div>
    </div>
    )}
    </div>
  );
}
