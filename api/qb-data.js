import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';

function getSupabase() {
  return getSupabaseAdmin();
}

async function getTokens(supabase) {
  const { data } = await supabase
    .from('app_state')
    .select('value')
    .eq('key', 'qb-tokens')
    .single();
  return data?.value || null;
}

// In-memory single-flight lock — dedupe concurrent refresh attempts within a single process.
// Without this, parallel API calls (e.g. dashboard fires 3 at once) race to refresh; the first
// rotates the refresh_token at QB, and the others send the now-dead token and get invalid_grant.
let refreshInFlight = null;

async function refreshIfNeeded(supabase, tokens) {
  // Refresh if token expires within 5 minutes
  if (tokens.expires_at > Date.now() + 5 * 60 * 1000) return tokens;

  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    const clientId = (process.env.QB_CLIENT_ID || '').trim();
    const clientSecret = (process.env.QB_CLIENT_SECRET || '').trim();

    const res = await fetch('https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      console.error(`[qb-refresh] failed status=${res.status} body=${body}`);
      throw new Error(`QB refresh failed (${res.status}): ${body.slice(0, 200)}`);
    }

    const newTokens = await res.json();
    const updated = {
      ...tokens,
      access_token: newTokens.access_token,
      refresh_token: newTokens.refresh_token,
      expires_at: Date.now() + newTokens.expires_in * 1000,
      refresh_expires_at: Date.now() + (newTokens.x_refresh_token_expires_in || 8726400) * 1000,
    };

    const { error: saveErr } = await supabase.from('app_state').update({ value: updated, updated_at: new Date().toISOString() }).eq('key', 'qb-tokens');
    if (saveErr) console.error('[qb] could not save refreshed tokens:', saveErr.message);
    console.log(`[qb-refresh] ok, next expires in ${newTokens.expires_in}s, refresh window ${newTokens.x_refresh_token_expires_in}s`);
    return updated;
  })().finally(() => {
    refreshInFlight = null;
  });

  return refreshInFlight;
}

