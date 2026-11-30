import { useEffect, useState } from 'react';
import { Bot, Play } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

// AI Agents: the Hub's automations. Switch each on/off, run the scheduled ones now, see what they did.
const when = (iso) => new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export default function AiAgents() {
  const { session } = useAuth();
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const call = (body) => fetch('/api/app-state?key=ai-agents-api', {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${session?.access_token || ''}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).then((r) => r.json());
  useEffect(() => {
    if (!session?.access_token) return;
    call().then((d) => (d.error ? setErr(d.error) : setData(d))).catch(() => setErr('Could not load'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.access_token]);

  const toggle = async (a) => { setBusy(a.id); const d = await call({ id: a.id, on: !a.on }); if (!d.error) setData(d); setBusy(''); };
  const run = async (a) => { setBusy(`run-${a.id}`); await call({ run: a.id }); const d = await call(); if (!d.error) setData(d); setBusy(''); };

  return (
    <div className="max-w-3xl mx-auto px-4 py-6">
      <h1 className="text-2xl font-black text-primary flex items-center gap-2"><Bot size={24} /> AI Agents</h1>
      <p className="text-sm text-tertiary mt-1">Automations that work for you in the background. Alerts go to your phone (turn on the 🔔 in the Hub app).</p>
      {err && <p className="mt-4 text-sm text-red-400">{err}</p>}
      {!data && !err && <p className="mt-6 text-sm text-muted">Loading…</p>}
      {data && (
        <div className="mt-5 space-y-3">
          {data.agents.map((a) => {
            const last = data.log.filter((x) => x.id === a.id).slice(0, 3);
            return (
              <section key={a.id} className={`rounded-2xl border p-4 ${a.on ? 'border-border-subtle bg-card' : 'border-border-subtle bg-card opacity-60'}`}>
                <div className="flex items-start gap-3">
                  <span className="text-2xl leading-none">{a.emoji}</span>
                  <div className="min-w-0 flex-1">
                    <p className="font-black text-primary">{a.name}</p>
                    <p className="text-sm text-secondary mt-0.5">{a.what}</p>
                    <p className="text-xs text-muted mt-1">⏱ {a.when}</p>
                  </div>
                  <button onClick={() => toggle(a)} disabled={busy === a.id} aria-label={a.on ? 'Turn off' : 'Turn on'}
                    className={`relative h-7 w-12 shrink-0 rounded-full transition-colors cursor-pointer ${a.on ? 'bg-emerald-500' : 'bg-surface-alt'}`}>
                    <span className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-all ${a.on ? 'left-6' : 'left-1'}`} />
                  </button>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {a.scheduled && (
                    <button onClick={() => run(a)} disabled={!!busy} className="inline-flex items-center gap-1 rounded-lg bg-surface-alt px-3 py-1.5 text-xs font-bold text-primary cursor-pointer disabled:opacity-50">
                      <Play size={12} /> {busy === `run-${a.id}` ? 'Running…' : 'Run now'}
                    </button>
                  )}
                  <span className="text-xs text-muted">{last.length ? 'Last runs:' : 'Hasn’t run yet'}</span>
                </div>
                {last.length > 0 && (
                  <div className="mt-1.5 space-y-1">
                    {last.map((x, i) => (
                      <p key={i} className={`text-xs ${x.ok ? 'text-secondary' : 'text-red-400'}`}><span className="text-muted">{when(x.at)} ·</span> {x.text}</p>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
          <p className="text-xs text-muted pt-2">Want another agent? Tell Claude what it should watch for and when to ping you.</p>
        </div>
      )}
    </div>
  );
}
