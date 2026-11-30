import { lazy, Suspense, useState } from 'react';
import { Mail } from 'lucide-react';

// Work leads → Email: work Gmail and personal email in one box (same inbox as End of Day).
const EmailStep = lazy(() => import('./EmailStep'));
const read = () => { try { return localStorage.getItem('hub-inbox-tab') || 'work'; } catch { return 'work'; } };

export default function InboxBox() {
  const [tab, setTab] = useState(read);
  const pick = (t) => { setTab(t); try { localStorage.setItem('hub-inbox-tab', t); } catch { /* storage blocked */ } };
  return (
    <section className="rounded-2xl border border-border-subtle bg-card p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h2 className="text-xl font-black text-primary flex items-center gap-2"><Mail size={20} /> Email</h2>
        <div className="flex gap-1 bg-surface-alt rounded-lg p-1">
          {[['work', 'Work'], ['personal', 'Personal']].map(([k, l]) => (
            <button key={k} onClick={() => pick(k)} className={`px-3 py-1.5 rounded-md text-sm font-semibold cursor-pointer ${tab === k ? 'bg-card text-primary shadow-sm' : 'text-secondary hover:text-primary'}`}>{l}</button>
          ))}
        </div>
      </div>
      <Suspense fallback={<p className="text-sm text-muted">Loading email…</p>}>
        <EmailStep key={tab} scope={tab} />
      </Suspense>
    </section>
  );
}