async function qbFetch(tokens, endpoint) {
  const baseUrl = process.env.QB_SANDBOX === 'true'
    ? 'https://sandbox-quickbooks.api.intuit.com'
    : 'https://quickbooks.api.intuit.com';

  const url = `${baseUrl}/v3/company/${tokens.realm_id}/${endpoint}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      Accept: 'application/json',
    },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`QB API error ${res.status}: ${errText}`);
  }

  return res.json();
}

async function qbPost(tokens, endpoint, body) {
  const baseUrl = process.env.QB_SANDBOX === 'true' ? 'https://sandbox-quickbooks.api.intuit.com' : 'https://quickbooks.api.intuit.com';
  const res = await fetch(`${baseUrl}/v3/company/${tokens.realm_id}/${endpoint}${endpoint.includes('?') ? '&' : '?'}minorversion=65`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j?.Fault?.Error?.[0]?.Detail || j?.Fault?.Error?.[0]?.Message || `QB API error ${res.status}`);
  return j;
}

// Date helpers
function startOfYear() {
  return `${new Date().getFullYear()}-01-01`;
}
function today() {
  return new Date().toISOString().split('T')[0];
}
function startOfMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

export default async function handler(req, res) {
  try {
  const supabase = getSupabase();
  const action = req.query.action || req.body?.action;

  // OAuth: redirect to QuickBooks authorize
  if (action === 'auth') {
    const clientId = (process.env.QB_CLIENT_ID || '').trim();
    if (!clientId) return res.status(500).json({ error: 'QB_CLIENT_ID not configured' });
    const baseUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL
      : process.env.APP_URL || 'http://localhost:3001';
    const redirectUri = process.env.QB_REDIRECT_URI || `${baseUrl}/api/qb-data?action=callback`;
    const scope = 'com.intuit.quickbooks.accounting';
    return res.redirect(`https://appcenter.intuit.com/connect/oauth2?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent(scope)}&state=lawn-care-hub`);
  }

  // OAuth callback
  if (action === 'callback') {
    const { code, realmId, error: qbError } = req.query;
    const appBase = process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL
      : process.env.APP_URL || 'http://localhost:5173';
    if (qbError || !code) return res.redirect(`${appBase}/connections?qb=error&msg=${encodeURIComponent(qbError || 'No code')}`);
    const clientId = (process.env.QB_CLIENT_ID || '').trim();
    const clientSecret = (process.env.QB_CLIENT_SECRET || '').trim();
    if (!clientId || !clientSecret) return res.redirect(`${appBase}/connections?qb=error&msg=QB+credentials+not+configured`);
    const baseUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL
      : process.env.APP_URL || 'http://localhost:3001';
    const redirectUri = process.env.QB_REDIRECT_URI || `${baseUrl}/api/qb-data?action=callback`;
    const tokenRes = await fetch('https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}` },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
    });
    if (!tokenRes.ok) return res.redirect(`${appBase}/connections?qb=error&msg=${encodeURIComponent('Token exchange failed: ' + (await tokenRes.text()).slice(0, 200))}`);
    const t = await tokenRes.json();
    const value = { access_token: t.access_token, refresh_token: t.refresh_token, realm_id: realmId, expires_at: Date.now() + t.expires_in * 1000, refresh_expires_at: Date.now() + (t.x_refresh_token_expires_in || 8726400) * 1000 };
    // app_state.org_id is NOT NULL, so update the existing row (or insert with a known org_id) — a bare upsert failed silently.
    const { data: existing } = await supabase.from('app_state').select('key').eq('key', 'qb-tokens').maybeSingle();
    let saveErr;
    if (existing) {
      ({ error: saveErr } = await supabase.from('app_state').update({ value, updated_at: new Date().toISOString() }).eq('key', 'qb-tokens'));
    } else {
      const { data: any } = await supabase.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
      ({ error: saveErr } = await supabase.from('app_state').insert({ key: 'qb-tokens', value, org_id: any?.org_id }));
    }
    if (saveErr) return res.redirect(`${appBase}/connections?qb=error&msg=${encodeURIComponent('Could not save login: ' + saveErr.message)}`);
    return res.redirect(`${appBase}/connections?qb=success`);
  }

  // Status check
  if (action === 'status') {
    const tokens = await getTokens(supabase);
    return res.json({
      connected: !!tokens?.access_token,
      realm_id: tokens?.realm_id || null,
    });
  }

  // Everything below returns your books — owner sign-in required (or the nightly cron). Was open to anyone until 11-28.
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const isCron = !!process.env.CRON_SECRET && bearer === process.env.CRON_SECRET;
  if (!isCron && action !== 'keepalive') { // keepalive only renews the login and returns ok/fail — no numbers
    const { data: who } = bearer ? await supabase.auth.getUser(bearer) : { data: null };
    if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Sign in to the Hub as the owner.' });
  }

  // All other actions require valid tokens
  let tokens = await getTokens(supabase);
  if (!tokens?.access_token) {
    return res.status(401).json({ error: 'QuickBooks not connected' });
  }

  // Nightly keep-alive: renew the login so the 100-day window never runs out; record how it went.
  if (action === 'keepalive') {
    let ok = true; let msg = '';
    try { tokens = await refreshIfNeeded(supabase, { ...tokens, expires_at: 0 }); } catch (err) { ok = false; msg = err.message; }
    await supabase.from('app_state').update({ value: { ok, msg: msg.slice(0, 300), at: new Date().toISOString() }, updated_at: new Date().toISOString() }).eq('key', 'qb-health')
      .then(async ({ error, count }) => { if (error || count === 0) { const { data: any } = await supabase.from('app_state').select('org_id').eq('key', 'qb-tokens').maybeSingle(); await supabase.from('app_state').upsert({ key: 'qb-health', value: { ok, msg: msg.slice(0, 300), at: new Date().toISOString() }, org_id: any?.org_id }, { onConflict: 'key' }); } });
    return res.status(ok ? 200 : 500).json({ ok, msg });
  }

  try {
    tokens = await refreshIfNeeded(supabase, tokens);
  } catch (err) {
    // Another server copy may have just renewed it (QuickBooks hands out a new refresh token each time): re-read and retry once.
    const fresh = await getTokens(supabase);
    if (fresh?.refresh_token && fresh.refresh_token !== tokens.refresh_token) {
      try { tokens = await refreshIfNeeded(supabase, fresh); } catch (e2) { return res.status(401).json({ error: 'Token refresh failed — reconnect QuickBooks', detail: e2.message }); }
    } else return res.status(401).json({ error: 'Token refresh failed — reconnect QuickBooks', detail: err.message });
  }

  try {
    if (action === 'profit-and-loss') {
      const startDate = req.query.startDate || startOfYear();
      const endDate = req.query.endDate || today();
      const by = req.query.by === 'Month' ? '&summarize_column_by=Month' : '';
      const data = await qbFetch(tokens, `reports/ProfitAndLoss?start_date=${startDate}&end_date=${endDate}${by}&minorversion=65`);
      return res.json(data);
    }

    // Every transaction, grouped by the P&L account (category) it's booked to — same sort as QuickBooks → Profit and Loss Detail.
    if (action === 'pnl-detail') {
      const startDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.startDate || '') ? req.query.startDate : startOfMonth();
      const endDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.endDate || '') ? req.query.endDate : today();
      const data = await qbFetch(tokens, `reports/ProfitAndLossDetail?start_date=${startDate}&end_date=${endDate}&columns=tx_date,txn_type,doc_num,name,memo,split_acc,subt_nat_amount&minorversion=65`);
      return res.json(data);
    }

    // Move one transaction to another category, in QuickBooks itself (the Hub P&L's "Fix in QuickBooks" button).
    // Body: { type: 'Expense'|'Check'|..., id, from: 'old category name', to: 'new category name' }. Owner only (checked above). Logged to app_state qb-changes.
    if (action === 'recategorize' && req.method === 'POST') {
      const { type, id, from, to } = req.body || {};
      const ENT = { Expense: ['purchase', 'Purchase'], Check: ['purchase', 'Purchase'], 'Credit Card Credit': ['purchase', 'Purchase'], 'Credit Card Expense': ['purchase', 'Purchase'], Bill: ['bill', 'Bill'], 'Journal Entry': ['journalentry', 'JournalEntry'], Deposit: ['deposit', 'Deposit'], 'Vendor Credit': ['vendorcredit', 'VendorCredit'] };
      const [ent, key] = ENT[type] || [];
      if (!ent || !/^\d+$/.test(String(id || '')) || !to) return res.status(400).json({ error: 'Need type, id and to.' });
      const q = (sql) => qbFetch(tokens, `query?query=${encodeURIComponent(sql)}&minorversion=65`).then((d) => d.QueryResponse?.Account || []);
      const safe = String(to).replace(/'/g, "\\'");
      const hits = [...await q(`SELECT * FROM Account WHERE FullyQualifiedName = '${safe}'`), ...await q(`SELECT * FROM Account WHERE Name = '${safe}' AND Active = true`)];
      const target = [...new Map(hits.map((a) => [a.Id, a])).values()];
      if (target.length !== 1) return res.status(400).json({ error: target.length ? `More than one category named "${to}".` : `No category named "${to}".` });
      const o = (await qbFetch(tokens, `${ent}/${id}?minorversion=65`))[key];
      const fromName = String(from || '').replace(/ \(deleted\)$/, '');
      let n = 0; const was = [];
      for (const l of o.Line || []) for (const d of [l.AccountBasedExpenseLineDetail, l.JournalEntryLineDetail, l.DepositLineDetail]) {
        const nm = String(d?.AccountRef?.name || '').replace(/ \(deleted\)$/, '');
        if (d?.AccountRef && (!fromName || nm === fromName || nm.endsWith(`:${fromName}`))) { was.push(d.AccountRef.name); d.AccountRef = { value: target[0].Id }; n += 1; }
      }
      if (!n) return res.status(409).json({ error: `Couldn't find a "${from}" line on that transaction.` });
      try { await qbPost(tokens, ent, o); } catch (e) { return res.status(422).json({ error: e.message.includes('deleted') ? 'QuickBooks won\u2019t edit this one: it was paid from a deleted account. Fix "Paid from" in QuickBooks first.' : e.message }); }
      const entry = { at: new Date().toISOString(), type, id, date: o.TxnDate, amount: o.TotalAmt, from: was.join(', '), to: target[0].FullyQualifiedName };
      const { data: logRow } = await supabase.from('app_state').select('value, org_id').eq('key', 'qb-changes').maybeSingle();
      const { data: anyRow } = logRow ? { data: logRow } : await supabase.from('app_state').select('org_id').eq('key', 'qb-tokens').maybeSingle();
      await supabase.from('app_state').upsert({ key: 'qb-changes', value: [...(logRow?.value || []), entry].slice(-500), org_id: anyRow?.org_id }, { onConflict: 'key' });
      return res.json({ ok: true, ...entry });
    }

    // Monthly overhead: what the business costs each month before crew wages/materials.
    // Average of the last 3 full months: every Expenses category + Fuel + other expenses, plus loan payments and owner draws.
    if (action === 'overhead') {
      const now = new Date();
      const N = 12; // average over the last 12 full months so one-time bills (registration, tires) are spread out
      const s = new Date(now.getFullYear(), now.getMonth() - N, 1);
      const e = new Date(now.getFullYear(), now.getMonth(), 0);
      const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const start = ymd(s); const end = ymd(e);
      const pl = await qbFetch(tokens, `reports/ProfitAndLoss?start_date=${start}&end_date=${end}&minorversion=65`);
      const lines = [];
      for (const sec of pl.Rows?.Row || []) {
        const group = sec.group;
        if (!['COGS', 'Expenses', 'OtherExpenses'].includes(group)) continue;
        for (const row of sec.Rows?.Row || []) {
          const name = row.Header?.ColData?.[0]?.value || row.ColData?.[0]?.value || '';
          const total = Number(row.Summary?.ColData?.[1]?.value ?? row.ColData?.[1]?.value) || 0;
          if (group === 'COGS' && !/fuel/i.test(name)) continue; // job costs scale with work; only fuel is a steady monthly cost
          if (total) lines.push({ name, monthly: total / N, total, months: N });
        }
      }
      // Loan payments + owner draws come from the balance sheet side (liability + equity accounts).
      const acc = await qbFetch(tokens, `query?query=${encodeURIComponent("SELECT * FROM Account WHERE AccountType IN ('Other Current Liability','Long Term Liability','Equity') MAXRESULTS 200")}&minorversion=65`).then((d) => d.QueryResponse?.Account || []);
      const loanIds = acc.filter((a) => /loan|line of credit|lines of credit|n\/p/i.test(a.Name)).map((a) => a.Id);
      const drawIds = acc.filter((a) => /owner.*draw/i.test(a.Name)).map((a) => a.Id);
      const sumPaid = async (ids, from = start) => {
        if (!ids.length) return 0;
        const r = await qbFetch(tokens, `reports/GeneralLedger?start_date=${from}&end_date=${end}&account=${ids.join(',')}&columns=tx_date,subt_nat_amount&minorversion=65`);
        let t = 0;
        const walk = (rows) => { for (const row of rows || []) { const c = row.ColData; if (c && /^\d{4}-/.test(c[0]?.value || '')) { const v = Number(c[1]?.value) || 0; if (v < 0) t += -v; } if (row.Rows) walk(row.Rows.Row); } };
        walk(r.Rows?.Row);
        return t;
      };
      // Loan: what you pay now (last full month), since a loan that started mid-year would average low.
      const lastMonth = ymd(new Date(now.getFullYear(), now.getMonth() - 1, 1));
      const [loan, draws] = await Promise.all([sumPaid(loanIds, lastMonth), sumPaid(drawIds)]);
      if (loan) lines.push({ name: 'Loan payments', monthly: loan, total: loan, months: 1, how: 'What you paid on loans last month (your current payment)' });
      if (draws) lines.push({ name: 'Your pay (owner draws)', monthly: draws / N, total: draws, months: N, how: 'Money moved to your personal account or paid for personal stuff' });
      // Equipment fund: everything you own (fixed assets) spread over 5 years, so prices pay for the next truck/mower
      // whether or not it was financed.
      const fixed = await qbFetch(tokens, `query?query=${encodeURIComponent("SELECT * FROM Account WHERE AccountType = 'Fixed Asset' MAXRESULTS 200")}&minorversion=65`).then((d) => d.QueryResponse?.Account || []);
      // Trucks are priced like a normal truck payment on the page (editable), everything else = cost ÷ 5 years.
      const isTruck = (a) => /truck/i.test(a.FullyQualifiedName || a.Name);
      const trucksOwned = fixed.filter(isTruck).reduce((t, a) => t + (Number(a.CurrentBalance) || 0), 0);
      const otherOwned = fixed.filter((a) => !isTruck(a)).reduce((t, a) => t + (Number(a.CurrentBalance) || 0), 0); // each account's own balance (subs not double-counted)
      if (otherOwned > 0) lines.push({ name: 'Equipment fund', monthly: otherOwned / 60, total: otherOwned, months: 60, how: 'Mowers, trailer, aerator, etc. spread over 5 years, so your prices pay for the next ones' });
      lines.sort((a, b) => b.monthly - a.monthly);
      return res.json({ start, end, months: N, lines, trucksOwned });
    }

    // "Where the money went" drill-down: this year's equipment purchases (fixed assets) and owner draws.
    if (action === 'money-detail') {
      const year = /^\d{4}$/.test(req.query.year || '') ? req.query.year : today().slice(0, 4);
      const acc = await qbFetch(tokens, `query?query=${encodeURIComponent("SELECT * FROM Account WHERE AccountType IN ('Fixed Asset','Equity') MAXRESULTS 200")}&minorversion=65`).then((d) => d.QueryResponse?.Account || []);
      const ids = acc.filter((a) => a.AccountType === 'Fixed Asset' || /owner.*draw/i.test(a.Name)).map((a) => a.Id);
      if (!ids.length) return res.json({ equipment: [], draws: [] });
      const r = await qbFetch(tokens, `reports/GeneralLedger?start_date=${year}-01-01&end_date=${today()}&account=${ids.join(',')}&columns=tx_date,txn_type,name,memo,subt_nat_amount&minorversion=65`);
      const out = { equipment: [], draws: [] };
      const walk = (rows, section) => {
        for (const row of rows || []) {
          const s = row.Header?.ColData?.[0]?.value || section;
          const c = row.ColData?.map((x) => x.value);
          if (c && /^\d{4}-\d{2}-\d{2}$/.test(c[0])) {
            const item = { date: c[0], name: c[2] || '', memo: (c[3] || '').replace(/\s+/g, ' ').trim(), amount: Number(c[4]) || 0, account: s };
            if (/owner.*draw/i.test(s)) out.draws.push({ ...item, amount: -item.amount });
            else out.equipment.push(item);
          }
          if (row.Rows) walk(row.Rows.Row, s);
        }
      };
      walk(r.Rows?.Row, '');
      return res.json(out);
    }

    if (action === 'balance-sheet') {
      // ?asOf=YYYY-MM-DD → balances on that date (default: today).
      const asOf = /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf || '') ? req.query.asOf : today();
      const data = await qbFetch(tokens, `reports/BalanceSheet?start_date=${asOf.slice(0, 4)}-01-01&end_date=${asOf}&minorversion=65`);
      return res.json(data);
    }

    if (action === 'invoices') {
      const startDate = req.query.startDate || startOfMonth();
      const query = `SELECT * FROM Invoice WHERE TxnDate >= '${startDate}' ORDER BY TxnDate DESC MAXRESULTS 100`;
      const data = await qbFetch(tokens, `query?query=${encodeURIComponent(query)}&minorversion=65`);
      return res.json(data);
    }

    if (action === 'expenses') {
      const startDate = req.query.startDate || startOfMonth();
      const query = `SELECT * FROM Purchase WHERE TxnDate >= '${startDate}' ORDER BY TxnDate DESC MAXRESULTS 100`;
      const data = await qbFetch(tokens, `query?query=${encodeURIComponent(query)}&minorversion=65`);
      return res.json(data);
    }

    if (action === 'accounts') {
      const query = `SELECT * FROM Account WHERE Active = true MAXRESULTS 200`;
      const data = await qbFetch(tokens, `query?query=${encodeURIComponent(query)}&minorversion=65`);
      return res.json(data);
    }

    if (action === 'company-info') {
      const data = await qbFetch(tokens, `companyinfo/${tokens.realm_id}?minorversion=65`);
      return res.json(data);
    }

    // Just the YTD totals (HQ globe header) — one small report.
    if (action === 'ytd') {
      const pnl = await qbFetch(tokens, `reports/ProfitAndLoss?start_date=${startOfYear()}&end_date=${today()}&minorversion=65`);
      const pick = (g) => Number((pnl?.Rows?.Row || []).find((r) => r.group === g)?.Summary?.ColData?.slice(-1)[0]?.value) || 0;
      return res.json({ income: pick('Income'), net: pick('NetIncome'), from: startOfYear(), to: today() });
    }

    if (action === 'dashboard') {
      // Fetch P&L YTD + current month invoices + expenses in parallel
      const [pnl, monthInvoices, monthExpenses] = await Promise.all([
        qbFetch(tokens, `reports/ProfitAndLoss?start_date=${startOfYear()}&end_date=${today()}&minorversion=65`),
        qbFetch(tokens, `query?query=${encodeURIComponent(`SELECT * FROM Invoice WHERE TxnDate >= '${startOfMonth()}' ORDER BY TxnDate DESC MAXRESULTS 100`)}&minorversion=65`),
        qbFetch(tokens, `query?query=${encodeURIComponent(`SELECT * FROM Purchase WHERE TxnDate >= '${startOfMonth()}' ORDER BY TxnDate DESC MAXRESULTS 100`)}&minorversion=65`),
      ]);
      return res.json({ pnl, monthInvoices, monthExpenses });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (err) {
    console.error('QB data error:', err);
    return res.status(500).json({ error: err.message });
  }
  } catch (outerErr) {
    console.error('QB data outer error:', outerErr);
    return res.status(500).json({ error: outerErr.message });
  }
}
