import { useEffect, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';

// Lights → Money: every lights job this season, its install, and whether we've been paid.
// Jobber only flags a job when ALL visits are done (takedown is in January), so this checks the install visit.
const money = (n) => `$${Math.round(Number(n) || 0).toLocaleString()}`;
const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }) : '—');
const GROUPS = [
  ['not-invoiced', '🔴 Installed, not invoiced', 'Send the final invoice in Jobber.', 'border-red-500/40 bg-red-500/5'],
  ['owed', '🟠 Invoiced, still owes', 'Follow up for payment.', 'border-amber-500/40 bg-amber-500/5'],
  ['upcoming', '🗓️ Upcoming installs', 'Deposit should be in before install.', 'border-border-subtle bg-card'],
  ['paid', '✅ Paid in full', '', 'border-border-subtle bg-card'],
];

export default function LightsMoney() {
  const [jobs, setJobs] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const get = (fresh) => fetch(`/api/jobber-data?action=lights-money${fresh ? '&fresh=1' : ''}`).then((r) => r.json())
    .then((d) => { if (d.error && !d.jobs) setErr(d.error); else { setJobs(d.jobs || []); setErr(''); } })
    .catch(() => setErr('Could not reach Jobber'));
  const load = (fresh) => { setBusy(true); get(fresh).finally(() => setBusy(false)); };
  useEffect(() => { get(false); }, []);

  if (err) return <p className="mt-4 text-sm text-red-400">{err}</p>;
  if (!jobs) return <p className="mt-4 text-sm text-muted">Loading lights jobs from Jobber…</p>;

  const sum = (st, f) => jobs.filter((j) => j.status === st).reduce((t, j) => t + f(j), 0);
  const tiles = [
    ['To invoice', sum('not-invoiced', (j) => j.total), 'text-red-500'],
    ['Owed on invoices', sum('owed', (j) => j.balance), 'text-amber-500'],
    ['Upcoming installs', sum('upcoming', (j) => j.total), 'text-primary'],
    ['Collected', jobs.reduce((t, j) => t + j.paid, 0), 'text-emerald-500'],
  ];

  return (
    <div className="mt-4 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-tertiary">Every lights job this season. Checks the install visit, not the January takedown.</p>
        <button onClick={() => load(true)} disabled={busy} className="inline-flex items-center gap-1 rounded-lg border border-border-subtle px-2.5 py-1.5 text-xs font-bold text-secondary cursor-pointer disabled:opacity-50"><RefreshCw size={12} className={busy ? 'animate-spin' : ''} /> Refresh</button>
      </div>
      <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
        {tiles.map(([label, v, color]) => (
          <div key={label} className="rounded-xl border border-border-subtle bg-card p-3">
            <p className="text-xs text-tertiary">{label}</p>
            <p className={`text-2xl font-black tabular-nums ${color}`}>{money(v)}</p>
          </div>
        ))}
      </div>
      {GROUPS.map(([st, title, hint, cls]) => {
        const list = jobs.filter((j) => j.status === st);
        if (!list.length) return null;
        return (
          <section key={st} className={`rounded-xl border p-3 ${cls}`}>
            <p className="font-black text-primary">{title} <span className="text-sm font-semibold text-muted">· {list.length}</span></p>
            {hint && <p className="text-xs text-muted">{hint}</p>}
            <div className="mt-2 divide-y divide-border-subtle">
              {list.map((j) => (
                <div key={j.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 py-2 text-sm">
                  <span className="w-28 shrink-0 text-xs text-muted">{day(j.installAt)}</span>
                  <span className="min-w-0 flex-1 font-semibold text-primary truncate">{j.client}</span>
                  <span className="text-xs text-muted">
                    {st === 'owed' ? `owes ${money(j.balance)} of ${money(j.total)}` : st === 'paid' ? `${money(j.paid)} paid` : st === 'upcoming' ? `${money(j.total)}${j.deposit ? ` · deposit ${money(j.deposit)}` : ''}` : `${money(j.total)} to invoice`}
                  </span>
                  <a href={(st === 'owed' && j.invoices[0]?.url) || j.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-bold text-sky-500 hover:underline">Jobber #{j.number} <ExternalLink size={11} /></a>
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
