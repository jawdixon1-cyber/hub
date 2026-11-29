import { useEffect, useMemo, useState } from 'react';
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
          date: at(x.ColData, 'tx_date'), type: at(x.ColData, 'txn_type'), num: at(x.ColData, 'doc_num'), name: at(x.ColData, 'name'),
          memo: at(x.ColData, 'memo'), split: at(x.ColData, 'split_acc'), amount: Number(at(x.ColData, 'subt_nat_amount')) || 0,
        })).filter((x) => x.date && x.date !== 'Beginning Balance');
        // Section = Income / Cost of Goods Sold / Expenses / Other… (skip the 'Ordinary Income/Expenses' wrapper).
        const sec = [...path].reverse().find((x) => /^(income|cost of goods sold|expenses|other income|other expenses?)$/i.test(x)) || path[1] || path[0] || title;
        if (tx.length) groups.push({ section: sec, account: title || path[path.length - 1], tx, total: tx.reduce((t, x) => t + x.amount, 0) });
        walk(r.Rows.Row, p);
      }
    }
  };
  walk(report?.Rows?.Row, []);
  return groups;
}

// Hub-only grouping (QuickBooks is untouched): ~80 accounts → a dozen buckets, with a typical
// small-landscaping-company range as % of revenue (rough industry ranges, for gut-checking only).
const BUCKETS = [
  ['Income', /sales|income|revenue|rewards/i, null],
  ['Labor', /labor|wage|payroll|adp|subcontract|employee benefit|commission/i, [30, 40]],
  ['Materials · Christmas lights', /christmas|light ?iq/i, null],
  ['Materials · lawn & landscape', /material|mulch|pine straw|rock|edging|seed|fertiliz|plant|sod|landfill|field suppl/i, [10, 20]],
  ['Fuel', /fuel|gas/i, [3, 6]],
  ['Insurance', /insurance/i, [2, 4]],
  ['Vehicles & trailers', /vehicle|truck|trailer|wash/i, [4, 8]],
  ['Equipment & tools', /equipment|tool/i, [3, 6]],
  ['Software & apps', /jobber|highlevel|claude|chatgpt|grok|supabase|vercel|squarespace|wordpress|semrush|software|quo\b|twilio|coder/i, [1, 2]],
  ['Marketing', /marketing|facebook|door hanger|yard sign|graphic|business card|referral|listing/i, [3, 6]],
  ['Office, admin & fees', /office|legal|account|license|bank|fee|phone|shipping|postage|uniform|hiring|education|donation|general|uncategor/i, [2, 5]],
  ['Travel & meals', /meal|hotel|airfare|taxi|ride|trip/i, [0, 1]],
];
const bucketOf = (name) => (BUCKETS.find(([, re]) => re.test(name)) || ['Other'])[0];

export default function QbTransactions({ token }) {
  const now = new Date();
  const ranges = useMemo(() => {
    const out = [];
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
  const [range, setRange] = useState(0);
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState({});

  useEffect(() => {
    if (!token) return;
    const r = ranges[range];
    setData(null); setErr('');
    fetch(`/api/qb-data?action=pnl-detail&startDate=${r.start}&endDate=${r.end}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((x) => x.json()).then((d) => (d.error ? setErr(d.error) : setData(parse(d)))).catch(() => setErr('Could not reach QuickBooks'));
  }, [token, range, ranges]);

  const needle = q.trim().toLowerCase();
  const shown = (data || []).map((g) => ({ ...g, tx: needle ? g.tx.filter((x) => `${x.name} ${x.memo} ${x.type} ${x.num} ${x.amount}`.toLowerCase().includes(needle)) : g.tx }))
    .filter((g) => g.tx.length);

  return (
    <div className="mt-8">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-black text-primary">Transactions by category</h2>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search vendor, memo, amount" className="rounded-lg border border-border-subtle bg-card pl-8 pr-3 py-1.5 text-sm text-primary w-56" />
          </div>
          <select value={range} onChange={(e) => setRange(Number(e.target.value))} className="rounded-lg border border-border-subtle bg-card px-3 py-1.5 text-sm text-primary">
            {ranges.map((r, i) => <option key={r.label} value={i}>{r.label}</option>)}
          </select>
        </div>
      </div>
      <p className="text-xs text-muted mt-1">Your QuickBooks categories grouped into buckets (QuickBooks itself isn't changed). Green = in the typical range for a small landscaping company, red = above it, amber = below.</p>
      {err && <p className="mt-3 rounded-lg bg-red-500/10 text-red-400 px-3 py-2 text-sm">{err}</p>}
      {!err && !data && <p className="mt-3 text-sm text-muted">Loading transactions…</p>}
      {data && !shown.length && <p className="mt-3 text-sm text-muted">No transactions{needle ? ' match that search' : ''}.</p>}
      {(() => {
        const income = shown.filter((g) => bucketOf(g.account) === 'Income').reduce((t, g) => t + g.total, 0);
        const names = [...BUCKETS.map((b) => b[0]), 'Other'].filter((n) => shown.some((g) => bucketOf(g.account) === n));
        return names.map((bn) => {
          const gs = shown.filter((g) => bucketOf(g.account) === bn).sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
          const tot = gs.reduce((t, g) => t + g.total, 0);
          const bench = (BUCKETS.find((b) => b[0] === bn) || [])[2];
          const p = income > 0 && bn !== 'Income' ? (tot / income) * 100 : null;
          const tone = !bench || p == null ? 'text-muted' : p > bench[1] ? 'text-red-400' : p < bench[0] ? 'text-amber-400' : 'text-emerald-400';
          const bk = `b/${bn}`;
          return (
            <div key={bn} className="mt-3 rounded-xl border border-border-subtle bg-card overflow-hidden">
              <button onClick={() => setOpen((o) => ({ ...o, [bk]: !o[bk] }))} className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-surface-alt cursor-pointer">
                {open[bk] || needle ? <ChevronDown size={16} className="text-muted" /> : <ChevronRight size={16} className="text-muted" />}
                <span className="flex-1 text-base font-black text-primary">{bn}</span>
                {p != null && <span className={`text-xs font-bold ${tone}`}>{p.toFixed(1)}% of revenue{bench ? ` · typical ${bench[0]}–${bench[1]}%` : ''}</span>}
                <span className="w-32 text-right text-base font-black text-primary tabular-nums">{money(tot)}</span>
              </button>
              {(open[bk] || needle) && (
                <div className="divide-y divide-border-subtle border-t border-border-subtle">
                  {gs.map((g) => {
                    const k = `${bn}/${g.account}`;
                    const isOpen = open[k] || !!needle;
                    return (
                      <div key={k}>
                        <button onClick={() => setOpen((o) => ({ ...o, [k]: !o[k] }))} className="w-full flex items-center gap-2 pl-10 pr-4 py-2 text-left hover:bg-surface-alt cursor-pointer">
                          {isOpen ? <ChevronDown size={13} className="text-muted" /> : <ChevronRight size={13} className="text-muted" />}
                          <span className="flex-1 text-sm font-semibold text-secondary">{g.account}</span>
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
                                    <td className="px-2 py-1.5 text-primary font-semibold">{x.name || '—'}</td>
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
        });
      })()}
    </div>
  );
}
