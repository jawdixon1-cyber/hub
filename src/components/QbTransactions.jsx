import { useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';

// Every transaction from QuickBooks, grouped by the category (account) it's booked to —
// the same sort as QuickBooks → Reports → Profit and Loss Detail.
const money = (n) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Walk the report tree: sections (Income / Cost of Goods Sold / Expenses) → accounts → transaction rows.
function parse(report) {
  const cols = (report?.Columns?.Column || []).map((c) => c.MetaData?.find((m) => m.Name === 'ColKey')?.Value || c.ColTitle);
  const at = (cd, key) => cd?.[cols.indexOf(key)]?.value ?? '';
  const groups = [];
  const walk = (rows, path) => {
    for (const r of rows || []) {
      const title = r.Header?.ColData?.[0]?.value;
      if (r.Rows?.Row) {
        const p = title ? [...path, title] : path;
        const tx = r.Rows.Row.filter((x) => x.type === 'Data' && x.ColData).map((x) => ({
          id: x.ColData[cols.indexOf('txn_type')]?.id || '', date: at(x.ColData, 'tx_date'), type: at(x.ColData, 'txn_type'), num: at(x.ColData, 'doc_num'), name: at(x.ColData, 'name'),
          memo: at(x.ColData, 'memo'), split: at(x.ColData, 'split_acc'), amount: Number(at(x.ColData, 'subt_nat_amount')) || 0,
        })).filter((x) => x.date && x.date !== 'Beginning Balance');
        // Section = Income / Cost of Goods Sold / Expenses / Other… (skip the 'Ordinary Income/Expenses' wrapper).
        const sec = [...path].reverse().find((x) => /^(income|cost of goods sold|expenses|other income|other expenses?)$/i.test(x)) || path[1] || path[0] || title;
        // QuickBooks' own group = the account right under the section (e.g. Labor for Labor:Labor Taxes).
        const full = title ? [...path, title] : path;
        const si = full.findIndex((x) => x === sec);
        const top = full[si + 1] || title;
        if (tx.length) groups.push({ section: sec, top, account: title || path[path.length - 1], tx, total: tx.reduce((t, x) => t + x.amount, 0) });
        walk(r.Rows.Row, p);
      }
    }
  };
  walk(report?.Rows?.Row, []);
  return groups;
}

// Transactions sitting in a junk / duplicate / deleted category → where they should go.
const FIXES = [
  [(g) => /uncategorized/i.test(g.account), (x) => (/adp/i.test(`${x.name} ${x.memo}`) ? 'ADP Payroll Fee' : 'Pick a category'), 'Uncategorized'],
  [(g) => /^general$/i.test(g.account), (x) => (/wreath|light|christmas/i.test(x.memo) ? 'Christmas Light Supplies' : 'Pick a category'), '"General" isn’t a real category'],
  [(g) => /\(deleted\)/i.test(g.account), (x) => (/truck|clean|wash/i.test(x.memo) ? 'Vehicle Repairs/Maintenance' : 'Small tools and equipment'), 'Category was deleted'],
  [(g) => /^accounting fees$/i.test(g.account), () => 'Legal & accounting services', 'Duplicate of Legal & accounting services'],
  // Christmas lights bought from Lights At Wholesale but filed as lawn materials.
  [(g, x) => /^materials$/i.test(g.account) && /lightsatwholesale|lights at wholesale/i.test(`${x.name} ${x.memo}`), () => 'Christmas Light Materials', 'Christmas lights filed as lawn materials'],
  // Tools you keep (ladders, blowers…) filed as supplies that get used up.
  [(g, x) => /suppl/i.test(g.account) && /ladder|blower|chainsaw|trimmer|mower|edger|hedger|drill/i.test(x.memo) && !/string|line|head|oil|blade|chain\b|spool|bag/i.test(x.memo) && Math.abs(x.amount) >= 100, (x) => (/flap|part|repair|for (the |my )?mower/i.test(x.memo) ? 'Equipment Repairs/Maintenance' : 'Small tools and equipment'), 'A tool or equipment part you keep, not a supply'],
];
const fixOf = (g, x) => { const f = FIXES.find(([t]) => t(g, x)); return f ? { to: f[1](x), why: f[2] } : null; };

// Typical small-landscaping ranges, keyed by QuickBooks group name (gut-check only).
const BENCH = {
  Labor: [30, 40], Materials: [10, 20], Fuel: [3, 6], Insurance: [2, 4], 'Vehicles & Trailers': [4, 8], Tools: [3, 6],
  Software: [1, 2], Marketing: [3, 6], Office: [2, 5], 'Travel & Meals': [0, 1],
  'Christmas Lights': 'typical 20–30% of lights sales (not total revenue)',
};

export default function QbTransactions({ token }) {
  const now = new Date();
  const ranges = useMemo(() => {
    const out = [{ label: 'Last 30 days', start: ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30)), end: ymd(now) }];
    for (let i = 0; i < 12; i += 1) {
      const s = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const e = new Date(now.getFullYear(), now.getMonth() - i + 1, 0);
      out.push({ label: s.toLocaleString('en-US', { month: 'long', year: 'numeric' }), start: ymd(s), end: ymd(i === 0 ? now : e) });
    }
    out.push({ label: `This year (${now.getFullYear()})`, start: `${now.getFullYear()}-01-01`, end: ymd(now) });
    out.push({ label: `Last year (${now.getFullYear() - 1})`, start: `${now.getFullYear() - 1}-01-01`, end: `${now.getFullYear() - 1}-12-31` });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [range, setRange] = useState(1); // 0 = Last 30 days, 1 = this month (the default), -1 = custom
  const [custom, setCustom] = useState({ start: ymd(new Date(now.getFullYear(), now.getMonth(), 1)), end: ymd(now) });
  const [raw, setRaw] = useState(null);
  const [bump, setBump] = useState(0);
  const [fixing, setFixing] = useState({});
  const [fixMsg, setFixMsg] = useState('');
  const [receipts, setReceipts] = useState({});
  // "Fix in QuickBooks": moves the transaction in QuickBooks itself, then reloads so the Hub shows the same thing.
  const fixInQb = async (list) => {
    setFixMsg('');
    let ok = 0; const errs = [];
    for (const x of list) {
      setFixing((f) => ({ ...f, [txKey(x)]: true }));
      try {
        const r = await fetch('/api/qb-data?action=recategorize', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ type: x.type, id: x.id, from: x.from, to: x.fix.to }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
        ok += 1;
      } catch (e) { errs.push(`${x.name || x.memo || x.date} ${money(x.amount)}: ${e.message}`); }
    }
    setFixing({});
    setFixMsg(`${ok ? `Fixed ${ok} in QuickBooks ✓` : ''}${errs.length ? ` · Couldn't fix ${errs.length}: ${errs.join(' | ')}` : ''}`);
    setBump((b) => b + 1);
  };
  const { orgId } = useAuth();
  // Hub-only re-filing (QuickBooks untouched): app_state pnl-refile = { "<type>:<id>": "Category name" }.
  const [refile, setRefile] = useState({});
  useEffect(() => { supabase.from('app_state').select('value').eq('key', 'pnl-refile').maybeSingle().then(({ data: r }) => setRefile(r?.value || {})); }, []);
  const saveRefile = async (next) => {
    setRefile(next);
    await supabase.from('app_state').upsert({ key: 'pnl-refile', value: next, ...(orgId ? { org_id: orgId } : {}) }, { onConflict: 'key' });
  };
  const txKey = (x) => (x.id ? `${x.type}:${x.id}` : `${x.date}|${x.amount}|${x.name}|${x.memo}`);
  const data = useMemo(() => {
    if (!raw) return null;
    const out = raw.map((g) => ({ ...g, tx: [] }));
    const find = (name) => out.find((g) => g.account.toLowerCase() === name.toLowerCase());
    for (const g of raw) for (const x of g.tx) {
      const to = null; void refile; // Hub-only re-filing removed 11-29 so the Hub always matches QuickBooks exactly
      if (to && to !== g.account) {
        let tg = find(to);
        if (!tg) { tg = { section: g.section, top: g.top, account: to, tx: [], total: 0 }; out.push(tg); }
        tg.tx.push({ ...x, refiledFrom: g.account });
      } else out.find((o) => o.account === g.account && o.section === g.section).tx.push(x);
    }
    return out.map((g) => ({ ...g, total: g.tx.reduce((t, x) => t + x.amount, 0) })).filter((g) => g.tx.length);
  }, [raw, refile]);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [base, setBase] = useState(null);
  const [open, setOpen] = useState({});

  useEffect(() => {
    if (!token) return;
    const r = range === -1 ? custom : ranges[range];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(r.end || '') || r.start > r.end) return;
    setRaw(null); setErr('');
    fetch(`/api/qb-data?action=pnl-detail&startDate=${r.start}&endDate=${r.end}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((x) => x.json()).then((d) => (d.error ? setErr(d.error) : setRaw(parse(d)))).catch(() => setErr('Could not reach QuickBooks'));
    // "What's unusual" baseline: the 6 months right before this range.
    const s0 = new Date(`${r.start}T12:00:00`);
    const bEnd = new Date(s0); bEnd.setDate(bEnd.getDate() - 1);
    const bStart = new Date(s0); bStart.setDate(bStart.getDate() - 182);
    setBase(null);
    fetch(`/api/qb-data?action=pnl-detail&startDate=${ymd(bStart)}&endDate=${ymd(bEnd)}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((x) => x.json()).then((d) => { if (!d.error) setBase({ groups: parse(d), days: 182, rangeDays: Math.round((new Date(`${r.end}T12:00:00`) - s0) / 864e5) + 1 }); }).catch(() => {});
  }, [token, range, ranges, bump, custom]);

  // Receipt check: look up each suggested fix's email receipt (same amount, ±4 days) so you can confirm before fixing.
  const fixList = (data || []).flatMap((g) => g.tx.map((x) => ({ ...x, from: g.account, fix: fixOf(g, x) }))).filter((x) => x.fix);
  const fixKeys = fixList.map((x) => txKey(x)).join(',');
  useEffect(() => {
    if (!token || !fixList.length) return;
    const todo = fixList.filter((x) => !(txKey(x) in receipts));
    if (!todo.length) return;
    fetch('/api/gmail?action=receipt-check', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ items: todo.map((x) => ({ key: txKey(x), date: x.date, amount: x.amount })) }) })
      .then((r) => r.json()).then((d) => d.results && setReceipts((m) => ({ ...m, ...d.results }))).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, fixKeys]);
  const needle = q.trim().toLowerCase();
  const shown = (data || []).map((g) => ({ ...g, tx: needle ? g.tx.filter((x) => `${x.name} ${x.memo} ${x.type} ${x.num} ${x.amount}`.toLowerCase().includes(needle)) : g.tx }))
    .filter((g) => g.tx.length);

  return (
    <section className="rounded-2xl border border-border-subtle bg-card p-4 sm:p-5 mt-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-2xl font-black text-primary">P&amp;L</h2>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search vendor, memo, amount" className="rounded-lg border border-border-subtle bg-card pl-8 pr-3 py-1.5 text-sm text-primary w-56" />
          </div>
          <select value={range} onChange={(e) => setRange(Number(e.target.value))} className="rounded-lg border border-border-subtle bg-card px-3 py-1.5 text-sm text-primary">
            {ranges.map((r, i) => <option key={r.label} value={i}>{r.label}</option>)}
            <option value={-1}>Custom dates…</option>
          </select>
          {range === -1 && (
            <span className="flex items-center gap-1.5 text-sm text-secondary">
              <input type="date" value={custom.start} max={custom.end} onChange={(e) => setCustom((c) => ({ ...c, start: e.target.value }))} className="rounded-lg border border-border-subtle bg-card px-2 py-1.5 text-sm text-primary" />
              to
              <input type="date" value={custom.end} min={custom.start} onChange={(e) => setCustom((c) => ({ ...c, end: e.target.value }))} className="rounded-lg border border-border-subtle bg-card px-2 py-1.5 text-sm text-primary" />
            </span>
          )}
        </div>
      </div>
      <p className="text-xs text-muted mt-1">Exactly what QuickBooks shows, same groups and totals. Green = in the typical range for a small landscaping company, red = above it, amber = below.</p>
      {err && <p className="mt-3 rounded-lg bg-red-500/10 text-red-400 px-3 py-2 text-sm">{err}</p>}
      {!err && !data && <p className="mt-3 text-sm text-muted">Loading transactions…</p>}
      {data && !shown.length && <p className="mt-3 text-sm text-muted">No transactions{needle ? ' match that search' : ''}.</p>}
      {data && base && (() => {
        // Compare each account to its usual pace (last 6 months, scaled to this range's length).
        const sum = (gs) => { const m = {}; for (const g of gs) { const k = `${g.section}|${g.account}`; m[k] = { section: g.section, account: g.account, total: (m[k]?.total || 0) + g.tx.reduce((t, x) => t + x.amount, 0), tx: [...(m[k]?.tx || []), ...g.tx] }; } return m; };
        const now = sum(data); const was = sum(base.groups); const k = base.rangeDays / base.days;
        const notes = [];
        for (const [key, a] of Object.entries(now)) {
          const usual = (was[key]?.total || 0) * k;
          const isIncome = /income/i.test(a.section) && !/expense/i.test(a.section);
          const diff = a.total - usual;
          if (isIncome) { if (Math.abs(diff) >= 1500 && usual > 0) notes.push({ bad: diff < 0, size: Math.abs(diff), text: `${a.account} ${diff < 0 ? 'down' : 'up'} ${money(Math.abs(diff))} vs usual (${money(a.total)} vs ~${money(usual)})` }); continue; }
          if (diff >= 300 && a.total >= 1.5 * usual) {
            const big = [...a.tx].sort((x, y) => y.amount - x.amount)[0];
            notes.push({ bad: true, size: diff, text: `${a.account}: ${money(a.total)} vs usual ~${money(usual)}${big && big.amount >= 200 ? ` · biggest: ${big.name || big.memo || 'charge'} ${money(big.amount)} (${big.date})` : ''}` });
          } else if (usual >= 500 && a.total <= 0.4 * usual) notes.push({ bad: false, size: usual - a.total, text: `${a.account}: only ${money(a.total)} vs usual ~${money(usual)}${a.total === 0 ? ' — missing a bill?' : ''}` });
        }
        notes.sort((x, y) => y.size - x.size);
        return (
          <div className="mt-4 rounded-xl border border-border-subtle bg-card p-4">
            <p className="text-sm font-black text-primary">🔎 What's unusual here</p>
            <p className="text-xs text-muted mb-2">Compared to your usual pace over the 6 months before these dates.</p>
            {notes.length ? notes.slice(0, 8).map((x, i) => <p key={i} className={`text-sm ${x.bad ? 'text-red-400' : 'text-emerald-400'}`}>{x.bad ? '⚠️' : '✅'} {x.text}</p>)
              : <p className="text-sm text-muted">Nothing out of the ordinary.</p>}
          </div>
        );
      })()}
      {(() => {
        const fixes = (data || []).flatMap((g) => g.tx.map((x) => ({ ...x, from: g.account, fix: fixOf(g, x) }))).filter((x) => x.fix);
        if (!fixes.length) return null;
        return (
          <div className="mt-4 rounded-xl border-2 border-amber-400/60 bg-amber-400/10 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-black text-amber-300">⚠ Fix these · {fixes.length} in the wrong category</p>

            </div>
            <p className="text-xs text-muted mb-2">"Fix in QuickBooks" moves it in QuickBooks for real (profit doesn't change), then this page reloads to match. Every fix is logged.</p>
            {fixes.some((x) => x.fix.to !== 'Pick a category' && x.id) && <button disabled={Object.keys(fixing).length > 0} onClick={() => fixInQb(fixes.filter((x) => x.fix.to !== 'Pick a category' && x.id))} className="mb-2 rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-black text-black cursor-pointer hover:brightness-110 disabled:opacity-50">Fix all in QuickBooks</button>}
            {fixMsg && <p className="mb-2 text-xs font-bold text-primary">{fixMsg}</p>}
            <div className="divide-y divide-amber-400/20">
              {fixes.map((x, i) => (
                <div key={i} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <span className="text-xs text-muted w-20">{x.date}</span>
                  <span className="font-bold text-primary">{x.name || '—'}</span>
                  <span className="text-xs text-secondary truncate max-w-xs">{x.memo}</span>
                  <span className="ml-auto font-bold text-primary tabular-nums">{money(x.amount)}</span>
                  {x.fix.to !== 'Pick a category' && x.id && <button disabled={!!fixing[txKey(x)]} onClick={() => fixInQb([x])} className="rounded-md border border-amber-400/60 px-2 py-0.5 text-xs font-bold text-amber-300 cursor-pointer hover:bg-amber-400/20 disabled:opacity-50">{fixing[txKey(x)] ? 'Fixing…' : 'Fix in QuickBooks'}</button>}

                  {(() => { const rc = receipts[txKey(x)]; if (!rc) return <span className="basis-full text-[11px] text-muted">📧 checking email for the receipt…</span>; if (!rc.found) return <span className="basis-full text-[11px] text-muted">📧 No receipt found in email for this amount</span>; return <a href={rc.url} target="_blank" rel="noopener noreferrer" className="basis-full text-[11px] text-sky-300 hover:underline">📧 Receipt ({rc.from}, {rc.date}){rc.items?.length ? `: ${rc.items.join(' · ')}` : `: ${rc.subject}`}</a>; })()}
                  <span className="basis-full text-xs"><span className="text-red-400 line-through">{x.from}</span> → <span className="font-bold text-emerald-400">{x.fix.to}</span> <span className="text-muted">· {x.fix.why}</span></span>
                </div>
              ))}
            </div>
          </div>
        );
      })()}
      {(() => {
        const SEC = ['Income', 'Cost of Goods Sold', 'Expenses', 'Other Income', 'Other Expenses', 'Other Expense'];
        const secOf = (g) => SEC.find((x) => x.toLowerCase() === String(g.section).toLowerCase()) || g.section;
        const income = shown.filter((g) => secOf(g) === 'Income').reduce((t, g) => t + g.total, 0);
        const tops = (sec) => [...new Set(shown.filter((g) => secOf(g) === sec).map((g) => g.top))].sort((x, y) => x.localeCompare(y)); // same A→Z order as QuickBooks
        const card = (bn) => {
          const gs = shown.filter((g) => g.top === bn).sort((a, b) => (b.account === bn) - (a.account === bn) || a.account.localeCompare(b.account));
          const tot = gs.reduce((t, g) => t + g.total, 0);
          const bench = BENCH[bn];
          const p = income > 0 && !/income/i.test(secOf(gs[0] || {})) ? (tot / income) * 100 : null;
          const tone = !Array.isArray(bench) || p == null ? 'text-muted' : p > bench[1] ? 'text-red-400' : p < bench[0] ? 'text-amber-400' : 'text-emerald-400';
          const bk = `b/${bn}`;
          return (
            <div key={bn} className="border-b border-border-subtle last:border-0">
              <button onClick={() => setOpen((o) => ({ ...o, [bk]: !o[bk] }))} className="w-full flex items-center gap-3 px-2 py-2.5 text-left hover:bg-surface-alt rounded-lg cursor-pointer">
                {open[bk] || needle ? <ChevronDown size={16} className="text-muted" /> : <ChevronRight size={16} className="text-muted" />}
                <span className="flex-1 text-sm font-bold text-primary">{bn}</span>
                {p != null && <span className={`text-xs font-bold ${typeof bench === 'string' ? 'text-muted' : tone}`}>{typeof bench === 'string' ? bench : `${p.toFixed(1)}% of revenue${bench ? ` · typical ${bench[0]}–${bench[1]}%` : ''}`}</span>}
                <span className="w-28 text-right text-sm font-black text-primary tabular-nums">{money(tot)}</span>
              </button>
              {(open[bk] || needle) && (
                <div className="divide-y divide-border-subtle border-t border-border-subtle">
                  {gs.map((g, gi) => {
                    const sub = ''; const newSub = false; const subTot = 0; void gi;
                    const k = `${bn}/${g.account}`;
                    const isOpen = open[k] || !!needle;
                    return (
                      <div key={k}>
                        {newSub && <p className="flex justify-between bg-surface-alt/60 pl-10 pr-4 py-1.5 text-[10px] font-black uppercase tracking-[0.12em] text-tertiary"><span>{sub}</span><span className="tabular-nums normal-case tracking-normal">{money(subTot)}</span></p>}
                        <button onClick={() => setOpen((o) => ({ ...o, [k]: !o[k] }))} className="w-full flex items-center gap-2 pl-10 pr-4 py-2 text-left hover:bg-surface-alt cursor-pointer">
                          {isOpen ? <ChevronDown size={13} className="text-muted" /> : <ChevronRight size={13} className="text-muted" />}
                          <span className="flex-1 text-sm font-semibold text-secondary">{g.account === bn && gs.length > 1 ? `${g.account} (not in a subcategory)` : g.account}</span>
                          <span className="text-xs text-muted">{g.tx.length}</span>
                          <span className="w-28 text-right text-sm text-primary tabular-nums">{money(g.total)}</span>
                        </button>
                        {isOpen && (
                          <div className="overflow-x-auto">
                            <table className="w-full text-xs">
                              <tbody>
                                {[...g.tx].sort((a, b) => b.date.localeCompare(a.date)).map((x, i) => (
                                  <tr key={i} className="border-t border-border-subtle">
                                    <td className="pl-16 pr-2 py-1.5 text-muted whitespace-nowrap">{x.date}</td>
                                    <td className="px-2 py-1.5 text-primary font-semibold">{x.name || '—'}{x.refiledFrom && <button onClick={() => { const n = { ...refile }; delete n[txKey(x)]; saveRefile(n); }} title={`Re-filed here from ${x.refiledFrom} (Hub only). Tap to undo.`} className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-400 cursor-pointer">re-filed ↺</button>}</td>
                                    <td className="px-2 py-1.5 text-secondary max-w-xs truncate" title={x.memo}>{x.memo}</td>
                                    <td className="px-2 py-1.5 text-muted whitespace-nowrap" title="Paid from / to">{x.split}</td>
                                    <td className="pl-2 pr-4 py-1.5 text-right text-primary tabular-nums whitespace-nowrap">{money(x.amount)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        };
        const totTop = (list) => list.reduce((t, bn) => t + shown.filter((g) => g.top === bn).reduce((u, g) => u + g.total, 0), 0);
        const inc = tops('Income'); const cost = tops('Cost of Goods Sold'); const over = tops('Expenses');
        const oinc = tops('Other Income'); const oexp = [...tops('Other Expenses'), ...tops('Other Expense')];
        const gross = totTop(inc) - totTop(cost);
        const operating = gross - totTop(over);
        const net = operating + totTop(oinc) - totTop(oexp);
        const pctOf = (n) => (income > 0 ? ` · ${Math.round((n / income) * 100)}% of revenue` : '');
        const Head = ({ t, sub }) => <p className="mt-5 mb-1 flex items-baseline justify-between px-1 text-[11px] font-black uppercase tracking-[0.15em] text-tertiary"><span>{t}</span><span className="normal-case tracking-normal font-semibold text-muted">{sub}</span></p>;
        const Line = ({ t, n }) => <div className={`mt-3 flex items-center justify-between rounded-xl px-4 py-3 ${n >= 0 ? 'bg-emerald-500/10 text-emerald-300' : 'bg-red-500/10 text-red-300'}`}><span className="text-sm font-black">{t}{pctOf(n)}</span><span className="text-lg font-black tabular-nums">{money(n)}</span></div>;
        return (
          <>
            {inc.length > 0 && <><Head t="Income" sub="money in" /><div>{inc.map(card)}</div></>}
            {cost.length > 0 && <><Head t="Cost of Goods Sold" sub="job costs: labor, materials, supplies & fuel" /><div>{cost.map(card)}</div></>}
            <Line t="Gross profit" n={gross} />
            {over.length > 0 && <><Head t="Expenses" sub="overhead: costs to run the business" /><div>{over.map(card)}</div></>}
            {(oinc.length > 0 || oexp.length > 0) && <><Line t="Net operating income" n={operating} /><Head t="Other income & expenses" sub="below the line in QuickBooks" />{oinc.map(card)}{oexp.map(card)}</>}
            <Line t="Net income" n={net} />
            {income > 0 && (() => {
              // Goal: 25% net before Jude pays himself (draws aren't an expense). Good ≥ 25, Okay 15–25, Rough < 15.
              const p = (net / income) * 100;
              const [lab, cls] = p >= 25 ? ['Good', 'text-emerald-300'] : p >= 15 ? ['Okay', 'text-amber-300'] : ['Rough', 'text-red-300'];
              return <p className="mt-2 text-sm text-secondary">Goal: <b className="text-primary">25% net</b> (before paying yourself) · you're at <b className={cls}>{Math.round(p)}% · {lab}</b>{p < 25 ? ` · ${money(income * 0.25 - net)} short` : ''}</p>;
            })()}
          </>
        );
      })()}
    </section>
  );
}
