import { useEffect, useState } from 'react';

// Monthly overhead: what the business costs each month before crew wages & materials,
// and what that means per crew per day (the number to build into pricing).
// Average of the last 3 full months from QuickBooks. Loads only on /pnl.
const money = (n) => `$${Math.round(n || 0).toLocaleString()}`;
const read = (k, d) => { try { const v = Number(localStorage.getItem(k)); return v > 0 ? v : d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, String(v)); } catch { /* storage blocked */ } };
const readCache = () => { try { return JSON.parse(localStorage.getItem('overhead') || 'null'); } catch { return null; } };

export default function Overhead({ token }) {
  const [data, setData] = useState(readCache);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [math, setMath] = useState(null); // which line's math is showing
  const [crews, setCrews] = useState(() => read('overhead-crews', 2));
  const [days, setDays] = useState(() => read('overhead-days', 22));
  const [trucks, setTrucks] = useState(() => read('overhead-trucks', 2));
  const [truckPay, setTruckPay] = useState(() => read('overhead-truck-pay', 900));

  useEffect(() => {
    if (!token) return;
    fetch('/api/qb-data?action=overhead', { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((d) => {
        if (d.error) return setError(d.error);
        setData(d);
        try { localStorage.setItem('overhead', JSON.stringify(d)); } catch { /* storage blocked */ }
      })
      .catch(() => setError('Could not load overhead'));
  }, [token]);

  if (error && !data) return <p className="mt-4 text-sm text-red-400">Overhead: {error}</p>;
  if (!data) return <p className="mt-4 text-sm text-muted">Loading overhead…</p>;

  // Trucks: priced like a normal truck payment (what financed companies pay), whether or not you financed yours.
  const truckLine = { name: 'Truck payments (as if financed)', monthly: trucks * truckPay, how: `${trucks} trucks × ${money(truckPay)}/mo, a typical work-truck payment` };
  // Numbers you set yourself win over the QuickBooks average (e.g. insurance went up and QB hasn't caught up yet).
  // [name, $/mo, group]. "Custom software" = what runs the Hub.
  const SOFTWARE = [
    ['Claude', 107, 'Custom software (Hub)'], ['Supabase', 26.75, 'Custom software (Hub)'], ['Vercel', 21.4, 'Custom software (Hub)'],
    ['Jobber', 125.61, 'Regular apps'], ['ADP payroll', 68.56, 'Regular apps'], ['Quo', 53.57, 'Regular apps'], ['WordPress', 42.8, 'Regular apps'],
    ['QuickBooks', 42, 'Regular apps'], ['ChatGPT', 25, 'Regular apps'], ['Squarespace', 13, 'Regular apps'],
  ];
  const OVERRIDES = { Insurance: 1022, Software: SOFTWARE.reduce((t, [, v]) => t + v, 0) };
  const OVERRIDE_HOW = {
    Insurance: '2 trucks, trailer + general liability',
    Software: SOFTWARE.map(([n, v]) => `${n} ${money(v)}`).join(', '),
  };
  const allLines = [...data.lines.map((l) => (OVERRIDES[l.name] != null ? { ...l, qbMonthly: l.monthly, monthly: OVERRIDES[l.name], items: l.name === 'Software' ? SOFTWARE : null, how: `Your current monthly bills: ${OVERRIDE_HOW[l.name]}. QuickBooks 12-month average was ${money(l.monthly)}/mo`, total: null } : l)), truckLine];
  const total = allLines.reduce((t, l) => t + l.monthly, 0);
  // 3 simple buckets instead of a long list.
  const bucketOf = (n) => (/owner|loan/i.test(n) && !/truck/i.test(n) ? 'You & the loan' : /equipment fund|truck payments/i.test(n) ? 'Replacing equipment' : /vehicle|fuel|trailer|wash/i.test(n) ? 'Trucks & fuel' : 'Running the business');
  const groups = ['You & the loan', 'Trucks & fuel', 'Running the business', 'Replacing equipment'].map((name) => {
    const lines = allLines.filter((l) => bucketOf(l.name) === name && Math.round(l.monthly) >= 1);
    return { name, lines, total: lines.reduce((t, l) => t + l.monthly, 0) };
  }).filter((g) => g.lines.length);
  const perCrewDay = crews > 0 && days > 0 ? total / (crews * days) : 0;
  const mon = (d) => new Date(`${d}T12:00:00`).toLocaleString('en-US', { month: 'short' });
  const num = (v, set, key) => (
    <input
      type="number" min="1" value={v}
      onChange={(e) => { const n = Math.max(1, Number(e.target.value) || 1); set(n); save(key, n); }}
      className="w-12 rounded-md border border-border-subtle bg-card px-1.5 py-0.5 text-center text-primary"
    />
  );

  return (
    <>
    <section className="rounded-2xl border border-border-subtle bg-card p-4 sm:p-5 mt-5">
      <h2 className="text-2xl font-black text-primary">Overhead</h2>
      <p className="text-sm text-tertiary">What you start each month at, before crew wages &amp; materials · avg of last {data.months || 3} months ({mon(data.start)} {data.start.slice(0, 4)}–{mon(data.end)} {data.end.slice(0, 4)})</p>

      <div className="grid gap-3 mt-4 grid-cols-2">
        <div className="rounded-xl bg-surface-alt/40 p-3 sm:p-4">
          <p className="text-xs text-tertiary">Every month</p>
          <p className="text-2xl font-black text-primary mt-1 tabular-nums">{money(total)}</p>
          <p className="text-xs text-muted mt-0.5">Bills, fuel, loan, your pay, equipment fund</p>
        </div>
        <div className="rounded-xl bg-surface-alt/40 p-3 sm:p-4">
          <p className="text-xs text-tertiary">Per crew per day</p>
          <p className="text-2xl font-black text-emerald-500 mt-1 tabular-nums">{money(perCrewDay)}</p>
          <p className="text-xs text-muted mt-0.5 flex flex-wrap items-center gap-1">{num(crews, setCrews, 'overhead-crews')} crews × {num(days, setDays, 'overhead-days')} days</p>
        </div>
      </div>
      <p className="text-xs text-secondary mt-2">Add {money(perCrewDay)} per crew per day into pricing, on top of labor and materials.</p>
      <p className="text-xs text-muted mt-1 flex flex-wrap items-center gap-1">Trucks: {num(trucks, setTrucks, 'overhead-trucks')} × $<input type="number" min="1" value={truckPay} onChange={(e) => { const n = Math.max(1, Number(e.target.value) || 1); setTruckPay(n); save('overhead-truck-pay', n); }} className="w-16 rounded-md border border-border-subtle bg-card px-1.5 py-0.5 text-center text-primary" />/mo (a normal truck payment)</p>

      <button type="button" onClick={() => setOpen((o) => !o)} className="mt-3 text-sm font-semibold text-emerald-500 hover:underline">
        {open ? 'Hide breakdown' : 'Show breakdown'}
      </button>
      {open && (
        <div className="mt-3 space-y-3">
          {groups.map((g) => (
            <div key={g.name} className="rounded-xl bg-surface-alt/40 p-3">
              <p className="flex justify-between text-sm font-black text-primary">
                <span>{g.name}</span>
                <span className="tabular-nums">{money(g.total)}/mo</span>
              </p>
              {g.lines.map((l) => (
                <button key={l.name} type="button" onClick={() => setMath((m) => (m === l.name ? null : l.name))} className="w-full text-left mt-1.5">
                  <span className="flex justify-between text-sm">
                    <span className="text-secondary">{l.name}</span>
                    <span className="text-secondary tabular-nums">{money(l.monthly)}</span>
                  </span>
                  {math === l.name && l.items && (
                    <span className="block mt-1.5 ml-3 max-w-xs">
                      {[...new Set(l.items.map((x) => x[2]))].map((grp) => {
                        const its = l.items.filter((x) => x[2] === grp);
                        return (
                          <span key={grp} className="block mb-2">
                            <span className="flex justify-between text-xs font-bold text-primary border-b border-border-subtle pb-0.5">
                              <span>{grp}</span><span className="tabular-nums">{money(its.reduce((t, x) => t + x[1], 0))}</span>
                            </span>
                            {its.map(([n, v]) => (
                              <span key={n} className="flex justify-between text-xs text-secondary py-0.5 odd:bg-surface-alt/40 px-1 rounded">
                                <span>{n}</span><span className="tabular-nums">${v.toFixed(2)}</span>
                              </span>
                            ))}
                          </span>
                        );
                      })}
                      <span className="block text-[11px] text-muted mt-1">QuickBooks 12-month average was {money(l.qbMonthly)}/mo</span>
                    </span>
                  )}
                  {math === l.name && !l.items && (l.total != null || l.how) && (
                    <span className="block text-[11px] text-muted mt-0.5">
                      {l.total == null ? '' : l.months === 1 ? `${money(l.total)} paid last month` : l.months === 60 ? `${money(l.total)} of equipment ÷ 60 months (5 years)` : `${money(l.total)} over the last ${l.months} months ÷ ${l.months}`}{l.how ? ` · ${l.how}` : ''}
                    </span>
                  )}
                </button>
              ))}
            </div>
          ))}
          <p className="text-[11px] text-muted">Tap a line to see the math. Bills are averaged over the last 12 months so one-time costs (registration, tires) get spread out.</p>
        </div>
      )}
    </section>
    <QuoteBuilder perTruckDay={trucks > 0 && days > 0 ? total / (trucks * days) : 0} />
    </>
  );
}

function Field({ q, set, k, label, step = 1, prefix = '', suffix = '' }) {
  return (
    <label className="flex items-center justify-between gap-3 py-1.5 text-sm">
      <span className="text-secondary">{label}</span>
      <span className="flex items-center gap-1 text-muted">
        <span className="w-3 text-right">{prefix}</span>
        <input type="number" min="0" step={step} value={q[k]} onChange={set(k)} className="w-20 rounded-md border border-border-subtle bg-card px-2 py-1 text-right text-primary tabular-nums" />
        <span className="w-8">{suffix}</span>
      </span>
    </label>
  );
}

// Quote builder: man-hours × your rate (labor + profit) + truck days × overhead per truck per day (from the box above)
// + materials with markup + dump fees/other. Same method as the course's Quote Calculator sheet.
function QuoteBuilder({ perTruckDay }) {
  const init = () => { try { return JSON.parse(localStorage.getItem('quote-builder') || 'null'); } catch { return null; } };
  const [q, setQ] = useState(() => ({ crew: 2, hours: 8, days: 1, drive: 1, trucks: 1, rate: 85, wage: 25, materials: 0, markup: 25, dump: 0, other: 0, ...(init() || {}) }));
  const set = (k) => (e) => {
    const v = Math.max(0, Number(e.target.value) || 0);
    setQ((o) => { const n = { ...o, [k]: v }; try { localStorage.setItem('quote-builder', JSON.stringify(n)); } catch { /* storage blocked */ } return n; });
  };
  const manHours = q.crew * q.hours * q.days;
  const driveHours = q.crew * q.drive * q.days;
  const labor = manHours * q.rate;
  const driving = driveHours * q.rate;
  const overhead = q.trucks * q.days * perTruckDay;
  const materials = q.materials * (1 + q.markup / 100);
  const total = labor + driving + overhead + materials + q.dump + q.other;
  const m = (n) => `$${Math.round(n).toLocaleString()}`;
  // What you'll likely keep: price minus what the job actually costs you.
  const crewCost = (manHours + driveHours) * q.wage;
  const keepRows = [
    [`Crew pay: ${manHours + driveHours} hrs × ${m(q.wage)}`, crewCost],
    ['Overhead (bills this job covers)', overhead],
    ['Materials at your cost', q.materials],
    ['Dump fees + other', q.dump + q.other],
  ].filter(([, v]) => Math.round(v) !== 0);
  const profit = total - keepRows.reduce((t, [, v]) => t + v, 0);
  const rows = [
    [`Labor: ${manHours} man-hours × ${m(q.rate)}`, labor],
    [`Drive: ${driveHours} man-hours × ${m(q.rate)}`, driving],
    [`Overhead: ${q.trucks * q.days} truck-day${q.trucks * q.days === 1 ? '' : 's'} × ${m(perTruckDay)}`, overhead],
    [`Materials: ${m(q.materials)} + ${q.markup}% markup`, materials],
    ['Dump fees + other', q.dump + q.other],
  ].filter(([, v]) => Math.round(v) !== 0);
  return (
    <section className="rounded-2xl border border-border-subtle bg-card p-4 sm:p-5 mt-5">
      <h2 className="text-2xl font-black text-primary">Quote builder</h2>
      <p className="text-sm text-tertiary">Type the job in. Overhead per truck-day comes from the Overhead box above ({m(perTruckDay)}).</p>
      <div className="grid gap-5 mt-4 md:grid-cols-2">
        <div className="space-y-3">
          {[
            ['The crew', [['crew', 'Crew members'], ['hours', 'Hours per day (each)', 0.5, '', 'hrs'], ['days', 'Days on site', 0.5, '', 'days'], ['drive', 'Round-trip drive per day', 0.25, '', 'hrs']]],
            ['Trucks & rate', [['trucks', 'Trucks on this job'], ['rate', 'Your man-hour rate', 1, '$'], ['wage', 'Crew cost per hour (pay + taxes + bonus)', 0.5, '$']]],
            ['Materials & other', [['materials', 'Materials (your cost)', 1, '$'], ['markup', 'Materials markup', 1, '', '%'], ['dump', 'Dump fees', 1, '$'], ['other', 'Other (permits, rentals)', 1, '$']]],
          ].map(([title, fields]) => (
            <div key={title} className="rounded-xl bg-surface-alt/40 px-3 py-2">
              <p className="text-[11px] font-black uppercase tracking-[0.12em] text-tertiary pt-1 pb-1">{title}</p>
              <div className="divide-y divide-border-subtle">
                {fields.map(([k, label, step, prefix, suffix]) => <Field key={k} q={q} set={set} k={k} label={label} step={step || 1} prefix={prefix || ''} suffix={suffix || ''} />)}
              </div>
            </div>
          ))}
        </div>
        <div>
          <div className="rounded-xl bg-emerald-500/10 p-4 text-center">
            <p className="text-xs font-bold uppercase tracking-wide text-emerald-400">Quote price</p>
            <p className="text-4xl font-black text-emerald-400 tabular-nums mt-1">{m(total)}</p>
            <p className="text-xs text-muted mt-1">50% deposit: {m(total / 2)}</p>
          </div>
          <div className="mt-3">
            {rows.map(([l, v]) => (
              <p key={l} className="flex justify-between gap-3 text-sm py-1.5 border-b border-border-subtle last:border-0">
                <span className="text-secondary">{l}</span>
                <b className="text-primary tabular-nums">{m(v)}</b>
              </p>
            ))}
          </div>
          {manHours > 0 && <p className="text-xs text-muted mt-2">Works out to {m(total / manHours)} per man-hour on site.</p>}
          <div className={`rounded-xl mt-4 p-3 ${profit >= 0 ? 'bg-surface-alt/40' : 'bg-red-500/10'}`}>
            <p className="text-[11px] font-black uppercase tracking-[0.12em] text-tertiary">What you'll likely keep</p>
            <p className="flex justify-between text-sm py-1"><span className="text-secondary">Quote price</span><b className="text-primary tabular-nums">{m(total)}</b></p>
            {keepRows.map(([l, v]) => (
              <p key={l} className="flex justify-between text-sm py-1"><span className="text-secondary">− {l}</span><span className="text-secondary tabular-nums">{m(v)}</span></p>
            ))}
            <p className={`flex justify-between text-base font-black pt-2 mt-1 border-t border-border-subtle ${profit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
              <span>Profit</span><span className="tabular-nums">{m(profit)}{total > 0 ? ` · ${Math.round((profit / total) * 100)}%` : ''}</span>
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
