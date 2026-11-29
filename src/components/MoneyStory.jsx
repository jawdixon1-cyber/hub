import { useEffect, useState } from 'react';

// "Where the money went": compares the QuickBooks balance sheet on Dec 31 last year vs today,
// so profit (P&L) and cash/debt/equipment (balance sheet) tell one story.
// Only loads on /pnl (two small report calls), never at app startup.
const money = (n) => `${n < 0 ? '-' : ''}$${Math.abs(Math.round(n || 0)).toLocaleString()}`;

// Pull the numbers we need out of a QuickBooks BalanceSheet report.
function readSheet(report) {
  const out = { cash: 0, ar: 0, assets: 0, fixed: 0, cards: 0, loans: 0, liabilities: 0, draws: 0, invest: 0, equity: 0 };
  const walk = (rows) => {
    for (const r of rows || []) {
      const sum = Number(r.Summary?.ColData?.[1]?.value) || 0;
      if (r.group === 'BankAccounts') out.cash = sum;
      if (r.group === 'AR') out.ar = sum;
      if (r.group === 'TotalAssets') out.assets = sum;
      if (r.group === 'FixedAssets') out.fixed = sum;
      if (r.group === 'CreditCards') out.cards = sum;
      if (r.group === 'Liabilities') out.liabilities = sum;
      if (r.group === 'Equity') out.equity = sum;
      const name = r.ColData?.[0]?.value || '';
      const val = Number(r.ColData?.[1]?.value) || 0;
      if (/owner.*draw/i.test(name)) out.draws += val; // stored negative in QB
      if (/owner.*invest/i.test(name)) out.invest += val;
      if (r.Rows) walk(r.Rows.Row);
    }
  };
  walk(report?.Rows?.Row);
  out.loans = out.liabilities - out.cards;
  out.other = out.assets - out.cash - out.fixed - out.ar; // anything else (rare)
  return out;
}

const readCache = () => { try { return JSON.parse(localStorage.getItem('money-story') || 'null'); } catch { return null; } };

