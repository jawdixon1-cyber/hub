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
                  {a.runnable && (
                    <button onClick={() => run(a)} disabled={!!busy} className="inline-flex items-center gap-1 rounded-lg bg-surface-alt px-3 py-1.5 text-xs font-bold text-primary cursor-pointer disabled:opacity-50">
                      <Play size={12} /> {busy === `run-${a.id}` ? 'Running…' : 'Run now'}
                    </button>
                  )}
                  <span className="text-xs text-muted">{last.length ? 'Last runs:' : 'Hasn’t run yet'}</span>
                </div>
                {a.id === 'speed' && data.speed && <SpeedReport r={data.speed} />}
                {a.id === 'bills' && data.bills?.items && Object.keys(data.bills.items).length > 0 && (() => {
                  const KIND = { trial_ending: ['Trial ending', 'text-red-400'], renewal_coming: ['Renews soon', 'text-amber-400'], new_subscription: ['New sign-up', 'text-amber-400'], price_change: ['Price change', 'text-amber-400'], charged: ['Charged', 'text-secondary'], canceled: ['Canceled', 'text-emerald-400'] };
                  const rows = Object.entries(data.bills.items).sort(([, x], [, y]) => (x.decision === 'keep') - (y.decision === 'keep') || String(y.date || '').localeCompare(String(x.date || '')));
                  const decide = async (k, decision) => { setBusy(`bill-${k}`); const d = await call({ bill: k, decision }); if (!d.error) setData(d); setBusy(''); };
                  return (
                    <div className="mt-3 divide-y divide-border-subtle rounded-xl border border-border-subtle">
                      {rows.map(([k, b]) => (
                        <div key={k} className={`flex flex-wrap items-center gap-2 px-3 py-2 ${b.decision === 'keep' ? 'opacity-60' : ''}`}>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-bold text-primary">{b.service} {b.amount && <span className="font-normal text-secondary">· {b.amount}</span>} <span className={`text-[11px] font-semibold ${(KIND[b.kind] || [])[1] || 'text-muted'}`}>{(KIND[b.kind] || [b.kind])[0]}{b.date ? ` · ${new Date(`${b.date}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : ''}</span></p>
                            <p className="text-xs text-muted">{b.note}{b.url && <> · <a href={b.url} target="_blank" rel="noreferrer" className="underline">email</a></>}</p>
                          </div>
                          {b.decision === 'keep' ? <button onClick={() => decide(k, '')} className="text-[11px] text-muted underline cursor-pointer">Keeping · undo</button>
                            : b.decision === 'cancel' ? (<><span className="text-[11px] font-bold text-red-400">To cancel</span><button onClick={() => decide(k, 'canceled')} className="rounded-md bg-emerald-500 px-2 py-1 text-[11px] font-bold text-white cursor-pointer">Done</button></>)
                              : b.decision === 'canceled' || b.kind === 'canceled' ? <span className="text-[11px] font-bold text-emerald-400">✓ Canceled</span>
                                : (<><button onClick={() => decide(k, 'keep')} disabled={!!busy} className="rounded-md bg-surface-alt px-2 py-1 text-[11px] font-bold text-primary cursor-pointer">Keep</button>
                                  <button onClick={() => decide(k, 'cancel')} disabled={!!busy} className="rounded-md bg-red-500/15 px-2 py-1 text-[11px] font-bold text-red-400 cursor-pointer">Cancel it</button></>)}
                        </div>
                      ))}
                    </div>
                  );
                })()}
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

// ⚡ Speed check result: biggest problems first, then the numbers.
function SpeedReport({ r }) {
  const [more, setMore] = useState(false);
  const s = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`);
  const dot = { bad: '🔴', warn: '🟡', ok: '🟢' };
  return (
    <div className="mt-3 rounded-xl border border-border-subtle p-3 text-sm">
      <p className="text-[11px] text-muted mb-2">Checked {new Date(r.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</p>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
        {[['Startup data', `${(r.totalKb / 1024).toFixed(1)} MB`], ['Phones load', s(r.real?.phone)], ['Computer load', s(r.real?.desk)], ['Site answers', s(r.site?.ms)]].map(([k, v]) => (
          <div key={k} className="rounded-lg bg-surface-alt px-2 py-1.5"><p className="text-[10px] text-muted">{k}</p><p className="font-black text-primary">{v}</p></div>
        ))}
      </div>
      <ul className="space-y-1.5">
        {r.findings.map((f, i) => (
          <li key={i} className="flex gap-2"><span>{dot[f.level]}</span><span><span className="text-primary">{f.text}</span>{f.fix && <span className="block text-xs text-muted">{f.fix}</span>}</span></li>
        ))}
      </ul>
      <button onClick={() => setMore((x) => !x)} className="mt-2 text-xs font-semibold text-sky-500 cursor-pointer">{more ? 'Hide details' : 'Details'}</button>
      {more && (
        <div className="mt-2 space-y-2 text-xs text-secondary">
          <p><b>Biggest startup data:</b> {r.sizes.map((x) => `${x.key} ${x.kb} KB`).join(' · ')}</p>
          {r.js && <p><b>App code:</b> {r.js.kb} KB in {s(r.js.ms)} · <b>database:</b> {s(r.dbMs)}</p>}
          <p><b>Server checks:</b> {r.api.map((x) => `${x.ok ? '✓' : '✗'} ${x.name} ${s(x.ms)}`).join(' · ')}</p>
          <p><b>Real opens (7 days):</b> {r.real?.count || 0}{r.real?.kb ? ` · ~${r.real.kb} KB downloaded each` : ''}</p>
          {r.errors?.length > 0 && <div><b>Errors:</b>{r.errors.map((e, i) => <p key={i} className="font-mono text-[11px] break-words">×{e.n} {e.msg} <span className="text-muted">({e.page} {e.where})</span></p>)}</div>}
        </div>
      )}
    </div>
  );
}
