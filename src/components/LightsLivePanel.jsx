import { useCallback, useEffect, useState } from 'react';
import LightsOptionsBox from './LightsOptionsBox';

// Live lights bot leads. Approve mode: every text waits here for Jude — Send it, edit it, or "Try again" with a note.
const LABEL = { asking: 'Bot texting', qualified: '✅ Qualified', handoff: '🙋 Needs you', stop: '🛑 Stopped', skipped: '⏭️ Not texted' };

export default function LightsLivePanel({ api }) {
  const [list, setList] = useState([]);
  const [cfg, setCfg] = useState(null);
  const [edit, setEdit] = useState({});
  const [say, setSay] = useState({});
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const load = useCallback(() => api('lightsbot-live').then((d) => { setList(d.list || []); setCfg(d.cfg); }).catch((e) => setErr(e.message)), [api]);
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);
  const act = async (action, body, tag) => { setBusy(tag); setErr(''); try { await api(action, body); await load(); } catch (e) { setErr(e.message); } setBusy(''); };

  return (
    <div className="rounded-xl border border-border-default p-3 space-y-3">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-sm font-bold text-primary">📲 Live leads {cfg?.testOnly && <span className="ml-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-600">test: your phone only</span>}</p>
        <button type="button" disabled={!!busy} onClick={() => act('lightsbot-live-test', {}, 'test')} className="rounded-lg border border-border-default px-2.5 py-1 text-xs font-bold text-primary cursor-pointer disabled:opacity-40">{busy === 'test' ? 'Starting…' : 'Pretend I filled out the form'}</button>
      </div>
      {err && <p className="text-xs text-red-500">{err}</p>}
      {!list.length && <p className="text-xs text-muted">No live leads yet.</p>}
      {list.map((c) => {
        const name = `${c.lead?.first || c.raw?.first || ''} ${c.lead?.last || c.raw?.last || ''}`.trim() || c.phone;
        const d = c.draft;
        return (
          <div key={c.phone} className={`rounded-xl border p-3 space-y-2 ${d ? 'border-[#0a84ff]' : 'border-border-default'}`}>
            <div className="flex items-center gap-2 text-sm">
              <b className="flex-1 text-primary">{name} <span className="font-normal text-muted">· {c.lead?.houseAddr || c.raw?.street || ''}</span></b>
              <span className="text-xs text-secondary">{c.paused ? '✋ You took over' : c.queued ? '⏰ Waits for 8 AM' : LABEL[c.status] || c.status}</span>
            </div>
            <div className="max-h-56 overflow-y-auto space-y-1">
              {(c.history || []).map((m, i) => (
                <div key={i} className={`flex ${m.from === 'lead' ? 'justify-start' : 'justify-end'}`}>
                  <p className={`max-w-[80%] whitespace-pre-wrap rounded-2xl px-3 py-1.5 text-sm ${m.from === 'lead' ? 'bg-surface-alt text-primary' : m.from === 'jude' ? 'bg-green-600 text-white' : 'bg-[#0a84ff] text-white'}`}>{m.text}</p>
                </div>
              ))}
            </div>
            {c.note && <p className="text-xs text-secondary">📝 {c.note}</p>}
            {c.options && <LightsOptionsBox api={api} phone={c.phone} onChange={load} />}
            {d && (
              <div className="space-y-2 rounded-lg bg-[#0a84ff]/10 p-2">
                <p className="text-xs font-bold text-primary">Is this good? {d.status !== 'asking' && <span className="font-normal text-secondary">(after this: {LABEL[d.status]})</span>}</p>
                <textarea rows={4} value={edit[c.phone] ?? d.text} onChange={(e) => setEdit({ ...edit, [c.phone]: e.target.value })} className="w-full rounded-lg border border-border-default bg-transparent p-2 text-sm text-primary" />
                <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={!!busy} onClick={() => act('lightsbot-live-approve', { phone: c.phone, text: edit[c.phone] ?? d.text }, `a${c.phone}`).then(() => setEdit({ ...edit, [c.phone]: undefined }))} className="rounded-lg bg-[#0a84ff] px-4 py-1.5 text-sm font-bold text-white cursor-pointer disabled:opacity-40">{busy === `a${c.phone}` ? 'Sending…' : '✅ Send'}</button>
                  <input value={say[c.phone] || ''} onChange={(e) => setSay({ ...say, [c.phone]: e.target.value })} placeholder="or tell it what to change…" className="min-w-0 flex-1 rounded-lg border border-border-default bg-transparent px-2 text-sm text-primary" />
                  <button type="button" disabled={!!busy || !say[c.phone]} onClick={() => act('lightsbot-live-redo', { phone: c.phone, say: say[c.phone] }, `r${c.phone}`).then(() => { setSay({ ...say, [c.phone]: '' }); setEdit({ ...edit, [c.phone]: undefined }); })} className="rounded-lg border border-border-default px-3 py-1.5 text-sm text-primary cursor-pointer disabled:opacity-40">{busy === `r${c.phone}` ? 'Rewriting…' : 'Try again'}</button>
                </div>
              </div>
            )}
            {!c.paused && c.status !== 'skipped' && <button type="button" onClick={() => act('lightsbot-live-pause', { phone: c.phone, paused: true }, `p${c.phone}`)} className="text-xs text-muted underline cursor-pointer">Stop the bot for {name.split(' ')[0]}</button>}
          </div>
        );
      })}
    </div>
  );
}