export default function MoneyStory({ token, netProfit }) {
  // Last balance sheets show instantly (cached in this browser), then refresh.
  const [start, setStart] = useState(() => readCache()?.start || null);
  const [end, setEnd] = useState(() => readCache()?.end || null);
  const [error, setError] = useState('');
  const [showGuide, setShowGuide] = useState(false);
  const [open, setOpen] = useState(null); // which "went to" row is expanded
  const [detail, setDetail] = useState(null); // equipment + owner draw transactions, loaded on first click
  const year = new Date().getFullYear();

  useEffect(() => {
    if (!token) return;
    const get = (asOf) => fetch(`/api/qb-data?action=balance-sheet${asOf ? `&asOf=${asOf}` : ''}`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
    Promise.all([get(`${year - 1}-12-31`), get('')])
      .then(([a, b]) => {
        if (a.error || b.error) return setError(a.error || b.error);
        const s = readSheet(a); const e = readSheet(b);
        setStart(s); setEnd(e);
        try { localStorage.setItem('money-story', JSON.stringify({ start: s, end: e })); } catch { /* storage blocked */ }
      })
      .catch(() => setError('Could not load the balance sheet'));
  }, [token, year]);

  const toggle = (key) => {
    setOpen((o) => (o === key ? null : key));
    if (!detail && key !== 'cash') {
      fetch(`/api/qb-data?action=money-detail&year=${year}`, { headers: { Authorization: `Bearer ${token}` } })
        .then((r) => r.json())
        .then((d) => setDetail(d.error ? { error: d.error } : d))
        .catch(() => setDetail({ error: 'Could not load' }));
    }
  };

  if (error) return <p className="mt-4 text-sm text-red-400">Balance sheet: {error}</p>;
  if (!start || !end || netProfit == null) return <p className="mt-4 text-sm text-muted">Loading balance sheet…</p>;

  // Money in this year
  const borrowed = (end.cards - start.cards) + (end.loans - start.loans);
  const putIn = end.invest - start.invest;
  // Money out this year
  const tookOut = -(end.draws - start.draws);
  const equipment = end.fixed - start.fixed;
  const cashUp = end.cash - start.cash;
  const otherUp = (end.ar - start.ar) + (end.other - start.other);

  const ins = [
    ['Profit from the business', netProfit],
    [borrowed >= 0 ? 'Borrowed (cards + loans)' : 'Paid down debt', borrowed],
    ['You put in', putIn],
  ].filter(([, v]) => Math.round(v) !== 0);
  const outs = [
    ['Bought equipment & trucks', equipment],
    ['You took out (owner draws)', tookOut],
    [cashUp >= 0 ? 'More cash in the bank' : 'Less cash in the bank', cashUp],
    ['Owed to you / other', otherUp],
  ].filter(([, v]) => Math.round(v) !== 0);
  // Debt paid down is a "use" of money, not a source: show it on the right side.
  const inRows = ins.filter(([, v]) => v > 0);
  const outRows = [...outs.filter(([, v]) => v > 0), ...ins.filter(([, v]) => v < 0).map(([l, v]) => [l, -v]), ...outs.filter(([, v]) => v < 0).map(([l, v]) => [l, -v])];
  const totalIn = inRows.reduce((t, [, v]) => t + v, 0);
  const totalOut = outRows.reduce((t, [, v]) => t + v, 0);
  const balanced = Math.abs(totalIn - totalOut) < 5;

  // Simple view: where the money went, as one bar + 3 lines. Sources (borrowed / put in) are one footnote.
  const went = outRows.slice(0, 4);
  const COLORS = ['#38BDF8', '#22C55E', '#A78BFA', '#F59E0B'];
  const extra = inRows.filter(([l]) => l !== 'Profit from the business');

  return (
    <section className="rounded-2xl border border-border-subtle bg-card p-4 sm:p-5 mt-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-2xl font-black text-primary">Balance sheet ({year})</h2>
        <button type="button" onClick={() => setShowGuide((s) => !s)} className="text-sm font-semibold text-emerald-500 hover:underline">
          {showGuide ? 'Hide guide' : 'How to read this'}
        </button>
      </div>

      {showGuide && <Guide />}

      <div className="mt-3">
        <p className="text-secondary text-sm">You made <b className="text-primary">{money(netProfit)}</b> profit. Here's where it went:</p>
        <div className="flex h-3 rounded-full overflow-hidden mt-3">
          {went.map(([l, v], i) => <div key={l} style={{ width: `${(v / totalOut) * 100}%`, background: COLORS[i] }} />)}
        </div>
        {went.map(([l, v], i) => {
          const key = /equipment/i.test(l) ? 'equipment' : /draws/i.test(l) ? 'draws' : /cash/i.test(l) ? 'cash' : null;
          const isOpen = open === key && key;
          return (
            <div key={l}>
              <button type="button" disabled={!key} onClick={() => toggle(key)} className="w-full flex items-center justify-between text-sm mt-2.5 text-left disabled:cursor-default">
                <span className="flex items-center gap-2 text-secondary">
                  <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: COLORS[i] }} />
                  {l}
                  {key && <span className="text-muted text-xs">{isOpen ? '▾' : '▸'}</span>}
                </span>
                <b className="text-primary tabular-nums">{money(v)}</b>
              </button>
              {isOpen && key === 'cash' && (
                <p className="ml-5 mt-1.5 text-xs text-muted">FCB was {money(start.cash)} on Dec 31 {year - 1} and is {money(end.cash)} today.</p>
              )}
              {isOpen && key !== 'cash' && (
                <div className="ml-5 mt-1.5 rounded-lg bg-surface-alt/40 px-3 py-2">
                  {!detail && <p className="text-xs text-muted">Loading…</p>}
                  {detail?.error && <p className="text-xs text-red-400">{detail.error}</p>}
                  {detail?.[key]?.length === 0 && <p className="text-xs text-muted">Nothing this year.</p>}
                  {detail?.[key]?.map((t, j) => (
                    <p key={j} className="flex justify-between gap-3 text-xs py-1 border-b border-border-subtle last:border-0">
                      <span className="text-secondary min-w-0">
                        <span className="text-muted tabular-nums">{t.date.slice(5).replace('-', '/')}</span>{' '}
                        {key === 'equipment' && <b className="text-primary">{t.account} · </b>}
                        <span className="break-words">{t.memo || t.name || '—'}</span>
                      </span>
                      <span className="text-primary tabular-nums shrink-0">{money(t.amount)}</span>
                    </p>
                  ))}
                </div>
              )}
            </div>
          );
        })}
        {extra.length > 0 && (
          <p className="text-xs text-muted mt-3 pt-2 border-t border-border-subtle">
            Plus money that wasn't profit: {extra.map(([l, v]) => `${l.toLowerCase()} ${money(v)}`).join(' + ')}.
          </p>
        )}
        <div className="grid grid-cols-2 gap-3 mt-3 pt-3 border-t border-border-subtle">
          <div><p className="text-xs text-tertiary">Cash in the bank</p><p className="text-xl font-black text-primary tabular-nums">{money(end.cash)}</p></div>
          <div><p className="text-xs text-tertiary">You owe (cards + loans)</p><p className={`text-xl font-black tabular-nums ${end.liabilities > start.liabilities ? 'text-amber-500' : 'text-primary'}`}>{money(end.liabilities)}</p></div>
        </div>
      </div>
      {!balanced && <p className="text-[11px] text-amber-500 mt-2">Sides differ by {money(totalIn - totalOut)}: something in QuickBooks isn't categorized yet.</p>}
    </section>
  );
}

function Item({ q, children }) {
  return (
    <div className="mt-3">
      <p className="font-bold text-primary">{q}</p>
      <p className="text-secondary mt-0.5">{children}</p>
    </div>
  );
}

function Guide() {
  return (
    <div className="rounded-xl border border-border-subtle bg-card p-4 mt-3 text-sm">
      <Item q="Revenue">Everything clients paid for work. Top line.</Item>
      <Item q="COGS (cost of goods sold)">
        Costs that go up with every job: crew labor, materials, fuel, field supplies, lights materials, repairs, dump fees. More yards → more of these.
      </Item>
      <Item q="Gross profit = Revenue − COGS">
        Does the work itself make money? Goal: 40–50% for lawn (50%+ is great), 50–60% for lights. Low gross profit means jobs are underpriced or take too many labor hours. Labor is usually the biggest lever (goal 30% of revenue).
      </Item>
      <Item q="Expenses (overhead)">
        Costs you pay no matter how many jobs you do: software, Hub, marketing, insurance, phone, office. They don't go in gross profit because one more yard doesn't change them.
      </Item>
      <Item q="Net profit = Gross profit − Expenses">What the whole business kept. Goal: 15–20% of revenue.</Item>
      <Item q="Balance sheet">
        A snapshot of a single day: what you have (cash, equipment), what you owe (cards, loans), and what's left over (business worth). The P&amp;L is a movie of the year; the balance sheet is a photo.
      </Item>
      <Item q="Why profit ≠ cash">
        Profit can go to equipment, to you (owner draws), or to paying down debt, so cash can stay low even in a good year. And borrowing raises cash without being profit. "Where the money went" shows exactly where profit ended up.
      </Item>
      <Item q="What to watch each month">
        1) Gross profit % climbing toward 40–50%. 2) Labor % toward 30%. 3) "You owe" going down, not up. 4) Cash covering at least one month of costs. 5) Owner draws not bigger than net profit.
      </Item>
    </div>
  );
}
