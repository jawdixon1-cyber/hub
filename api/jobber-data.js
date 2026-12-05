import { pricedAddons } from '../src/lib/lightsAddonMath.js';
import { jobberQuery, jobberStatus, forceRefresh, JobberDisconnectedError } from '../lib/jobberClient.js';
import { syncJobberClientToQuo } from '../lib/quoContactSync.js';
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import crypto from 'node:crypto';

// ── Pay Rate Overrides (actual pay, not Jobber billing rate) ──
const PAY_RATE_OVERRIDES = {
  'Jude': 20,
};
function getPayRate(name, jobberRate) {
  return PAY_RATE_OVERRIDES[name] ?? jobberRate;
}

// ── Client Search ──

const SEARCH_CLIENTS_QUERY = `
  query SearchClients($searchTerm: String!) {
    clients(first: 10, searchTerm: $searchTerm) {
      nodes {
        id firstName lastName companyName
        phones { number }
        emails { address }
        billingAddress { street1 street2 city province postalCode }
      }
    }
  }
`;

function formatAddress(addr) {
  if (!addr) return { address: null, city: null, state: null, zip: null };
  return {
    address: [addr.street1, addr.street2].filter(Boolean).join(', ') || null,
    city: addr.city || null, state: addr.province || null, zip: addr.postalCode || null,
  };
}

async function handleClientSearch(req, res) {
  const q = (req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'q query parameter is required' });

  const data = await jobberQuery(SEARCH_CLIENTS_QUERY, { searchTerm: q });
  const results = (data.clients?.nodes || []).map(client => {
    const name = [client.firstName, client.lastName].filter(Boolean).join(' ') || client.companyName || 'Unknown';
    const { address, city, state, zip } = formatAddress(client.billingAddress);
    return {
      id: client.id, name,
      phone: client.phones?.[0]?.number || null,
      email: client.emails?.[0]?.address || null,
      address, city, state, zip,
    };
  });
  return res.json(results);
}

// ── All Clients (cached) ──

let allClientsCache = null;
let allClientsCacheTime = 0;
const ALL_CLIENTS_TTL = 10 * 60 * 1000; // 10 min

async function handleAllClients(req, res) {
  if (allClientsCache && Date.now() - allClientsCacheTime < ALL_CLIENTS_TTL) {
    return res.json(allClientsCache);
  }

  const all = [];
  let cursor = null, hasNext = true;
  while (hasNext) {
    const after = cursor ? `, after: "${cursor}"` : '';
    // Jobber refills its rate limit over a few seconds — on Throttled, wait and try the page again.
    const data = await jobberQueryRetry(`{ clients(first: 100${after}) { nodes { id firstName lastName companyName phones { number } emails { address } billingAddress { street1 street2 city province postalCode } tags(first: 10) { nodes { label } } isLead createdAt updatedAt } pageInfo { hasNextPage endCursor } } }`);
    all.push(...(data.clients?.nodes || []));
    hasNext = data.clients?.pageInfo?.hasNextPage || false;
    cursor = data.clients?.pageInfo?.endCursor || null;
    if (all.length > 1000) break;
    if (hasNext) await new Promise((r) => setTimeout(r, 600)); // throttle guard
  }

  const results = all.map(c => {
    const name = [c.firstName, c.lastName].filter(Boolean).join(' ') || c.companyName || 'Unknown';
    const { address, city, state, zip } = formatAddress(c.billingAddress);
    return {
      id: c.id, name,
      phone: c.phones?.[0]?.number || null,
      email: c.emails?.[0]?.address || null,
      address, city, state, zip,
      isLead: c.isLead,
      tags: (c.tags?.nodes || []).map(t => t.label),
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  });

  allClientsCache = results;
  allClientsCacheTime = Date.now();
  return res.json(results);
}

// ── Labor Data (visits + timesheets) ──

async function fetchVisits(start, end) {
  const startISO = new Date(start + 'T00:00:00').toISOString();
  const endPlusOne = new Date(end + 'T00:00:00');
  endPlusOne.setDate(endPlusOne.getDate() + 1);
  const endISO = endPlusOne.toISOString();

  // Lean visit query — line items are fetched per-job below (deduped + cached).
  const allVisits = [];
  let cursor = null, hasNext = true;
  let page = 0;
  while (hasNext) {
    if (page++ > 0) await new Promise(r => setTimeout(r, 1500));
    const after = cursor ? `, after: "${cursor}"` : '';
    const data = await jobberQuery(`{ visits(first: 25${after}, filter: { completedAt: { after: "${startISO}", before: "${endISO}" } }) { nodes { id title completedAt startAt endAt job { id jobNumber jobType jobStatus total billingType invoiceSchedule { billingFrequency scheduleSummary } visitSchedule { recurrenceSchedule { friendly } } client { firstName lastName } } } pageInfo { hasNextPage endCursor } } }`);
    allVisits.push(...(data.visits?.nodes || []));
    hasNext = data.visits?.pageInfo?.hasNextPage || false;
    cursor = data.visits?.pageInfo?.endCursor || null;
    if (allVisits.length > 500) break;
  }
  return allVisits.filter(v => { const d = (v.completedAt || v.startAt || '').split('T')[0]; return d >= start && d <= end; });
}

// How a job is billed, for the payroll page: fixed-price recurring jobs bill a set amount per
// invoice period (e.g. monthly) no matter how many visits, so their per-visit value is less than the total.
function billingOf(job) {
  if (!job) return null;
  return {
    type: job.billingType || null,                                  // FIXED_PRICE | VISIT_BASED
    frequency: job.invoiceSchedule?.billingFrequency || null,       // PERIODIC | PER_VISIT | ON_COMPLETION | NEVER
    invoices: job.invoiceSchedule?.scheduleSummary || null,         // "Monthly on the 1st day of the month"
    visits: job.visitSchedule?.recurrenceSchedule?.friendly || null, // "Every 2 weeks on Mondays"
  };
}

async function fetchTimesheets(start, end) {
  const startISO = new Date(start + 'T00:00:00').toISOString();
  const endPlusOne = new Date(end + 'T00:00:00');
  endPlusOne.setDate(endPlusOne.getDate() + 1);
  const endISO = endPlusOne.toISOString();

  const all = [];
  let cursor = null, hasNext = true;
  let page = 0;
  while (hasNext) {
    if (page++ > 0) await new Promise(r => setTimeout(r, 1500));
    const after = cursor ? `, after: "${cursor}"` : '';
    const data = await jobberQuery(`{ timeSheetEntries(first: 100${after}, filter: { startAt: { after: "${startISO}", before: "${endISO}" } }) { nodes { id startAt endAt duration labourRate label user { id name { full } } job { id } } pageInfo { hasNextPage endCursor } } }`);
    all.push(...(data.timeSheetEntries?.nodes || []));
    hasNext = data.timeSheetEntries?.pageInfo?.hasNextPage || false;
    cursor = data.timeSheetEntries?.pageInfo?.endCursor || null;
    // Cap at 5000 — 1000 was too low for 90-day windows (1400+ entries common in season).
    if (all.length > 5000) break;
  }
  return all;
}

async function fetchExpenses(start, end) {
  const startISO = new Date(start + 'T00:00:00').toISOString();
  const endPlusOne = new Date(end + 'T00:00:00');
  endPlusOne.setDate(endPlusOne.getDate() + 1);
  const endISO = endPlusOne.toISOString();

  const all = [];
  let cursor = null, hasNext = true;
  let page = 0;
  while (hasNext) {
    if (page++ > 0) await new Promise(r => setTimeout(r, 1500));
    const after = cursor ? `, after: "${cursor}"` : '';
    const data = await jobberQuery(`{ expenses(first: 25${after}, filter: { date: { after: "${startISO}", before: "${endISO}" } }) { nodes { id title total date description linkedJob { id jobNumber } paidBy { name { full } } } pageInfo { hasNextPage endCursor } } }`);
    all.push(...(data.expenses?.nodes || []));
    hasNext = data.expenses?.pageInfo?.hasNextPage || false;
    cursor = data.expenses?.pageInfo?.endCursor || null;
    if (all.length > 500) break;
  }
  return all;
}

// Fetch ALL completed visits for a specific job (across all time)
async function fetchVisitsForJob(jobId) {
  const allVisits = [];
  let cursor = null, hasNext = true;
  while (hasNext) {
    const after = cursor ? `, after: "${cursor}"` : '';
    const data = await jobberQuery(`{ job(id: "${jobId}") { visits(first: 100${after}) { nodes { id completedAt startAt endAt } pageInfo { hasNextPage endCursor } } } }`);
    allVisits.push(...(data.job?.visits?.nodes || []));
    hasNext = data.job?.visits?.pageInfo?.hasNextPage || false;
    cursor = data.job?.visits?.pageInfo?.endCursor || null;
    if (allVisits.length > 200) break;
  }
  // Only count visits that have been completed
  return allVisits.filter(v => v.completedAt);
}

// Labor data cache — in-memory + persisted to Supabase so cold starts
// don't always hammer Jobber (which rate-limits the 90-day scan).
const laborCache = {};
const LABOR_CACHE_TTL = 30 * 60 * 1000;          // serve fresh up to 30 min
const LABOR_STALE_OK_TTL = 24 * 60 * 60 * 1000;  // willing to serve stale up to 24h on throttle

async function loadPersistedLabor(cacheKey) {
  try {
    const supabase = getSupabaseAdmin();
    const { data } = await supabase.from('app_state').select('value')
      .eq('key', `labor-cache:${cacheKey}`).maybeSingle();
    if (data?.value?.data && data.value.time) {
      laborCache[cacheKey] = { data: data.value.data, time: data.value.time };
      return laborCache[cacheKey];
    }
  } catch (err) {
    console.warn('[Labor] Persist load failed:', err.message);
  }
  return null;
}

async function persistLabor(cacheKey, entry) {
  try {
    const supabase = getSupabaseAdmin();
    await supabase.from('app_state').upsert({
      key: `labor-cache:${cacheKey}`,
      value: { data: entry.data, time: entry.time },
      updated_at: new Date().toISOString(),
    }, { onConflict: 'key' });
  } catch (err) {
    console.warn('[Labor] Persist save failed:', err.message);
  }
}

// Per-VISIT line items cache — the actual price for that specific visit,
// including any per-visit overrides/discounts. Cached briefly so the
// page is responsive but stays accurate.
const visitLineItemsCache = new Map(); // visitId -> { total, time }
const VISIT_LINEITEMS_TTL = 30 * 60 * 1000;
// Per-job expenses cache — catches expenses linked to a job whose
// own `date` field falls outside the queried window.
const jobExpensesCache = new Map(); // jobId -> { items, time }
const JOB_EXPENSES_TTL = 10 * 60 * 1000;
async function fetchJobExpenses(jobId) {
  const cached = jobExpensesCache.get(jobId);
  if (cached && Date.now() - cached.time < JOB_EXPENSES_TTL) return cached.items;
  try {
    const data = await jobberQuery(`{ job(id: "${jobId}") { expenses { nodes { id title total date description paidBy { name { full } } } } } }`);
    const items = data.job?.expenses?.nodes || [];
    jobExpensesCache.set(jobId, { items, time: Date.now() });
    return items;
  } catch (err) {
    if (cached) return cached.items;
    return [];
  }
}

// Batched fetchJobExpenses: fills jobExpensesCache for each job. On error, jobs keep
// whatever was cached (or none), same as the single-job version.
const JOB_EXPENSES_BATCH = 10; // ~400 requested cost each with first: 50; Jobber caps a query at 10,000
async function fetchJobExpensesBatch(jobIds) {
  try {
    const body = jobIds.map((id, i) => `j${i}: job(id: "${id}") { expenses(first: 50) { nodes { id title total date description paidBy { name { full } } } } }`).join(' ');
    const data = await jobberQuery(`{ ${body} }`);
    jobIds.forEach((id, i) => jobExpensesCache.set(id, { items: data[`j${i}`]?.expenses?.nodes || [], time: Date.now() }));
  } catch (err) {
    console.error('[Labor] Batched job expenses failed:', err.message);
  }
}

// Batched version: `{ v0: visit(id:…) { … } v1: … }`. Returns visitId -> total (null = no
// per-visit line items). On error, falls back to whatever is cached for each visit.
const VISIT_LINEITEMS_BATCH = 15;
async function fetchVisitLineItemsTotals(visitIds) {
  const out = {};
  try {
    const body = visitIds.map((id, i) => `v${i}: visit(id: "${id}") { lineItems { nodes { totalPrice } } }`).join(' ');
    const data = await jobberQuery(`{ ${body} }`);
    visitIds.forEach((id, i) => {
      const nodes = data[`v${i}`]?.lineItems?.nodes || [];
      const total = nodes.length ? nodes.reduce((s, li) => s + (parseFloat(li.totalPrice) || 0), 0) : null;
      if (total !== null) visitLineItemsCache.set(id, { total, time: Date.now() });
      out[id] = total;
    });
  } catch (err) {
    console.error('[Labor] Batched line items failed:', err.message);
    for (const id of visitIds) out[id] = visitLineItemsCache.get(id)?.total ?? null;
  }
  return out;
}

async function fetchVisitLineItemsTotal(visitId) {
  const cached = visitLineItemsCache.get(visitId);
  if (cached && Date.now() - cached.time < VISIT_LINEITEMS_TTL) return cached.total;
  try {
    const data = await jobberQuery(`{ visit(id: "${visitId}") { lineItems { nodes { totalPrice } } } }`);
    const nodes = data.visit?.lineItems?.nodes || [];
    if (nodes.length === 0) return null; // no per-visit line items
    const total = nodes.reduce((s, li) => s + (parseFloat(li.totalPrice) || 0), 0);
    visitLineItemsCache.set(visitId, { total, time: Date.now() });
    return total;
  } catch (err) {
    if (cached) return cached.total;
    return null;
  }
}

// Thin HTTP wrapper. Real work in loadLaborGrouped() so cron + recurring-summary
// can call into it directly without going through HTTP.
async function handleLaborData(req, res) {
  const { start, end } = req.query;
  if (!start || !end) return res.status(400).json({ error: 'start and end required' });
  try {
    const data = await loadLaborGrouped({
      start, end,
      skipLineItems: req.query.skipLineItems === '1',
      skipJobExpenses: req.query.skipJobExpenses === '1',
      forceRefresh: req.query.refresh === '1',
    });
    return res.json(data);
  } catch (err) {
    if (err.code === 'THROTTLED') return res.status(429).json({ error: err.message, code: 'THROTTLED' });
    if (err.code === 'JOBBER_DISCONNECTED') return res.status(401).json({ error: err.message, code: 'JOBBER_DISCONNECTED' });
    return res.status(500).json({ error: err.message });
  }
}

async function loadLaborGrouped({ start, end, skipLineItems = true, skipJobExpenses = true, forceRefresh = false } = {}) {
  const cacheKey = `v6|${start}|${end}|${skipLineItems ? 'nopv' : 'full'}|${skipJobExpenses ? 'noje' : 'je'}`; // v2: one-off jobs split by hours; v3: billing type + schedules
  let cached = laborCache[cacheKey];
  if (!cached) cached = await loadPersistedLabor(cacheKey);
  if (cached && !forceRefresh && Date.now() - cached.time < LABOR_CACHE_TTL) {
    return cached.data;
  }

  let visits, timesheets, expenses;
  try {
    visits = await fetchVisits(start, end);
    await new Promise(r => setTimeout(r, 500));
    timesheets = await fetchTimesheets(start, end);
    await new Promise(r => setTimeout(r, 500));
    expenses = await fetchExpenses(start, end);
  } catch (err) {
    console.error('[Labor] Fetch error:', err.message);
    // Serve stale (up to 24h) if we have it — beats showing "rate limited" forever.
    if (cached && Date.now() - cached.time < LABOR_STALE_OK_TTL) {
      console.log(`[Labor] Serving stale cache (age ${Math.round((Date.now() - cached.time) / 60000)}m)`);
      return cached.data;
    }
    if (err.message?.includes('Throttled')) {
      throw Object.assign(new Error('Jobber needs a moment — tap refresh.'), { code: 'THROTTLED' });
    }
    if (err.code === 'JOBBER_DISCONNECTED') throw err;
    throw err;
  }

  const grouped = {};
  const cur = new Date(start + 'T00:00:00');
  const endDate = new Date(end + 'T00:00:00');
  while (cur <= endDate) { const ds = cur.toISOString().split('T')[0]; grouped[ds] = { visits: [], revenue: 0, expenses: { total: 0, items: [] }, labor: { totalHours: 0, totalCost: 0, byPerson: {} } }; cur.setDate(cur.getDate() + 1); }

  // ── Per-visit line item totals (the actual price for THAT visit) ──
  // Throttled separate fetch to avoid Jobber rate limiting.
  // Skipped when caller only needs job-level totals (saves N API calls).
  const visitLineItemTotals = {};
  if (!skipLineItems) {
    // One aliased query per batch of visits instead of one call each: a busy week has 30+
    // visits, and one-by-one ran past Vercel's 30s limit.
    const ids = visits.map((v) => v.id).filter(Boolean);
    const todo = [];
    for (const id of ids) {
      const c = visitLineItemsCache.get(id);
      if (c && Date.now() - c.time < VISIT_LINEITEMS_TTL) visitLineItemTotals[id] = c.total;
      else todo.push(id);
    }
    for (let i = 0; i < todo.length; i += VISIT_LINEITEMS_BATCH) {
      if (i > 0) await new Promise((r) => setTimeout(r, 350));
      Object.assign(visitLineItemTotals, await fetchVisitLineItemsTotals(todo.slice(i, i + VISIT_LINEITEMS_BATCH)));
    }
  }

  // ── Per-job expenses (catches expenses whose own date falls outside the window) ──
  // Skip when the caller just needs job-level totals — this loop makes 1 API call per unique
  // job, which is what most often hits Jobber's rate limit.
  if (!skipJobExpenses) {
    const uniqueJobIdsForExpenses = [...new Set(visits.map(v => v.job?.id).filter(Boolean))];
    const seenExpenseIds = new Set(expenses.map(e => e.id));
    // Same batching as line items: one call per job ran past Vercel's 30s limit.
    const todoJobs = uniqueJobIdsForExpenses.filter((id) => { const c = jobExpensesCache.get(id); return !(c && Date.now() - c.time < JOB_EXPENSES_TTL); });
    for (let i = 0; i < todoJobs.length; i += JOB_EXPENSES_BATCH) {
      if (i > 0) await new Promise((r) => setTimeout(r, 250));
      await fetchJobExpensesBatch(todoJobs.slice(i, i + JOB_EXPENSES_BATCH));
    }
    for (const jobId of uniqueJobIdsForExpenses) {
      const jobExps = jobExpensesCache.get(jobId)?.items || [];
      for (const e of jobExps) {
        if (seenExpenseIds.has(e.id)) continue;
        const expDate = (e.date || '').split('T')[0];
        let anchorDate = expDate && grouped[expDate] ? expDate : null;
        if (!anchorDate) {
          const visitDates = visits.filter(v => v.job?.id === jobId).map(v => (v.completedAt || v.startAt || '').split('T')[0]).filter(Boolean).sort();
          anchorDate = visitDates.find(d => grouped[d]) || null;
        }
        if (!anchorDate) continue;
        expenses.push({ ...e, date: anchorDate + 'T12:00:00', linkedJob: { id: jobId, jobNumber: visits.find(v => v.job?.id === jobId)?.job?.jobNumber || null } });
        seenExpenseIds.add(e.id);
      }
    }
  }

  // ── Collect all visits ──
  const allVisitRefs = []; // { dateStr, visitObj, jobId, rawTotal }
  for (const visit of visits) {
    const dateStr = (visit.completedAt || visit.startAt || '').split('T')[0];
    if (!dateStr || !grouped[dateStr]) continue;
    // Prefer the visit's own line items (today's actual price). Fall back to job.total.
    const visitLineTotal = visitLineItemTotals[visit.id];
    const rawTotal = (visitLineTotal !== null && visitLineTotal !== undefined)
      ? visitLineTotal
      : (parseFloat(visit.job?.total) || 0);
    const jobId = visit.job?.id || null;
    // Compute visit duration from start/end for proportional hour allocation
    let visitDuration = 0;
    if (visit.startAt && visit.endAt) {
      visitDuration = (new Date(visit.endAt) - new Date(visit.startAt)) / 3600000;
      if (visitDuration < 0) visitDuration = 0;
    }
    const visitObj = { id: visit.id, title: visit.title, completedAt: visit.completedAt, startAt: visit.startAt, endAt: visit.endAt, visitDuration, jobId, jobNumber: visit.job?.jobNumber, jobType: visit.job?.jobType || null, jobStatus: visit.job?.jobStatus || null, billing: billingOf(visit.job), jobTotal: rawTotal, visitTotal: rawTotal, client: visit.job?.client ? `${visit.job.client.firstName || ''} ${visit.job.client.lastName || ''}`.trim() : 'Unknown', labor: { totalHours: 0, totalCost: 0, byPerson: {} } };
    grouped[dateStr].visits.push(visitObj);
    allVisitRefs.push({ dateStr, visitObj, jobId, rawTotal });
  }

  // ── Day-level labor totals (for the scorecard) ──
  // Also track actual daily hours per jobId for expense calculation
  const actualDailyJobHours = {}; // `${dateStr}|${jobId}` -> hours
  for (const entry of timesheets) {
    const dateStr = (entry.startAt || '').split('T')[0];
    if (!dateStr || !grouped[dateStr]) continue;
    const hours = (entry.duration || 0) / 3600;
    const name = entry.user?.name?.full || 'Unknown';
    const rate = getPayRate(name, entry.labourRate || 0);
    const cost = hours * rate;
    const hasJob = !!entry.job?.id;
    const label = entry.label || '';
    const isUnknownJob = !hasJob && label.toLowerCase().includes('unknown');
    const timeType = (hasJob || isUnknownJob) ? 'job' : 'general';

    grouped[dateStr].labor.totalHours += hours;
    grouped[dateStr].labor.totalCost += cost;
    if (timeType === 'job') { grouped[dateStr].labor.jobHours = (grouped[dateStr].labor.jobHours || 0) + hours; grouped[dateStr].labor.jobCost = (grouped[dateStr].labor.jobCost || 0) + cost; }
    else { grouped[dateStr].labor.generalHours = (grouped[dateStr].labor.generalHours || 0) + hours; grouped[dateStr].labor.generalCost = (grouped[dateStr].labor.generalCost || 0) + cost;
      // Each general clock entry (drive, load, gas between jobs) — the payroll page shows them between the jobs.
      (grouped[dateStr].labor.generalEntries ||= []).push({ name, startAt: entry.startAt, endAt: entry.endAt || null, hours: Math.round(hours * 100) / 100, label }); }
    if (!grouped[dateStr].labor.byPerson[name]) grouped[dateStr].labor.byPerson[name] = { hours: 0, rate, cost: 0, jobHours: 0, jobCost: 0, generalHours: 0, generalCost: 0 };
    grouped[dateStr].labor.byPerson[name].hours += hours;
    grouped[dateStr].labor.byPerson[name].cost += cost;
    if (timeType === 'job') { grouped[dateStr].labor.byPerson[name].jobHours += hours; grouped[dateStr].labor.byPerson[name].jobCost += cost; }
    else { grouped[dateStr].labor.byPerson[name].generalHours += hours; grouped[dateStr].labor.byPerson[name].generalCost += cost; }
    if (rate > 0) grouped[dateStr].labor.byPerson[name].rate = rate;

    // Track actual daily hours per job
    if (hasJob) {
      const key = `${dateStr}|${entry.job.id}`;
      actualDailyJobHours[key] = (actualDailyJobHours[key] || 0) + hours;
    }
  }

  // ── In-range expenses (day-level totals) ──
  for (const exp of expenses) {
    const dateStr = (exp.date || '').split('T')[0];
    if (!dateStr || !grouped[dateStr]) continue;
    const amount = parseFloat(exp.total) || 0;
    grouped[dateStr].expenses.total += amount;
    grouped[dateStr].expenses.items.push({
      id: exp.id, title: exp.title, amount, description: exp.description || '',
      jobId: exp.linkedJob?.id || null, jobNumber: exp.linkedJob?.jobNumber || null,
      paidBy: exp.paidBy?.name?.full || null,
    });
  }

  // ── Group visits by jobId ──
  const visitsByJob = {};
  for (const ref of allVisitRefs) {
    if (!ref.jobId) continue;
    if (!visitsByJob[ref.jobId]) visitsByJob[ref.jobId] = [];
    visitsByJob[ref.jobId].push(ref);
  }

  // ── Find jobs that have timesheets in range but NO visits ──
  const timesheetJobIds = new Set();
  for (const entry of timesheets) {
    if (entry.job?.id) timesheetJobIds.add(entry.job.id);
  }
  // Add timesheet-only jobs to visitsByJob so they get processed
  for (const jobId of timesheetJobIds) {
    if (!visitsByJob[jobId]) {
      visitsByJob[jobId] = []; // empty — no visits, but has timesheets
    }
  }

  // ── Step 1: For jobs with visits in range, use existing data. Only fetch from Jobber for timesheet-only jobs. ──
  const jobVisitData = {};

  // Jobs that already have visits — use what we have, assume single-visit unless we detect otherwise
  for (const [jobId, refs] of Object.entries(visitsByJob)) {
    if (refs.length > 0) {
      jobVisitData[jobId] = {
        visitCount: refs.length,
        allVisitDates: refs.map(r => r.dateStr),
        jobTotal: refs[0].rawTotal,
        clientName: refs[0].visitObj.client,
        title: refs[0].visitObj.title,
        jobNumber: refs[0].visitObj.jobNumber,
      };
    }
  }

  // Jobs from timesheets only (no visits in range) — use placeholder instead of fetching
  const timesheetOnlyJobIds = Object.keys(visitsByJob).filter(id => visitsByJob[id].length === 0);
  for (const jobId of timesheetOnlyJobIds) {
    jobVisitData[jobId] = { visitCount: 1, allVisitDates: [], jobTotal: 0, clientName: 'Unknown', title: 'Timesheet-only', jobNumber: null };
  }

  // ── Step 2: For multi-visit jobs, find the widest date range needed ──
  let wideStart = start, wideEnd = end;
  for (const [jobId, info] of Object.entries(jobVisitData)) {
    const dates = info.allVisitDates;
    if (dates.length > 0) {
      if (dates[0] < wideStart) wideStart = dates[0];
      if (dates[dates.length - 1] > wideEnd) wideEnd = dates[dates.length - 1];
    }
  }

  // Use existing timesheets/expenses — no additional fetches
  let fullTimesheets = timesheets;
  let fullExpenses = expenses;

  // Index full timesheets and expenses by jobId
  const fullTsByJob = {};
  for (const t of fullTimesheets) {
    if (t.job?.id) {
      if (!fullTsByJob[t.job.id]) fullTsByJob[t.job.id] = [];
      fullTsByJob[t.job.id].push(t);
    }
  }
  const fullExpByJob = {};
  for (const e of fullExpenses) {
    const jid = e.linkedJob?.id;
    if (jid) {
      if (!fullExpByJob[jid]) fullExpByJob[jid] = [];
      fullExpByJob[jid].push(e);
    }
  }

  // ── Step 4: Distribute labor, revenue, and expenses to each day with work ──
  // For multi-visit jobs: create an entry for EVERY day that has timesheets,
  // not just days with a Jobber "visit". Revenue/expenses are proportional to hours.

  // Remove ALL Jobber visit placeholders — we recreate from timesheets per-day
  for (const date of Object.keys(grouped)) {
    grouped[date].visits = grouped[date].visits.filter(v => !v.jobId);
  }

  for (const [jobId, refs] of Object.entries(visitsByJob)) {
    const info = jobVisitData[jobId] || { visitCount: refs.length, allVisitDates: [], jobTotal: 0, clientName: 'Unknown', title: '', jobNumber: null };
    const jobTotal = refs.length > 0 ? refs[0].rawTotal : info.jobTotal;
    const clientName = refs.length > 0 ? refs[0].visitObj.client : info.clientName;
    const jobNumber = refs.length > 0 ? refs[0].visitObj.jobNumber : info.jobNumber;
    const title = refs.length > 0 ? refs[0].visitObj.title : info.title;
    const jobType = refs.length > 0 ? refs[0].visitObj.jobType : null;
    const jobStatus = refs.length > 0 ? refs[0].visitObj.jobStatus : null;
    const billing = refs.length > 0 ? refs[0].visitObj.billing : null;

    // Get all timesheets and expenses for this job
    const jobTs = fullTsByJob[jobId] || [];
    const jobExp = fullExpByJob[jobId] || [];
    const totalJobExpenses = jobExp.reduce((s, e) => s + (parseFloat(e.total) || 0), 0);

    // Group timesheets by date
    const hoursByDate = {};
    const costByDate = {};
    const personByDate = {};
    const earliestStartByDate = {};
    for (const t of jobTs) {
      const startRaw = t.startAt || '';
      const d = startRaw.split('T')[0];
      if (!d) continue;
      const hrs = (t.duration || 0) / 3600;
      const name = t.user?.name?.full || 'Unknown';
      const rate = getPayRate(name, t.labourRate || 0);
      const cost = hrs * rate;
      hoursByDate[d] = (hoursByDate[d] || 0) + hrs;
      costByDate[d] = (costByDate[d] || 0) + cost;
      if (!personByDate[d]) personByDate[d] = {};
      if (!personByDate[d][name]) personByDate[d][name] = { hours: 0, rate, cost: 0 };
      personByDate[d][name].hours += hrs;
      personByDate[d][name].cost += cost;
      if (rate > 0) personByDate[d][name].rate = rate;
      // Each person's clock-in/out on this job (the payroll page shows who was there when).
      const pp = personByDate[d][name];
      if (startRaw && (!pp.firstAt || startRaw < pp.firstAt)) pp.firstAt = startRaw;
      if (t.endAt && (!pp.lastAt || t.endAt > pp.lastAt)) pp.lastAt = t.endAt;
      if (!earliestStartByDate[d] || startRaw < earliestStartByDate[d]) earliestStartByDate[d] = startRaw;
    }

    const totalJobHours = Object.values(hoursByDate).reduce((s, h) => s + h, 0);

    // Create a visit entry for each in-range date that has hours.
    // Recurring jobs: every work day is its own visit at the full price.
    // One-off jobs: the price is split across the days by hours worked.
    // Trust Jobber's jobType; only guess (multiple days = recurring) when it's missing.
    const workDays = Object.keys(hoursByDate).length;
    const isRecurring = jobType ? jobType === 'RECURRING' : workDays > 1;

    for (const [dateStr, dayHours] of Object.entries(hoursByDate)) {
      if (!grouped[dateStr]) continue;
      const proportion = totalJobHours > 0 ? dayHours / totalJobHours : 0;
      const visitRevenue = isRecurring ? jobTotal : jobTotal * proportion;
      const visitExpenses = isRecurring ? totalJobExpenses / workDays : totalJobExpenses * proportion;

      grouped[dateStr].visits.push({
        id: `${jobId}-${dateStr}`,
        title,
        completedAt: dateStr,
        startAt: earliestStartByDate[dateStr] || null,
        jobId,
        jobNumber,
        jobType,
        jobStatus,
        billing,
        client: clientName,
        jobTotal: visitRevenue,
        rawJobTotal: jobTotal,
        totalJobHours,
        totalJobExpenses,
        actualDailyHours: dayHours,
        jobExpenses: visitExpenses,
        labor: {
          totalHours: dayHours,
          totalCost: costByDate[dateStr] || 0,
          byPerson: personByDate[dateStr] || {},
        },
      });
      grouped[dateStr].revenue += visitRevenue;
    }
  }

  // Add revenue for visits without a jobId
  for (const ref of allVisitRefs) {
    if (!ref.jobId) grouped[ref.dateStr].revenue += ref.rawTotal;
  }

  // Attach actual daily hours to each visit for expense calculation
  for (const ref of allVisitRefs) {
    if (ref.jobId) {
      const key = `${ref.dateStr}|${ref.jobId}`;
      ref.visitObj.actualDailyHours = actualDailyJobHours[key] || 0;
    }
  }

  const r2 = v => Math.round(v * 100) / 100;
  for (const date of Object.keys(grouped)) {
    grouped[date].revenue = r2(grouped[date].revenue);
    grouped[date].expenses.total = r2(grouped[date].expenses.total);
    grouped[date].labor.totalHours = r2(grouped[date].labor.totalHours);
    grouped[date].labor.totalCost = r2(grouped[date].labor.totalCost);
    grouped[date].labor.jobHours = r2(grouped[date].labor.jobHours || 0);
    grouped[date].labor.jobCost = r2(grouped[date].labor.jobCost || 0);
    grouped[date].labor.generalHours = r2(grouped[date].labor.generalHours || 0);
    grouped[date].labor.generalCost = r2(grouped[date].labor.generalCost || 0);
    for (const n of Object.keys(grouped[date].labor.byPerson)) {
      const p = grouped[date].labor.byPerson[n];
      p.hours = r2(p.hours); p.cost = r2(p.cost);
      p.jobHours = r2(p.jobHours || 0); p.jobCost = r2(p.jobCost || 0);
      p.generalHours = r2(p.generalHours || 0); p.generalCost = r2(p.generalCost || 0);
    }
    for (const v of grouped[date].visits) {
      v.labor.totalHours = r2(v.labor.totalHours);
      v.labor.totalCost = r2(v.labor.totalCost);
      for (const n of Object.keys(v.labor.byPerson)) {
        const p = v.labor.byPerson[n];
        p.hours = r2(p.hours); p.cost = r2(p.cost);
      }
    }
  }
  laborCache[cacheKey] = { data: grouped, time: Date.now() };
  persistLabor(cacheKey, laborCache[cacheKey]).catch(() => {}); // fire-and-forget
  return grouped;
}

// Aggregate the per-day grouped labor data into per-jobId totals + Labor %,
// plus a per-visit breakdown for the drill-down view.
// Used by the cron + recurring-summary endpoint.
function buildLaborAggregates(grouped) {
  const byJob = {};
  const r2 = (n) => Math.round((n || 0) * 100) / 100;
  for (const [date, day] of Object.entries(grouped || {})) {
    for (const v of (day.visits || [])) {
      if (!v.jobId) continue;
      if (!byJob[v.jobId]) byJob[v.jobId] = { rev: 0, labor: 0, hours: 0, visits: [] };
      const visitRev = (v.rawJobTotal ?? v.jobTotal) || 0;
      const visitLabor = v.labor?.totalCost || 0;
      const visitHours = v.labor?.totalHours || 0;
      byJob[v.jobId].rev += visitRev;
      byJob[v.jobId].labor += visitLabor;
      byJob[v.jobId].hours += visitHours;
      byJob[v.jobId].visits.push({
        date,
        rev: r2(visitRev),
        labor: r2(visitLabor),
        hours: r2(visitHours),
        laborPct: visitRev > 0 ? Math.round((visitLabor / visitRev) * 100) / 1 : null,
        byPerson: Object.entries(v.labor?.byPerson || {})
          .map(([name, p]) => ({ name, hours: r2(p.hours), cost: r2(p.cost) }))
          .sort((a, b) => b.hours - a.hours),
      });
    }
  }
  for (const id in byJob) {
    const m = byJob[id];
    m.laborPct = m.rev > 0 ? (m.labor / m.rev) * 100 : null;
    m.rev = r2(m.rev);
    m.labor = r2(m.labor);
    m.hours = r2(m.hours);
    m.visits.sort((a, b) => b.date.localeCompare(a.date)); // newest first
  }
  return byJob;
}

// Refresh the rolling-90-day labor aggregates. Called by the cron so the
// Recurring Clients page reads precomputed data instantly.
export async function refreshLaborAggregates(supabase, sinceDays = 90) {
  const today = new Date().toISOString().slice(0, 10);
  const start = new Date(Date.now() - sinceDays * 86400000).toISOString().slice(0, 10);
  const grouped = await loadLaborGrouped({ start, end: today, skipLineItems: true, skipJobExpenses: true });
  const byJob = buildLaborAggregates(grouped);
  // app_state has a NOT NULL org_id; reuse whichever one this hub is using.
  const { data: existing } = await supabase.from('app_state')
    .select('org_id').eq('key', 'labor-aggregates').maybeSingle();
  let orgId = existing?.org_id;
  if (!orgId) {
    const { data: any } = await supabase.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
    orgId = any?.org_id;
  }
  const payload = {
    key: 'labor-aggregates',
    value: { byJob, window: { start, end: today, sinceDays }, updatedAt: new Date().toISOString() },
    updated_at: new Date().toISOString(),
  };
  if (orgId) payload.org_id = orgId;
  const { error: upsertErr } = await supabase.from('app_state').upsert(payload, { onConflict: 'key' });
  if (upsertErr) throw new Error(`labor-aggregates upsert: ${upsertErr.message}`);
  return { jobs: Object.keys(byJob).length, window: { start, end: today } };
}

// ── YTD Revenue from Completed Visits ──

async function handleYTDRevenue(req, res) {
  const year = new Date().getFullYear();
  const start = `${year}-01-01`;
  const today = new Date().toISOString().split('T')[0];
  const visits = await fetchVisits(start, today);

  // Count each job only once — use the first completed visit date for the month
  const jobsSeen = {}; // jobId -> { total, month }
  for (const v of visits) {
    const jobId = v.job?.id;
    if (!jobId || jobsSeen[jobId]) continue;
    const amt = parseFloat(v.job?.total) || 0;
    const date = (v.completedAt || v.startAt || '').split('T')[0];
    const month = date.slice(0, 7);
    jobsSeen[jobId] = { total: amt, month };
  }

  let total = 0;
  const byMonth = {};
  for (const { total: amt, month } of Object.values(jobsSeen)) {
    total += amt;
    byMonth[month] = (byMonth[month] || 0) + amt;
  }
  return res.json({ ytdRevenue: Math.round(total * 100) / 100, jobCount: Object.keys(jobsSeen).length, byMonth });
}

// ── Live Crew Status (who's clocked in right now) ──

// Lightweight read-only today's visits for the Schedule tab.
// Cached per-day for 60s so the schedule can poll without hammering Jobber.
const todayVisitsCache = new Map(); // date -> { data, time }
const TODAY_VISITS_TTL = 60 * 1000;

// Open quotes / new requests — daily-focus overlays for the Plan panel.
// Cached for 2 min since these change far less often than visits.
let openQuotesCache = null; // { data, time }
let newRequestsCache = null;
let requestsHistoryCache = null;
let quotesHistoryCache = null;
let bookedHistoryCache = null;
const OPEN_QUOTES_TTL = 2 * 60 * 1000;
const NEW_REQUESTS_TTL = 2 * 60 * 1000;
const REQUESTS_HISTORY_TTL = 5 * 60 * 1000;
const QUOTES_HISTORY_TTL = 5 * 60 * 1000;
const BOOKED_HISTORY_TTL = 5 * 60 * 1000;

// Christmas-lights quotes in Jobber (any status): title or a line item mentions
// lights / Christmas / C9. Cached 10 min so it doesn't eat the API budget.
let lightsQuotesCache = null; // { data, time }
const LIGHTS_QUOTES_TTL = 2 * 60 * 1000;
const LIGHTS_RE = /\b(lights?|lites?|lighting)\b|christmas|holiday|\bc9\b/i;
async function handleLightsQuotes(req, res) {
  if (lightsQuotesCache && Date.now() - lightsQuotesCache.time < LIGHTS_QUOTES_TTL && !req.query.fresh) {
    return res.json({ quotes: lightsQuotesCache.data, cached: true });
  }
  // Older copy? Answer with it now and refresh in the background, so the page is instant.
  if (lightsQuotesCache && !req.query.fresh && !req.query._bg) {
    res.json({ quotes: lightsQuotesCache.data, cached: true, refreshing: true });
    handleLightsQuotes({ query: { _bg: 1 } }, { json: () => {}, status: () => ({ json: () => {} }) }).catch(() => {});
    return undefined;
  }
  try {
    const data = await jobberQuery(`{
      quotes(first: 100) {
        nodes {
          id quoteNumber quoteStatus title
          amounts { total subtotal }
          createdAt updatedAt sentAt
          client { id firstName lastName companyName }
          lineItems(first: 15) { nodes { name totalPrice } }
        }
      }
    }`);
    const quotes = (data.quotes?.nodes || [])
      .filter((q) => LIGHTS_RE.test(q.title || '') || (q.lineItems?.nodes || []).some((li) => LIGHTS_RE.test(li.name || '')))
      .map((q) => ({
        id: q.id,
        quoteNumber: q.quoteNumber,
        title: q.title || '',
        status: String(q.quoteStatus || '').toLowerCase(),
        total: q.amounts?.total || 0,
        sentAt: q.sentAt,
        createdAt: q.createdAt,
        updatedAt: q.updatedAt,
        // person's name first; business name only when there's no person
        clientName: `${q.client?.firstName || ''} ${q.client?.lastName || ''}`.trim() || q.client?.companyName || 'Unknown',
        companyName: q.client?.companyName || '',
        clientId: q.client?.id || null,
        // Multi-year plan: the "Holiday Display - N Season term" line item (1 when there's none)
        years: (() => { const m = (q.lineItems?.nodes || []).map((li) => /(\d)\s*-?\s*(?:season|year|yr)/i.exec(li.name || '')).find(Boolean); return m ? Number(m[1]) : 1; })(),
        // Roofline vs add-ons (wreaths, bushes, trees…), after the quote's discount — so $/ft can use roofline only.
        ...(() => {
          const items = (q.lineItems?.nodes || []).map((li) => ({ name: li.name || '', p: Number(li.totalPrice) || 0 }));
          const tot = Number(q.amounts?.total) || 0;
          const pos = items.filter((li) => li.p > 0);
          const roofRaw = pos.filter((li) => /roof|eave|peak|ridge|fascia|outline/i.test(li.name)).reduce((t, li) => t + li.p, 0);
          const allPos = pos.reduce((t, li) => t + li.p, 0);
          // One package line (e.g. "Holiday Display - 3 Season term" = whole job) → it's all roofline.
          if (!roofRaw || !allPos) return { roof: tot, addons: 0 };
          // Discounts / special offers spread across everything, so take roofline's share of the final total.
          const roof = Math.round(tot * (roofRaw / allPos) * 100) / 100;
          return { roof, addons: Math.max(0, Math.round((tot - roof) * 100) / 100) };
        })(),
      }))
      .sort((a, b) => new Date(b.sentAt || b.createdAt || 0) - new Date(a.sentAt || a.createdAt || 0));
    lightsQuotesCache = { data: quotes, time: Date.now() };
    return res.json({ quotes, cached: false });
  } catch (err) {
    console.error('[lights-quotes]', err.message);
    if (lightsQuotesCache) return res.json({ quotes: lightsQuotesCache.data, cached: true, stale: true, error: err.message });
    return res.status(err.code === 'JOBBER_DISCONNECTED' ? 401 : 500).json({ error: err.message });
  }
}

// Lights money: every lights job this season with install status + what's been paid/owed.
// Jobber only flags a job once ALL visits are done (takedown is in January), so this checks the install visit itself.
let lightsMoneyCache = null; // { data, time }
async function handleLightsMoney(req, res) {
  if (lightsMoneyCache && Date.now() - lightsMoneyCache.time < 2 * 60 * 1000 && !req.query.fresh) return res.json({ jobs: lightsMoneyCache.data, cached: true });
  try {
    const all = []; let after = null;
    for (let page = 0; page < 4; page += 1) {
      const d = await jobberQuery(`query($after: String) { jobs(first: 50, after: $after, sort: [{ key: CREATED_AT, direction: DESCENDING }]) { nodes {
        id jobNumber title jobStatus total createdAt jobberWebUri
        client { id name }
        quote { quoteNumber amounts { total depositAmount } }
        invoices(first: 5) { nodes { id invoiceNumber invoiceStatus issuedDate dueDate jobberWebUri amounts { total invoiceBalance paymentsTotal depositAmount } } }
        visits(first: 6) { nodes { startAt isComplete completedAt } }
      } pageInfo { hasNextPage endCursor } } }`, { after });
      const nodes = d.jobs?.nodes || [];
      all.push(...nodes);
      const old = nodes.some((j) => new Date(j.createdAt) < new Date(Date.now() - 200 * 864e5));
      if (!d.jobs?.pageInfo?.hasNextPage || old) break;
      after = d.jobs.pageInfo.endCursor;
    }
    const jobs = all.filter((j) => LIGHTS_RE.test(j.title || '') && new Date(j.createdAt) > new Date(Date.now() - 200 * 864e5)).map((j) => {
      const visits = (j.visits?.nodes || []).sort((a, b) => new Date(a.startAt) - new Date(b.startAt));
      const install = visits[0] || null;
      const invs = (j.invoices?.nodes || []).filter((i) => !/draft|bad_debt/i.test(i.invoiceStatus || ''));
      const invoiced = invs.reduce((t, i) => t + (Number(i.amounts?.total) || 0), 0);
      const balance = invs.reduce((t, i) => t + (Number(i.amounts?.invoiceBalance) || 0), 0);
      const paid = invs.reduce((t, i) => t + (Number(i.amounts?.paymentsTotal) || 0) + (Number(i.amounts?.depositAmount) || 0), 0);
      const total = Number(j.total) || Number(j.quote?.amounts?.total) || 0;
      const installed = !!install?.isComplete;
      const status = !installed ? 'upcoming' : !invs.length ? 'not-invoiced' : balance > 0.5 ? 'owed' : 'paid';
      return {
        id: j.id, number: j.jobNumber, title: j.title, client: j.client?.name || '', url: j.jobberWebUri,
        total, deposit: Number(j.quote?.amounts?.depositAmount) || 0, installAt: install?.startAt || null, installed,
        invoiced, paid: Math.round(paid * 100) / 100, balance: Math.round(balance * 100) / 100, status,
        invoices: invs.map((i) => ({ number: i.invoiceNumber, status: i.invoiceStatus, due: i.dueDate, url: i.jobberWebUri, balance: Number(i.amounts?.invoiceBalance) || 0 })),
      };
    }).sort((a, b) => new Date(a.installAt || 0) - new Date(b.installAt || 0));
    lightsMoneyCache = { data: jobs, time: Date.now() };
    return res.json({ jobs });
  } catch (err) {
    if (lightsMoneyCache) return res.json({ jobs: lightsMoneyCache.data, cached: true, stale: true, error: err.message });
    return res.status(err.code === 'JOBBER_DISCONNECTED' ? 401 : 500).json({ error: err.message });
  }
}

// Recent jobs with their first visit date — light enough not to get throttled.
// The Lights dashboard decides which are lights jobs (title or client of a lights quote).
let recentJobsCache = null; // { data, time }
async function handleRecentJobs(req, res) {
  if (recentJobsCache && Date.now() - recentJobsCache.time < 2 * 60 * 1000 && !req.query.fresh) {
    return res.json({ jobs: recentJobsCache.data, cached: true });
  }
  // Older copy? Answer with it now and refresh in the background, so the page is instant.
  if (recentJobsCache && !req.query.fresh && !req.query._bg) {
    res.json({ jobs: recentJobsCache.data, cached: true, refreshing: true });
    handleRecentJobs({ query: { _bg: 1 } }, { json: () => {}, status: () => ({ json: () => {} }) }).catch(() => {});
    return undefined;
  }
  try {
    const data = await jobberQuery(`{
      jobs(first: 40, sort: [{key: CREATED_AT, direction: DESCENDING}]) {
        nodes {
          id jobNumber title jobStatus createdAt total
          client { id firstName lastName companyName }
          visits(first: 8) { nodes { id title startAt completedAt } }
        }
      }
    }`);
    const jobs = (data.jobs?.nodes || []).map((j) => ({
      // Every visit (install, takedown, …) with its title and date; unscheduled = no startAt.
      visits: (j.visits?.nodes || []).map((v) => ({ id: v.id, title: v.title || '', startAt: v.startAt || null, done: !!v.completedAt }))
        .sort((a, b) => (a.startAt ? new Date(a.startAt) : Infinity) - (b.startAt ? new Date(b.startAt) : Infinity)),
      id: j.id,
      jobNumber: j.jobNumber,
      title: j.title || '',
      status: String(j.jobStatus || '').toLowerCase(),
      total: j.total || 0,
      createdAt: j.createdAt,
      clientId: j.client?.id || null,
      clientName: `${j.client?.firstName || ''} ${j.client?.lastName || ''}`.trim() || j.client?.companyName || 'Unknown',
      visitAt: j.visits?.nodes?.[0]?.startAt || null,
      visitDone: !!j.visits?.nodes?.[0]?.completedAt,
    }));
    recentJobsCache = { data: jobs, time: Date.now() };
    return res.json({ jobs, cached: false });
  } catch (err) {
    console.error('[recent-jobs]', err.message);
    if (recentJobsCache) return res.json({ jobs: recentJobsCache.data, cached: true, stale: true, error: err.message });
    return res.status(500).json({ error: err.message });
  }
}

async function handleOpenQuotes(req, res) {
  if (openQuotesCache && Date.now() - openQuotesCache.time < OPEN_QUOTES_TTL) {
    return res.json({ quotes: openQuotesCache.data, cached: true });
  }
  try {
    // Fetch the most recent 50 quotes; filter open ones in JS.
    // Open = needs your attention: draft, awaiting_response, or sent-but-not-acted-on.
    const data = await jobberQuery(`{
      quotes(first: 50) {
        nodes {
          id quoteNumber quoteStatus
          amounts { total }
          updatedAt sentAt
          client { firstName lastName companyName }
        }
      }
    }`);
    const OPEN = new Set(['draft', 'awaiting_response']);
    const quotes = (data.quotes?.nodes || [])
      .filter((q) => OPEN.has((q.quoteStatus || '').toLowerCase()))
      .map((q) => ({
        id: q.id,
        quoteNumber: q.quoteNumber,
        status: q.quoteStatus,
        total: q.amounts?.total || 0,
        sentAt: q.sentAt,
        updatedAt: q.updatedAt,
        clientName: q.client?.companyName || `${q.client?.firstName || ''} ${q.client?.lastName || ''}`.trim() || 'Unknown',
      }))
      .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    openQuotesCache = { data: quotes, time: Date.now() };
    return res.json({ quotes, cached: false });
  } catch (err) {
    console.error('[open-quotes]', err.message);
    if (openQuotesCache) return res.json({ quotes: openQuotesCache.data, cached: true, stale: true });
    if (err.code === 'JOBBER_DISCONNECTED') return res.status(401).json({ error: err.message, code: 'JOBBER_DISCONNECTED' });
    return res.status(500).json({ error: err.message });
  }
}

// Christmas-lights requests in Jobber: title mentions "lights". Includes the
// assessment visit so the dashboard can show what's on the schedule.
let lightsRequestsCache = null; // { data, time }
async function handleLightsRequests(req, res) {
  if (lightsRequestsCache && Date.now() - lightsRequestsCache.time < 2 * 60 * 1000 && !req.query.fresh) {
    return res.json({ requests: lightsRequestsCache.data, cached: true });
  }
  // Older copy? Answer with it now and refresh in the background, so the page is instant.
  if (lightsRequestsCache && !req.query.fresh && !req.query._bg) {
    res.json({ requests: lightsRequestsCache.data, cached: true, refreshing: true });
    handleLightsRequests({ query: { _bg: 1 } }, { json: () => {}, status: () => ({ json: () => {} }) }).catch(() => {});
    return undefined;
  }
  try {
    const data = await jobberQuery(`{
      requests(first: 100) {
        nodes {
          id title requestStatus createdAt
          client { id firstName lastName companyName phones { number } emails { address } }
          property { address { street city } }
          assessment { startAt endAt completedAt }
        }
      }
    }`);
    const requests = (data.requests?.nodes || [])
      .filter((r) => /\b(lights?|lites?|lighting)\b/i.test(r.title || ''))
      .map((r) => ({
        id: r.id,
        title: r.title || '',
        status: String(r.requestStatus || '').toLowerCase(),
        createdAt: r.createdAt,
        clientName: `${r.client?.firstName || ''} ${r.client?.lastName || ''}`.trim() || r.client?.companyName || 'Unknown',
        clientId: r.client?.id || null,
        phone: r.client?.phones?.[0]?.number || '',
        email: r.client?.emails?.[0]?.address || '',
        street: r.property?.address?.street || '',
        city: r.property?.address?.city || '',
        address: [r.property?.address?.street, r.property?.address?.city].filter(Boolean).join(', '),
        assessmentAt: r.assessment?.startAt || null,
        assessmentDone: !!r.assessment?.completedAt,
      }))
      .sort((a, b) => new Date(a.assessmentAt || '2999-01-01') - new Date(b.assessmentAt || '2999-01-01'));
    lightsRequestsCache = { data: requests, time: Date.now() };
    return res.json({ requests, cached: false });
  } catch (err) {
    console.error('[lights-requests]', err.message);
    if (lightsRequestsCache) return res.json({ requests: lightsRequestsCache.data, cached: true, stale: true, error: err.message });
    return res.status(err.code === 'JOBBER_DISCONNECTED' ? 401 : 500).json({ error: err.message });
  }
}

async function handleNewRequests(req, res) {
  if (newRequestsCache && Date.now() - newRequestsCache.time < NEW_REQUESTS_TTL) {
    return res.json({ requests: newRequestsCache.data, cached: true });
  }
  try {
    const data = await jobberQuery(`{
      requests(first: 50) {
        nodes {
          id requestStatus source createdAt
          client { firstName lastName companyName }
        }
      }
    }`);
    const OPEN = new Set(['new', 'today', 'upcoming']);
    const requests = (data.requests?.nodes || [])
      .filter((r) => OPEN.has((r.requestStatus || '').toLowerCase()))
      .map((r) => ({
        id: r.id,
        status: r.requestStatus,
        source: r.source,
        createdAt: r.createdAt,
        clientName: r.client?.companyName || `${r.client?.firstName || ''} ${r.client?.lastName || ''}`.trim() || 'Unknown',
      }))
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    newRequestsCache = { data: requests, time: Date.now() };
    return res.json({ requests, cached: false });
  } catch (err) {
    console.error('[new-requests]', err.message);
    if (newRequestsCache) return res.json({ requests: newRequestsCache.data, cached: true, stale: true });
    if (err.code === 'JOBBER_DISCONNECTED') return res.status(401).json({ error: err.message, code: 'JOBBER_DISCONNECTED' });
    return res.status(500).json({ error: err.message });
  }
}

// 12-week weekly histogram of requests created. Used by the Home page Requests card.
async function handleRequestsHistory(req, res) {
  if (requestsHistoryCache && Date.now() - requestsHistoryCache.time < REQUESTS_HISTORY_TTL) {
    return res.json({ ...requestsHistoryCache.data, cached: true });
  }
  try {
    // Paginate up to ~300 most-recent requests; 12 weeks at ~25/wk max is plenty.
    const all = [];
    let cursor = null;
    for (let i = 0; i < 6; i++) {
      const after = cursor ? `, after: "${cursor}"` : '';
      const data = await jobberQuery(`{
        requests(first: 50${after}) {
          nodes {
            id createdAt requestStatus source title
            client { firstName lastName companyName }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`);
      const nodes = data.requests?.nodes || [];
      all.push(...nodes);
      const pi = data.requests?.pageInfo;
      if (!pi?.hasNextPage) break;
      cursor = pi.endCursor;
    }

    // Bucket into the last 12 ISO weeks (Mon-anchored), oldest → newest.
    const now = new Date();
    const startOfThisWeek = new Date(now);
    const day = startOfThisWeek.getDay(); // 0=Sun
    const diffToMon = (day === 0 ? -6 : 1 - day);
    startOfThisWeek.setHours(0, 0, 0, 0);
    startOfThisWeek.setDate(startOfThisWeek.getDate() + diffToMon);

    const weeks = [];
    for (let i = 11; i >= 0; i--) {
      const start = new Date(startOfThisWeek);
      start.setDate(start.getDate() - i * 7);
      const end = new Date(start);
      end.setDate(end.getDate() + 7);
      weeks.push({ start, end, count: 0, items: [], label: `${start.getMonth() + 1}/${start.getDate()}` });
    }

    for (const r of all) {
      if (!r.createdAt) continue;
      const t = new Date(r.createdAt);
      const clientName = r.client?.companyName
        || [r.client?.firstName, r.client?.lastName].filter(Boolean).join(' ')
        || 'Unknown';
      for (const w of weeks) {
        if (t >= w.start && t < w.end) {
          w.count++;
          w.items.push({ id: r.id, label: clientName, sub: r.title || r.requestStatus, when: r.createdAt });
          break;
        }
      }
    }

    const payload = {
      weeks: weeks.map((w) => ({ label: w.label, start: w.start.toISOString(), count: w.count, items: w.items })),
      thisWeek: weeks[weeks.length - 1].count,
      lastWeek: weeks[weeks.length - 2]?.count || 0,
      total12w: weeks.reduce((s, w) => s + w.count, 0),
    };
    requestsHistoryCache = { data: payload, time: Date.now() };
    return res.json({ ...payload, cached: false });
  } catch (err) {
    console.error('[requests-history]', err.message);
    if (requestsHistoryCache) return res.json({ ...requestsHistoryCache.data, cached: true, stale: true });
    if (err.code === 'JOBBER_DISCONNECTED') return res.status(401).json({ error: err.message, code: 'JOBBER_DISCONNECTED' });
    return res.status(500).json({ error: err.message });
  }
}

// 12-week histogram of quotes sent (and their total $).
async function handleQuotesHistory(req, res) {
  if (quotesHistoryCache && Date.now() - quotesHistoryCache.time < QUOTES_HISTORY_TTL) {
    return res.json({ ...quotesHistoryCache.data, cached: true });
  }
  try {
    const all = [];
    let cursor = null;
    for (let i = 0; i < 8; i++) {
      const after = cursor ? `, after: "${cursor}"` : '';
      const data = await jobberQuery(`{
        quotes(first: 50${after}) {
          nodes {
            id createdAt sentAt quoteStatus quoteNumber amounts { total }
            client { firstName lastName companyName }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`);
      const nodes = data.quotes?.nodes || [];
      all.push(...nodes);
      const pi = data.quotes?.pageInfo;
      if (!pi?.hasNextPage) break;
      cursor = pi.endCursor;
    }

    const now = new Date();
    const startOfThisWeek = new Date(now);
    const day = startOfThisWeek.getDay();
    const diffToMon = (day === 0 ? -6 : 1 - day);
    startOfThisWeek.setHours(0, 0, 0, 0);
    startOfThisWeek.setDate(startOfThisWeek.getDate() + diffToMon);

    const weeks = [];
    for (let i = 11; i >= 0; i--) {
      const start = new Date(startOfThisWeek);
      start.setDate(start.getDate() - i * 7);
      const end = new Date(start);
      end.setDate(end.getDate() + 7);
      weeks.push({ start, end, count: 0, amount: 0, items: [], label: `${start.getMonth() + 1}/${start.getDate()}` });
    }

    for (const q of all) {
      const ts = q.sentAt || q.createdAt;
      if (!ts) continue;
      const t = new Date(ts);
      const amt = Number(q.amounts?.total || 0);
      const clientName = q.client?.companyName
        || [q.client?.firstName, q.client?.lastName].filter(Boolean).join(' ')
        || 'Unknown';
      for (const w of weeks) {
        if (t >= w.start && t < w.end) {
          w.count++;
          w.amount += amt;
          w.items.push({ id: q.id, label: clientName, sub: q.quoteNumber ? `#${q.quoteNumber} · ${q.quoteStatus || ''}` : (q.quoteStatus || ''), amount: amt, when: ts });
          break;
        }
      }
    }

    const payload = {
      weeks: weeks.map((w) => ({ label: w.label, start: w.start.toISOString(), count: w.count, amount: Math.round(w.amount), items: w.items })),
      thisWeek: weeks[weeks.length - 1].count,
      lastWeek: weeks[weeks.length - 2]?.count || 0,
      thisWeekAmount: Math.round(weeks[weeks.length - 1].amount),
      total12w: weeks.reduce((s, w) => s + w.count, 0),
      total12wAmount: Math.round(weeks.reduce((s, w) => s + w.amount, 0)),
    };
    quotesHistoryCache = { data: payload, time: Date.now() };
    return res.json({ ...payload, cached: false });
  } catch (err) {
    console.error('[quotes-history]', err.message);
    if (quotesHistoryCache) return res.json({ ...quotesHistoryCache.data, cached: true, stale: true });
    if (err.code === 'JOBBER_DISCONNECTED') return res.status(401).json({ error: err.message, code: 'JOBBER_DISCONNECTED' });
    return res.status(500).json({ error: err.message });
  }
}

// 12-week histogram of recurring jobs booked (by start_date) — the "won deals" step of the funnel.
async function handleBookedHistory(req, res) {
  if (bookedHistoryCache && Date.now() - bookedHistoryCache.time < BOOKED_HISTORY_TTL) {
    return res.json({ ...bookedHistoryCache.data, cached: true });
  }
  try {
    const supabase = getSupabaseAdmin();
    const now = new Date();
    const startOfThisWeek = new Date(now);
    const day = startOfThisWeek.getDay();
    const diffToMon = (day === 0 ? -6 : 1 - day);
    startOfThisWeek.setHours(0, 0, 0, 0);
    startOfThisWeek.setDate(startOfThisWeek.getDate() + diffToMon);
    const earliest = new Date(startOfThisWeek);
    earliest.setDate(earliest.getDate() - 11 * 7);

    // Pull EVERY recurring job ever (all statuses) so we can find each contact's
    // first-ever recurring activity. A contact only counts as "new recurring"
    // in a given week if their earliest recurring job (by created_at) was
    // created in that week. start_date is irrelevant.
    const { data: jobs, error } = await supabase
      .from('hub_jobs')
      .select('id, contact_id, created_at, total_amount, title, type, status, contacts:contact_id ( name )')
      .eq('type', 'recurring');
    if (error) throw new Error(error.message);

    const firstByContact = new Map();
    for (const j of jobs || []) {
      if (!j.contact_id || !j.created_at) continue;
      const existing = firstByContact.get(j.contact_id);
      if (!existing || j.created_at < existing.created_at) {
        firstByContact.set(j.contact_id, {
          contact_id: j.contact_id,
          created_at: j.created_at,
          amount: Number(j.total_amount || 0),
          title: j.title,
          name: j.contacts?.name || 'Unknown',
        });
      }
    }

    const weeks = [];
    for (let i = 11; i >= 0; i--) {
      const start = new Date(startOfThisWeek);
      start.setDate(start.getDate() - i * 7);
      const end = new Date(start);
      end.setDate(end.getDate() + 7);
      weeks.push({ start, end, count: 0, amount: 0, items: [], label: `${start.getMonth() + 1}/${start.getDate()}` });
    }
    for (const rec of firstByContact.values()) {
      const t = new Date(rec.created_at);
      for (const w of weeks) {
        if (t >= w.start && t < w.end) {
          w.count++;
          w.amount += rec.amount;
          w.items.push({ id: rec.contact_id, label: rec.name, sub: rec.title || '', amount: rec.amount, when: rec.created_at });
          break;
        }
      }
    }

    const payload = {
      weeks: weeks.map((w) => ({ label: w.label, start: w.start.toISOString(), count: w.count, amount: Math.round(w.amount), items: w.items })),
      thisWeek: weeks[weeks.length - 1].count,
      lastWeek: weeks[weeks.length - 2]?.count || 0,
      total12w: weeks.reduce((s, w) => s + w.count, 0),
      total12wAmount: Math.round(weeks.reduce((s, w) => s + w.amount, 0)),
    };
    bookedHistoryCache = { data: payload, time: Date.now() };
    return res.json({ ...payload, cached: false });
  } catch (err) {
    console.error('[booked-history]', err.message);
    if (bookedHistoryCache) return res.json({ ...bookedHistoryCache.data, cached: true, stale: true });
    return res.status(500).json({ error: err.message });
  }
}

async function handleTodayVisits(req, res) {
  const today = req.query.date || new Date().toISOString().split('T')[0];
  const cached = todayVisitsCache.get(today);
  if (cached && Date.now() - cached.time < TODAY_VISITS_TTL) {
    return res.json({ visits: cached.data, cached: true });
  }
  try {
    const startISO = new Date(today + 'T00:00:00').toISOString();
    const endPlusOne = new Date(today + 'T00:00:00');
    endPlusOne.setDate(endPlusOne.getDate() + 1);
    const endISO = endPlusOne.toISOString();
    // Cost-conscious: dropped property{address} and job.client (2-3x cost each).
    // Kept assignedUsers since the planner needs "who's it assigned to".
    const data = await jobberQuery(`{
      visits(first: 25, filter: { startAt: { after: "${startISO}", before: "${endISO}" } }) {
        nodes {
          id title startAt endAt completedAt
          job { id jobNumber }
          assignedUsers { nodes { id name { full } } }
        }
      }
    }`);
    // Local-date guard: Jobber's filter on startAt is inclusive of the upper bound,
    // so a visit at *exactly* tomorrow 00:00 local can leak into today. Re-check
    // each result's local date matches the requested day, and dedupe by id.
    const seen = new Set();
    const visits = (data.visits?.nodes || []).filter((v) => {
      if (!v.startAt) return false;
      if (seen.has(v.id)) return false;
      seen.add(v.id);
      const dt = new Date(v.startAt);
      const localISO = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      return localISO === today;
    }).map((v) => ({
      id: v.id,
      title: v.title || '',
      startAt: v.startAt,
      endAt: v.endAt,
      completedAt: v.completedAt,
      jobNumber: v.job?.jobNumber || null,
      jobType: null,
      jobStatus: null,
      clientName: v.title || 'Visit',
      address: '',
      assignees: (v.assignedUsers?.nodes || []).map((u) => u.name?.full || '').filter(Boolean),
    })).sort((a, b) => new Date(a.startAt || 0) - new Date(b.startAt || 0));
    todayVisitsCache.set(today, { data: visits, time: Date.now() });
    return res.json({ visits, cached: false });
  } catch (err) {
    console.error('[today-visits]', err.message);
    if (cached) return res.json({ visits: cached.data, cached: true, stale: true });
    if (err.code === 'JOBBER_DISCONNECTED') return res.status(401).json({ error: err.message, code: 'JOBBER_DISCONNECTED' });
    return res.status(500).json({ error: err.message });
  }
}

// ── Month-range Jobber visits for the Schedule calendar ──
// Cached per (start, end) key for 10 min. On throttle, returns last cached
// version with stale: true so the calendar never goes blank.
const monthVisitsCache = new Map(); // "start|end" -> { data, time }
const MONTH_VISITS_TTL = 10 * 60 * 1000;

async function handleMonthVisits(req, res) {
  const startStr = req.query.start; // YYYY-MM-DD
  const endStr = req.query.end;     // YYYY-MM-DD (exclusive)
  if (!startStr || !endStr) return res.status(400).json({ error: 'start and end (YYYY-MM-DD) query params required' });

  const cacheKey = `${startStr}|${endStr}`;
  const cached = monthVisitsCache.get(cacheKey);
  if (cached && Date.now() - cached.time < MONTH_VISITS_TTL) {
    return res.json({ visits: cached.data, cached: true });
  }
  try {
    const startISO = new Date(startStr + 'T00:00:00').toISOString();
    const endISO = new Date(endStr + 'T00:00:00').toISOString();
    const data = await jobberQuery(`{
      visits(first: 200, filter: { startAt: { after: "${startISO}", before: "${endISO}" } }) {
        nodes {
          id title startAt endAt completedAt
          property { address { street1 city province postalCode } }
          job {
            id jobNumber jobType jobStatus
            client { firstName lastName }
          }
          assignedUsers { nodes { id name { full } } }
        }
      }
    }`);
    const visits = (data.visits?.nodes || []).map((v) => ({
      id: v.id,
      title: v.title || '',
      startAt: v.startAt,
      endAt: v.endAt,
      completedAt: v.completedAt,
      jobNumber: v.job?.jobNumber || null,
      jobType: v.job?.jobType || null,
      jobStatus: v.job?.jobStatus || null,
      clientName: v.job?.client ? `${v.job.client.firstName || ''} ${v.job.client.lastName || ''}`.trim() : 'Unknown',
      address: v.property?.address ? [v.property.address.street1, v.property.address.city, v.property.address.province].filter(Boolean).join(', ') : '',
      assignees: (v.assignedUsers?.nodes || []).map((u) => u.name?.full || u.id).filter(Boolean),
    })).sort((a, b) => new Date(a.startAt || 0) - new Date(b.startAt || 0));
    monthVisitsCache.set(cacheKey, { data: visits, time: Date.now() });
    return res.json({ visits, cached: false });
  } catch (err) {
    console.error('[month-visits]', err.message);
    if (cached) return res.json({ visits: cached.data, cached: true, stale: true, error: err.message });
    if (err.code === 'JOBBER_DISCONNECTED') return res.status(401).json({ error: err.message, code: 'JOBBER_DISCONNECTED' });
    return res.status(500).json({ error: err.message });
  }
}

async function handleCrewStatus(req, res) {
  const todayISO = new Date().toISOString().split('T')[0] + 'T00:00:00Z';
  const data = await jobberQuery(`{ timeSheetEntries(first: 100, filter: { startAt: { after: "${todayISO}" } }) { nodes { startAt endAt duration user { name { full } } job { id jobNumber title client { firstName lastName } } } } }`);

  const entries = data.timeSheetEntries?.nodes || [];
  const active = [];
  const completed = [];

  for (const t of entries) {
    const person = t.user?.name?.full || 'Unknown';
    const client = t.job?.client ? `${t.job.client.firstName} ${t.job.client.lastName}`.trim() : null;
    const jobTitle = t.job?.title || null;

    if (!t.endAt) {
      // Currently clocked in
      const startMs = new Date(t.startAt).getTime();
      const elapsedMin = Math.round((Date.now() - startMs) / 60000);
      active.push({ person, client, jobTitle, startAt: t.startAt, elapsedMin });
    }
  }

  // Also summarize who worked today (unique people)
  const people = {};
  for (const t of entries) {
    const person = t.user?.name?.full || 'Unknown';
    if (!people[person]) people[person] = { totalMin: 0, jobs: 0 };
    people[person].totalMin += Math.round((t.duration || 0) / 60);
    if (t.job?.id) people[person].jobs++;
  }

  return res.json({ active, people });
}

// ── Hub Sync (canonical schema: contacts, hub_jobs, hub_visits) ──
// Source-agnostic by design: the UI never reads from Jobber. Replacing Jobber
// later means swapping this sync, not rewriting screens.

function syncFormatAddress(addr) {
  if (!addr) return null;
  return [addr.street1, addr.street2, addr.city, addr.province, addr.postalCode]
    .filter(Boolean).join(', ') || null;
}

async function setSyncCursor(supabase, key, isoString) {
  await supabase
    .from('hub_sync_state')
    .upsert({ key, value: { last_synced_at: isoString } }, { onConflict: 'key' });
}

const HUB_CLIENTS_QUERY = `
  query SyncClients($cursor: String, $filter: ClientFilterAttributes) {
    clients(first: 25, after: $cursor, filter: $filter) {
      nodes {
        id firstName lastName companyName isCompany isLead isArchived title leadSource receivesReviewRequests updatedAt
        phones { number primary description smsAllowed }
        emails { address primary description }
        billingAddress { street1 street2 city province postalCode }
        properties { address { street1 street2 city province postalCode } }
        tags(first: 20) { nodes { label } }
        customFields { __typename ... on CustomFieldText { label valueText } ... on CustomFieldDropdown { label valueDropdown } ... on CustomFieldTrueFalse { label valueTrueFalse } ... on CustomFieldNumeric { label valueNumeric } ... on CustomFieldLink { label valueLink { url text } } }
      }
      pageInfo { endCursor hasNextPage }
    }
  }
`;

// The Clients page reads the richer `clients` table: keep it in step with Jobber too
// (Jobber's fields only; Hub-only fields like tags, notes, Stripe stay as they are).
let clientsOrgId = null;
async function mirrorClientsPage(supabase, nodes) {
  if (!clientsOrgId) {
    const { data } = await supabase.from('clients').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
    clientsOrgId = data?.org_id || null;
  }
  const ids = nodes.map((c) => c.id);
  const { data: existing } = await supabase.from('clients').select('id, external_id, tags, custom_fields').in('external_id', ids);
  const cfOf = new Map((existing || []).map((r) => [r.external_id, r.custom_fields || {}]));
  const byExt = new Map((existing || []).map((r) => [r.external_id, r.id]));
  const tagsOf = new Map((existing || []).map((r) => [r.external_id, r.tags || []]));
  // Clients deleted in Hub stay deleted (Jobber can only archive them).
  const { data: gone } = await supabase.from('app_state').select('value').eq('key', 'hub-deleted-clients').maybeSingle();
  const deleted = new Set(Array.isArray(gone?.value) ? gone.value : []);
  const clean = (v) => (v && v !== 'undefined' && v !== 'null' ? v : null);
  for (const c of nodes) {
    const row = {
      first_name: clean(c.firstName), last_name: clean(c.lastName), company_name: clean(c.companyName),
      phones: (c.phones || []).filter((p) => p.number).map((p, i) => ({ label: p.description || 'Main', number: p.number, primary: p.primary ?? i === 0, sms: p.smsAllowed !== false })),
      emails: (c.emails || []).filter((e) => e.address).map((e, i) => ({ label: e.description || 'Main', address: e.address, primary: e.primary ?? i === 0 })),
      lead_source: clean(c.leadSource),
      ...(c.updatedAt ? { updated_at: c.updatedAt } : {}), // "Last activity" = last change in Jobber
      billing_street: clean([c.billingAddress?.street1, c.billingAddress?.street2].filter(clean).join(' ')),
      billing_city: clean(c.billingAddress?.city), billing_state: clean(c.billingAddress?.province), billing_zip: clean(c.billingAddress?.postalCode),
      is_lead: !!c.isLead,
    };
    const id = byExt.get(c.id);
    if (!id && deleted.has(c.id)) continue;
    // Jobber's custom fields ("Dog?"…), title, review requests → custom_fields (Hub keeps its own keys).
    const jf = (c.customFields || []).map((f) => ({ label: f.label, value: f.valueText ?? f.valueDropdown ?? f.valueTrueFalse ?? f.valueNumeric ?? f.valueLink?.url ?? null, type: f.__typename.replace('CustomField', '') }));
    row.custom_fields = { ...(cfOf.get(c.id) || {}), title: clean(c.title), is_company: !!c.isCompany, receives_reviews: c.receivesReviewRequests !== false, jobber_fields: jf };
    // Tags: Jobber's tags (tags sync both ways, so Jobber's list is the truth here); archived ⇄ 'archived' tag
    const t = new Set((c.tags?.nodes || []).map((x) => x.label));
    if (c.isArchived) t.add('archived'); else t.delete('archived');
    row.tags = [...t];
    const { error } = id
      ? await supabase.from('clients').update(row).eq('id', id)
      : await supabase.from('clients').insert({ ...row, external_id: c.id, org_id: clientsOrgId });
    if (error) { console.warn('[hub-sync] clients mirror', c.id, error.message); continue; }
    // Properties: add any Jobber address Hub doesn't have yet (matched by street).
    const hubId = id || (await supabase.from('clients').select('id').eq('external_id', c.id).maybeSingle()).data?.id;
    if (hubId && (c.properties || []).length) {
      const { data: props } = await supabase.from('properties').select('street').eq('client_id', hubId);
      const have = new Set((props || []).map((x) => String(x.street || '').trim().toLowerCase()));
      const add = c.properties.map((x) => x.address || {}).filter((a) => clean(a.street1) && !have.has(String(a.street1).trim().toLowerCase()))
        .map((a, k) => ({ org_id: clientsOrgId, client_id: hubId, label: (props || []).length + k === 0 ? 'Primary' : 'Property', street: [a.street1, clean(a.street2)].filter(Boolean).join(' '), city: clean(a.city), state: clean(a.province), zip: clean(a.postalCode) }));
      if (add.length) await supabase.from('properties').insert(add);
    }
  }
}

// One client, right after Jobber says it changed (webhook CLIENT_CREATE / CLIENT_UPDATE).
export async function syncOneJobberClient(supabase, jobberId) {
  const q = HUB_CLIENTS_QUERY.replace(/query SyncClients[\s\S]*?nodes \{/, 'query One($id: EncodedId!) { client(id: $id) {').replace(/\s*\}\s*pageInfo[\s\S]*$/, ' } }');
  const data = await jobberQuery(q, { id: jobberId });
  if (!data?.client) return { gone: jobberId };
  await mirrorClientsPage(supabase, [data.client]);
  return { synced: jobberId };
}

// sinceIso: only clients changed in Jobber after that time (the nightly catch-up). Omit = everyone.
export async function syncJobberClients(supabase, sinceIso = null) {
  let cursor = null, totalUpserted = 0, pages = 0;
  const filter = sinceIso ? { updatedAt: { after: sinceIso } } : null;
  do {
    const data = await jobberQuery(HUB_CLIENTS_QUERY, { cursor, filter });
    const nodes = data.clients?.nodes || [];
    pages++;
    if (nodes.length > 0) {
      const rows = nodes.map((c) => ({
        name: [c.firstName, c.lastName].filter(Boolean).join(' ') || c.companyName || 'Unknown',
        phone: c.phones?.[0]?.number || null,
        email: c.emails?.[0]?.address || null,
        address_line1: c.billingAddress?.street1 || null,
        address_city: c.billingAddress?.city || null,
        address_state: c.billingAddress?.province || null,
        address_zip: c.billingAddress?.postalCode || null,
        jobber_client_id: c.id,
      }));
      const { error } = await supabase
        .from('contacts')
        .upsert(rows, { onConflict: 'jobber_client_id', ignoreDuplicates: false });
      if (error) throw new Error(`contacts upsert failed: ${error.message}`);
      await mirrorClientsPage(supabase, nodes);
      totalUpserted += rows.length;
    }
    cursor = data.clients?.pageInfo?.hasNextPage ? data.clients.pageInfo.endCursor : null;
    if (cursor) await new Promise((r) => setTimeout(r, 600));
  } while (cursor);
  await setSyncCursor(supabase, 'jobber_clients_last_sync', new Date().toISOString());
  return { upserted: totalUpserted, pages };
}

// IMPORTANT: assignedUsers excluded — Jobber throttles aggressively on that nested query.
const HUB_VISITS_QUERY = `
  query SyncVisits($cursor: String, $startISO: ISO8601DateTime!, $endISO: ISO8601DateTime!) {
    visits(first: 50, after: $cursor, filter: { startAt: { after: $startISO, before: $endISO } }) {
      nodes {
        id title startAt endAt completedAt
        property { address { street1 street2 city province postalCode } }
        job {
          id jobNumber jobType jobStatus title total startAt endAt
          visitSchedule { startDate endDate recurrenceSchedule { calendarRule } }
          client { id firstName lastName companyName }
        }
      }
      pageInfo { endCursor hasNextPage }
    }
  }
`;

// Parse RRULE → frequency label + visits-per-month.
// Hey Jude's only runs Weekly (W) or every-other-week (EOW); anything else stays "Recurring".
function parseRecurrence(calendarRule) {
  if (!calendarRule) return { label: null, visitsPerMonth: null };
  const freqMatch = calendarRule.match(/FREQ=(\w+)/);
  const intervalMatch = calendarRule.match(/INTERVAL=(\d+)/);
  const freq = freqMatch ? freqMatch[1] : null;
  const interval = intervalMatch ? parseInt(intervalMatch[1]) : 1;
  if (freq !== 'WEEKLY') return { label: 'Recurring', visitsPerMonth: null };
  if (interval === 1) return { label: 'W', visitsPerMonth: 30 / 7 };
  if (interval === 2) return { label: 'EOW', visitsPerMonth: 30 / 14 };
  return { label: `Every ${interval} weeks`, visitsPerMonth: 30 / (7 * interval) };
}

export async function syncJobberVisits(supabase, sinceDays = 60, untilDays = 90) {
  const now = new Date();
  const startISO = new Date(now.getTime() - sinceDays * 86400000).toISOString();
  const endISO = new Date(now.getTime() + untilDays * 86400000).toISOString();

  let cursor = null, totalVisits = 0, totalJobs = 0, pages = 0;
  const contactByJobberId = new Map();
  const jobBySourceId = new Map();

  const ensureContact = async (jobberClient) => {
    if (!jobberClient?.id) return null;
    if (contactByJobberId.has(jobberClient.id)) return contactByJobberId.get(jobberClient.id);
    const name = [jobberClient.firstName, jobberClient.lastName].filter(Boolean).join(' ') || jobberClient.companyName || 'Unknown';
    const { data: existing } = await supabase
      .from('contacts').select('id').eq('jobber_client_id', jobberClient.id).maybeSingle();
    let contactId = existing?.id || null;
    if (!contactId) {
      const { data: inserted, error } = await supabase
        .from('contacts')
        .upsert({ name, jobber_client_id: jobberClient.id }, { onConflict: 'jobber_client_id' })
        .select('id').single();
      if (error) throw new Error(`contact upsert failed for ${jobberClient.id}: ${error.message}`);
      contactId = inserted.id;
    }
    contactByJobberId.set(jobberClient.id, contactId);
    return contactId;
  };

  const ensureJob = async (jobberJob, contactId) => {
    if (!jobberJob?.id) return null;
    if (jobBySourceId.has(jobberJob.id)) return jobBySourceId.get(jobberJob.id);
    const typeMap = { ONE_OFF: 'one_off', RECURRING: 'recurring' };
    const statusMap = { ACTIVE: 'active', ARCHIVED: 'archived', LATE: 'active', UPCOMING: 'active', TODAY: 'active', ACTION_REQUIRED: 'active', ON_HOLD: 'active', UNSCHEDULED: 'active', REQUIRES_INVOICING: 'completed', LATE_TO_INVOICE: 'completed', INVOICED: 'completed' };
    const calendarRule = jobberJob.visitSchedule?.recurrenceSchedule?.calendarRule || null;
    const { label: freqLabel, visitsPerMonth } = parseRecurrence(calendarRule);
    const row = {
      contact_id: contactId,
      title: jobberJob.title || null,
      type: typeMap[jobberJob.jobType] || 'one_off',
      status: statusMap[jobberJob.jobStatus] || 'active',
      job_number: jobberJob.jobNumber ? String(jobberJob.jobNumber) : null,
      total_amount: jobberJob.total != null ? Number(jobberJob.total) : null,
      start_date: jobberJob.visitSchedule?.startDate || (jobberJob.startAt ? jobberJob.startAt.slice(0, 10) : null),
      end_date: jobberJob.visitSchedule?.endDate || (jobberJob.endAt ? jobberJob.endAt.slice(0, 10) : null),
      calendar_rule: calendarRule,
      frequency_label: freqLabel,
      visits_per_month: visitsPerMonth,
      source: 'jobber',
      source_id: jobberJob.id,
    };
    const { data, error } = await supabase
      .from('hub_jobs').upsert(row, { onConflict: 'source,source_id' }).select('id').single();
    if (error) throw new Error(`hub_jobs upsert failed for ${jobberJob.id}: ${error.message}`);
    jobBySourceId.set(jobberJob.id, data.id);
    totalJobs++;
    return data.id;
  };

  do {
    const data = await jobberQuery(HUB_VISITS_QUERY, { cursor, startISO, endISO });
    const nodes = data.visits?.nodes || [];
    pages++;
    // One request per page of visits (was one per visit — millions of tiny writes that kept the database maxed, 2026-11-13).
    const pageRows = [];
    for (const v of nodes) {
      const contactId = await ensureContact(v.job?.client);
      const jobId = await ensureJob(v.job, contactId);
      const visitRow = {
        job_id: jobId,
        contact_id: contactId,
        title: v.title || null,
        start_at: v.startAt || null,
        end_at: v.endAt || null,
        completed_at: v.completedAt || null,
        address: syncFormatAddress(v.property?.address),
        status: v.completedAt ? 'completed' : 'scheduled',
        source: 'jobber',
        source_id: v.id,
      };
      pageRows.push(visitRow);
    }
    if (pageRows.length) {
      const { error: visitErr } = await supabase
        .from('hub_visits').upsert(pageRows, { onConflict: 'source,source_id' });
      if (visitErr) throw new Error(`hub_visits upsert failed: ${visitErr.message}`);
      totalVisits += pageRows.length;
    }
    cursor = data.visits?.pageInfo?.hasNextPage ? data.visits.pageInfo.endCursor : null;
    if (cursor) await new Promise((r) => setTimeout(r, 600));
  } while (cursor);

  await setSyncCursor(supabase, 'jobber_visits_last_sync', new Date().toISOString());
  return { visits: totalVisits, jobs: totalJobs, pages, range: { from: startISO, to: endISO } };
}

// Recurring client summary derived from hub_visits + hub_jobs canonical store.
// Source-agnostic — works whether data came from Jobber webhooks or own software.
// Manual overrides for clients whose synced data doesn't match real billing.
// Lowercased client name → { perVisit, frequency: 'W' | 'EOW' }
// Add new entries here as you spot mistakes; restart server to apply.
const CLIENT_OVERRIDES = {
  'jane elmore':    { perVisit: 145 },
  'aaron williams': { frequency: 'EOW' },
};
const FREQ_TO_VPM = { 'W': 30/7, 'EOW': 30/14 };

// Title-based classifier — anything mentioning lawn/mow/maint counts as lawn maintenance,
// everything else (shrub trimming, fertilization, leaf removal, etc.) is "other."
// Untitled jobs default to lawn since lawn is the dominant service.
const LAWN_TITLE_RE = /lawn|mow|maint|grass|turf/i;
const isLawnTitle = (title) => !title || !title.trim() || LAWN_TITLE_RE.test(title);

// Thin SELECT — all enrichment lives in hub_jobs columns populated at sync time.
// Each recurring job becomes one row, classified as lawn vs other vs ended.
// A job is "ended" if status != 'active' OR its end_date has passed.
async function handleRecurringSummary(req, res) {
  try {
    const supabase = getSupabaseAdmin();
    // Pull jobs + precomputed labor aggregates in parallel.
    const [jobsResp, laborResp] = await Promise.all([
      supabase.from('hub_jobs').select(`
        id, contact_id, title, status, source_id,
        total_amount, frequency_label, visits_per_month,
        start_date, end_date,
        contacts:contact_id ( id, name, phone, email, address_line1, address_city, address_state, address_zip )
      `).eq('type', 'recurring').in('status', ['active', 'archived', 'completed']),
      supabase.from('app_state').select('value').eq('key', 'labor-aggregates').maybeSingle(),
    ]);
    if (jobsResp.error) throw new Error(jobsResp.error.message);
    const jobs = jobsResp.data || [];
    const laborByJob = laborResp.data?.value?.byJob || {};
    const laborWindow = laborResp.data?.value?.window || null;
    const laborUpdatedAt = laborResp.data?.value?.updatedAt || null;

    const todayISO = new Date().toISOString().slice(0, 10);
    const isJobEnded = (j) => j.status !== 'active' || (j.end_date && j.end_date < todayISO);

    // Per-job rows with pricing + classification.
    const lawnJobs = [];
    const otherJobs = [];
    const endedJobs = [];
    // Per-contact aggregation kept for backward compat (Commander, DailyChecklist tile).
    const byContact = new Map();

    for (const j of jobs || []) {
      const c = j.contacts;
      if (!c) continue;
      const overrideKey = (c.name || '').trim().toLowerCase();
      const override = CLIENT_OVERRIDES[overrideKey] || {};
      const perVisit = override.perVisit != null
        ? override.perVisit
        : (j.total_amount != null ? Number(j.total_amount) : null);
      const frequency = override.frequency || j.frequency_label || 'Recurring';
      const visitsPerMonth = override.frequency
        ? FREQ_TO_VPM[override.frequency] || null
        : (j.visits_per_month != null ? Number(j.visits_per_month) : null);
      const monthly = perVisit != null && visitsPerMonth ? perVisit * visitsPerMonth : null;
      const ended = isJobEnded(j);
      const labor = laborByJob[j.source_id] || null;

      const row = {
        contactId: c.id,
        sourceId: j.source_id,
        name: c.name,
        phone: c.phone,
        email: c.email,
        address: [c.address_line1, c.address_city, c.address_state].filter(Boolean).join(', '),
        title: j.title || 'Recurring service',
        frequency,
        perVisit,
        monthly,
        startDate: j.start_date,
        endDate: j.end_date,
        ended,
        category: isLawnTitle(j.title) ? 'lawn' : 'other',
        laborPct: labor?.laborPct ?? null,
        laborCost: labor?.labor ?? null,
        laborHours: labor?.hours ?? null,
        laborRevenue: labor?.rev ?? null,
        laborVisits: labor?.visits || [],
      };

      if (ended) endedJobs.push(row);
      else if (row.category === 'lawn') lawnJobs.push(row);
      else otherJobs.push(row);

      // Backward-compat per-contact aggregation (active jobs only).
      if (!ended) {
        if (!byContact.has(j.contact_id)) {
          byContact.set(j.contact_id, {
            id: c.id,
            name: c.name,
            phone: c.phone,
            email: c.email,
            address: row.address,
            jobs: [],
            monthly: null,
            perVisit: null,
          });
        }
        const entry = byContact.get(j.contact_id);
        entry.jobs.push({
          title: row.title,
          frequency,
          perVisit,
          monthly,
          startDate: row.startDate,
          endDate: row.endDate,
          services: j.title ? [j.title] : [],
        });
        if (perVisit != null) entry.perVisit = (entry.perVisit || 0) + perVisit;
        if (monthly != null) entry.monthly = (entry.monthly || 0) + monthly;
      }
    }

    const sortRows = (a, b) => a.name.localeCompare(b.name) || a.title.localeCompare(b.title);
    lawnJobs.sort(sortRows);
    otherJobs.sort(sortRows);
    endedJobs.sort(sortRows);

    const activeClientList = Array.from(byContact.values()).sort((a, b) => a.name.localeCompare(b.name));
    const uniqueActiveClientCount = activeClientList.length;
    const monthlyRecurringRevenue = Math.round(
      [...lawnJobs, ...otherJobs].reduce((s, r) => s + (r.monthly || 0), 0) * 100
    ) / 100;

    return res.json({
      // New per-job structure
      lawnJobs,
      otherJobs,
      endedJobs,
      uniqueActiveClientCount,
      labor: { window: laborWindow, updatedAt: laborUpdatedAt, jobsRated: Object.keys(laborByJob).length },
      // Backward-compat fields
      activeRecurringCount: uniqueActiveClientCount,
      activeRecurringJobs: lawnJobs.length + otherJobs.length,
      recurringClientList: activeClientList,
      endedRecurringCount: endedJobs.length,
      monthlyRecurringRevenue,
      source: 'hub',
    });
  } catch (err) {
    console.error('[recurring-summary]', err.message);
    return res.status(500).json({ error: err.message });
  }
}

// One-shot: pull every job's true createdAt from Jobber and overwrite
// hub_jobs.created_at so historical funnel charts read actual booking dates
// instead of the day Hub first synced.
async function handleBackfillJobDates(req, res) {
  try {
    const supabase = getSupabaseAdmin();
    const all = [];
    let cursor = null;
    let pages = 0;
    for (;;) {
      const after = cursor ? `, after: "${cursor}"` : '';
      const data = await jobberQuery(`{
        jobs(first: 50${after}) {
          nodes { id createdAt }
          pageInfo { hasNextPage endCursor }
        }
      }`);
      const nodes = data.jobs?.nodes || [];
      all.push(...nodes);
      pages++;
      const pi = data.jobs?.pageInfo;
      if (!pi?.hasNextPage) break;
      cursor = pi.endCursor;
      if (pages > 40) break; // safety: 2000 jobs max
    }

    let updated = 0;
    let skipped = 0;
    for (const j of all) {
      if (!j.id || !j.createdAt) { skipped++; continue; }
      const { data: rows, error } = await supabase
        .from('hub_jobs')
        .update({ created_at: j.createdAt })
        .eq('source', 'jobber')
        .eq('source_id', j.id)
        .select('id');
      if (error) { skipped++; continue; }
      updated += (rows || []).length;
    }

    bookedHistoryCache = null; // invalidate so next /booked-history call re-buckets
    return res.json({ ok: true, pages, jobsFetched: all.length, rowsUpdated: updated, rowsSkipped: skipped });
  } catch (err) {
    console.error('[backfill-job-dates]', err.message);
    if (err.code === 'JOBBER_DISCONNECTED') return res.status(401).json({ error: err.message, code: 'JOBBER_DISCONNECTED' });
    return res.status(500).json({ error: err.message });
  }
}

async function handleHubSync(req, res) {
  const source = (req.query.source || 'jobber').toLowerCase();
  const entity = (req.query.entity || 'all').toLowerCase();
  if (source !== 'jobber') {
    return res.status(400).json({ error: `Unknown source "${source}". Only "jobber" supported today.` });
  }
  const supabase = getSupabaseAdmin();
  const startedAt = Date.now();
  const result = {};
  try {
    if (entity === 'clients' || entity === 'all') {
      result.clients = await syncJobberClients(supabase);
    }
    if (entity === 'visits' || entity === 'all') {
      const sinceDays = parseInt(req.query.sinceDays || '60', 10);
      const untilDays = parseInt(req.query.untilDays || '90', 10);
      result.visits = await syncJobberVisits(supabase, sinceDays, untilDays);
    }
    result.durationMs = Date.now() - startedAt;
    return res.json({ ok: true, source, entity, ...result });
  } catch (err) {
    console.error('[hub-sync]', err.message);
    if (err instanceof JobberDisconnectedError || err.code === 'JOBBER_DISCONNECTED') {
      return res.status(401).json({ ok: false, error: err.message, code: 'JOBBER_DISCONNECTED' });
    }
    return res.status(500).json({ ok: false, error: err.message, partial: result });
  }
}


// ── One lights job's money after install: price + discount (from its Jobber quote) and labor
// (its own timesheets × each person's Payroll rate). GET ?action=lights-job-summary&jobId=…
async function handleLightsJobSummary(req, res) {
  const jobId = String(req.query.jobId || '');
  if (!/^[A-Za-z0-9=]+$/.test(jobId)) return res.status(400).json({ error: 'jobId required' });
  try {
    const d = await jobberQuery(`{ job(id: "${jobId}") { jobNumber total quote { quoteNumber amounts { subtotal discountAmount total } }
      timeSheetEntries(first: 100) { nodes { startAt endAt finalDuration ticking user { name { full } } } } } }`);
    const job = d.job;
    if (!job) return res.status(404).json({ error: 'Job not found' });
    // Same rates Payroll uses: Team page (greenteam-permissions → payRate). Owner is paid by draw.
    const PAID_BY_DRAW = new Set(['jawdixon1@gmail.com']);
    const { data: perm } = await getSupabaseAdmin().from('app_state').select('value').eq('key', 'greenteam-permissions').maybeSingle();
    const team = Object.entries(perm?.value || {})
      .filter(([email]) => !PAID_BY_DRAW.has(email.toLowerCase()))
      .map(([, v]) => ({ name: String(v.name || '').trim().toLowerCase(), rate: Number(v.payRate) || 0 }))
      .filter((t) => t.name && t.rate > 0);
    const rateFor = (full) => {
      const f = String(full || '').trim().toLowerCase();
      const r = team.find((x) => x.name === f) || team.find((x) => x.name.split(' ')[0] === f.split(' ')[0]);
      return r ? r.rate : null;
    };
    const day = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const entries = (job.timeSheetEntries?.nodes || []).map((e) => {
      const secs = e.finalDuration || (e.endAt ? (new Date(e.endAt) - new Date(e.startAt)) / 1000 : (Date.now() - new Date(e.startAt)) / 1000);
      const name = e.user?.name?.full || 'Unknown';
      const hours = Math.round((secs / 3600) * 100) / 100;
      const rate = rateFor(name);
      return { name, day: day(e.startAt), start: e.startAt, end: e.endAt, ticking: !!e.ticking, hours, rate, cost: rate == null ? null : Math.round(hours * rate * 100) / 100 };
    }).sort((a, b) => a.start.localeCompare(b.start));
    const a = job.quote?.amounts || {};
    return res.json({ jobNumber: job.jobNumber, total: job.total, subtotal: a.subtotal ?? null, discount: a.discountAmount ?? null, quoteNumber: job.quote?.quoteNumber || null, entries });
  } catch (err) {
    if (String(err.message).includes('Throttled')) return res.status(429).json({ error: 'Jobber needs a moment — try again.', code: 'THROTTLED' });
    return res.status(500).json({ error: err.message });
  }
}


// ── Lights job materials → one Expense on the Jobber job (made when it's marked installed, kept in sync
// when the numbers are fixed, deleted on Undo install). POST ?action=lights-job-expense
// Body: { jobId, total, description, date } (+ expenseId to update it) or { expenseId, remove: true }.
async function handleLightsJobExpense(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const b = req.body || {};
  const id = (v) => /^[A-Za-z0-9=]+$/.test(String(v || ''));
  try {
    // Per material: { jobId, items: [{ key, title, description, total, receiptUrl }], existing: { key: expenseId } }
    // → one expense per item (edit if it exists, else create with its picture as the receipt); old ones not listed are deleted.
    if (Array.isArray(b.items)) {
      if (!id(b.jobId)) return res.status(400).json({ error: 'jobId required' });
      const existing = b.existing && typeof b.existing === 'object' ? { ...b.existing } : {};
      // Self-healing: the Hub's own expenses already on this job (marked in the description) match by title,
      // so a lost link never makes duplicates — and stale ones get cleaned up below.
      const MARK = 'from the Hub (Christmas Lights)';
      const onJob = await jobberQuery(`{ job(id: "${b.jobId}") { expenses(first: 100) { nodes { id title description } } } }`).then((x) => x.job?.expenses?.nodes || []).catch(() => []);
      const hubOnJob = onJob.filter((e) => String(e.description || '').includes(MARK));
      const known = new Set(Object.values(existing));
      for (const it of b.items) if (!id(existing[it.key])) { const m = hubOnJob.find((e) => e.title === it.title && !known.has(e.id)); if (m) { existing[it.key] = m.id; known.add(m.id); } }
      hubOnJob.forEach((e) => { if (!known.has(e.id)) { existing[`_stale_${e.id}`] = e.id; known.add(e.id); } });
      const out = {}; const errors = [];
      const date = b.date || new Date().toISOString();
      for (const it of b.items.slice(0, 40)) {
        const input = { title: String(it.title || 'Material').slice(0, 200), description: String(it.description || '').slice(0, 1000), total: Math.round(Number(it.total || 0) * 100) / 100, date };
        const ex = existing[it.key];
        if (id(ex)) {
          const d = await jobberQuery(`mutation($id: EncodedId!, $input: ExpenseEditInput!) { expenseEdit(expenseId: $id, input: $input) { expense { id } userErrors { message } } }`, { id: ex, input }).catch(() => null);
          if (d?.expenseEdit?.expense?.id && !(d.expenseEdit.userErrors || []).length) { out[it.key] = d.expenseEdit.expense.id; continue; }
        }
        const create = (extra) => jobberQuery(`mutation($input: ExpenseCreateInput!) { expenseCreate(input: $input) { expense { id } userErrors { message } } }`, { input: { ...input, linkedJobId: b.jobId, ...extra } });
        // With its picture as the receipt; if Jobber can't fetch the picture, make it without one.
        let d = /^https:\/\//.test(String(it.receiptUrl || '')) ? await create({ receiptUrl: it.receiptUrl }).catch(() => null) : null;
        if (!d?.expenseCreate?.expense?.id) d = await create({}).catch((e) => ({ err: e.message }));
        if (d?.expenseCreate?.expense?.id) out[it.key] = d.expenseCreate.expense.id;
        else errors.push(`${input.title}: ${d?.err || d?.expenseCreate?.userErrors?.[0]?.message || 'failed'}`);
        await new Promise((r) => setTimeout(r, 250));
      }
      for (const [k, ex] of Object.entries(existing)) {
        if (!(k in out) && id(ex)) await jobberQuery(`mutation($id: EncodedId!) { expenseDelete(expenseId: $id) { userErrors { message } } }`, { id: ex }).catch(() => {});
      }
      return res.json({ expenseIds: out, errors });
    }
    if (Array.isArray(b.removeIds)) {
      // Plus every Hub-made expense on the job (in case a link was lost).
      if (id(b.jobId)) {
        const onJob = await jobberQuery(`{ job(id: "${b.jobId}") { expenses(first: 100) { nodes { id description } } } }`).then((x) => x.job?.expenses?.nodes || []).catch(() => []);
        onJob.filter((e) => String(e.description || '').includes('from the Hub (Christmas Lights)')).forEach((e) => { if (!b.removeIds.includes(e.id)) b.removeIds.push(e.id); });
      }
      for (const ex of b.removeIds.filter(id).slice(0, 60)) await jobberQuery(`mutation($id: EncodedId!) { expenseDelete(expenseId: $id) { userErrors { message } } }`, { id: ex }).catch(() => {});
      return res.json({ ok: true });
    }
    if (b.remove) {
      if (!id(b.expenseId)) return res.status(400).json({ error: 'expenseId required' });
      const d = await jobberQuery(`mutation($id: EncodedId!) { expenseDelete(expenseId: $id) { userErrors { message } } }`, { id: b.expenseId });
      const ue = d.expenseDelete?.userErrors || [];
      return ue.length ? res.status(400).json({ error: ue[0].message }) : res.json({ ok: true });
    }
    if (!id(b.jobId) || !(Number(b.total) >= 0)) return res.status(400).json({ error: 'jobId and total required' });
    const input = { title: 'Christmas lights materials', description: String(b.description || '').slice(0, 4000), total: Math.round(Number(b.total) * 100) / 100, date: b.date || new Date().toISOString() };
    if (id(b.expenseId)) {
      const d = await jobberQuery(`mutation($id: EncodedId!, $input: ExpenseEditInput!) { expenseEdit(expenseId: $id, input: $input) { expense { id } userErrors { message } } }`, { id: b.expenseId, input });
      const ue = d.expenseEdit?.userErrors || [];
      if (!ue.length) return res.json({ expenseId: d.expenseEdit.expense.id });
      // Deleted in Jobber? Make a new one below.
    }
    const d = await jobberQuery(`mutation($input: ExpenseCreateInput!) { expenseCreate(input: $input) { expense { id } userErrors { message } } }`, { input: { ...input, linkedJobId: b.jobId } });
    const ue = d.expenseCreate?.userErrors || [];
    if (ue.length) return res.status(400).json({ error: ue[0].message });
    return res.json({ expenseId: d.expenseCreate.expense.id });
  } catch (err) {
    if (String(err.message).includes('Throttled')) return res.status(429).json({ error: 'Jobber needs a moment — try again.', code: 'THROTTLED' });
    return res.status(500).json({ error: err.message });
  }
}

// ── Router ──

// ── Plans: every client we've done a job for, read live from Jobber ──
// One row per client. kind: 'plan' = has a recurring job not archived; 'ended' = had
// recurring jobs, all archived (endedAt = latest close); 'one-time' = one-off jobs only.
// Cancel reasons live in the Hub (app store key planNotes), not here.
// Frequency + money for a recurring job. job.total also counts the quantity-0 helper lines
// ("Real Amount", "Plan") used on fixed-price plans, so price comes from lines with quantity > 0.
// Fixed price: that amount per invoice period → monthly; per visit = monthly ÷ visits a month.
// Visit based: that amount per visit; monthly = per visit × visits a month (weekly 4.33, EOW 2.17).
export function planMoney(j) {
  if (j.jobType !== 'RECURRING') return {};
  const lines = (j.lineItems?.nodes || []).filter((l) => (l.quantity || 0) > 0);
  const price = lines.length ? lines.reduce((n, l) => n + (parseFloat(l.totalPrice) || 0), 0) : parseFloat(j.total) || 0;
  const vis = (j.visitSchedule?.recurrenceSchedule?.friendly || '').toLowerCase();
  const inv = (j.invoiceSchedule?.scheduleSummary || '').toLowerCase();
  const wk = vis.startsWith('weekly') ? 1 : +(vis.match(/every (\d+) weeks/)?.[1] || 0);
  const mo = vis.startsWith('monthly') ? 1 : +(vis.match(/every (\d+) months/)?.[1] || 0);
  const visitsPerMonth = wk ? 52 / wk / 12 : mo ? 1 / mo : 0;
  const freq = wk === 1 ? 'Weekly' : wk === 2 ? 'EOW' : wk ? `Every ${wk} wks` : mo === 1 ? 'Monthly' : mo ? `Every ${mo} mos` : '';
  const r2 = (n) => Math.round(n * 100) / 100;
  let monthly = null, perVisit = null;
  if (j.billingType === 'FIXED_PRICE') {
    const months = inv.startsWith('monthly') ? 1 : inv.startsWith('yearly') ? 12 : +(inv.match(/every (\d+) months/)?.[1] || 0);
    if (months && price) { monthly = r2(price / months); perVisit = visitsPerMonth ? r2(monthly / visitsPerMonth) : null; }
  } else if (price) {
    perVisit = r2(price);
    monthly = visitsPerMonth ? r2(price * visitsPerMonth) : null;
  }
  return { freq, monthly, perVisit };
}

// Jobber refills its rate limit over a few seconds: on Throttled, wait and try again (up to ~18 s).
async function jobberQueryRetry(q, vars) {
  for (let t = 0; ; t++) {
    try { return await jobberQuery(q, vars); } catch (e) {
      if (t >= 6 || !/Throttled/.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}
// The client list is also saved in the database, so every device opens it instantly and a
// slow/throttled Jobber never shows an empty page (it shows the last good list instead).
// Leads: open requests (new / overdue / assessment scheduled) + quotes waiting on the client.
let leadsCache = { at: 0, data: null };
// Start of Day Leads "Let go": archive the request in Jobber (undo = unarchive). Owner only.
// Hub → Jobber: push one Hub client's name / company / phones / emails / billing address to Jobber.
// No Jobber id yet → create it there. Never deletes or archives anything in Jobber.
// POST { clientId, dry? }  (owner only). dry = return what would change, change nothing.
async function handleClientPush(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const db = getSupabaseAdmin();
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const { data: who } = token ? await db.auth.getUser(token) : { data: null };
  if (who?.user?.user_metadata?.role !== 'owner' && !(req.body?.dry && process.env.NODE_ENV !== 'production' && !process.env.VERCEL)) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const { data: c } = await db.from('clients').select('*').eq('id', String(req.body?.clientId || '')).maybeSingle();
  if (!c) return res.status(404).json({ error: 'Client not found' });
  const dry = !!req.body?.dry;
  const digits = (n) => String(n || '').replace(/\D/g, '').slice(-10);
  const low = (e) => String(e || '').trim().toLowerCase();
  const phones = (c.phones || []).filter((p) => digits(p.number).length === 10);
  const pType = (l) => (['MAIN', 'MOBILE', 'WORK', 'HOME', 'FAX', 'OTHER'].includes(String(l || '').toUpperCase()) ? String(l).toUpperCase() : 'MAIN');
  const eType = (l) => (['MAIN', 'WORK', 'PERSONAL', 'OTHER'].includes(String(l || '').toUpperCase()) ? String(l).toUpperCase() : 'MAIN');
  const emails = (c.emails || []).filter((e) => /@/.test(e.address || ''));
  const billing = c.billing_street || c.billing_city ? { street1: c.billing_street || '', city: c.billing_city || '', province: c.billing_state || '', postalCode: c.billing_zip || '', country: 'United States' } : null;

  if (!c.external_id) {
    const i = {
      firstName: c.first_name || '', lastName: c.last_name || '', ...(c.company_name ? { companyName: c.company_name } : {}),
      phones: phones.map((p, k) => ({ number: p.number, primary: p.primary ?? k === 0, smsAllowed: p.sms !== false, description: pType(p.label) })),
      emails: emails.map((e, k) => ({ address: e.address, primary: e.primary ?? k === 0, description: eType(e.label) })),
      ...(billing ? { billingAddress: billing } : {}),
    };
    if (dry) return res.json({ ok: true, dry: true, create: i });
    const made = await jobberQuery(`mutation($i:ClientCreateInput!){ clientCreate(input:$i){ client{ id } userErrors{ message } } }`, { i });
    const err = made?.clientCreate?.userErrors?.[0]?.message;
    if (err) return res.status(422).json({ error: err });
    await db.from('clients').update({ external_id: made.clientCreate.client.id }).eq('id', c.id);
    return res.json({ ok: true, created: made.clientCreate.client.id });
  }

  const cur = (await jobberQuery(`query($id:EncodedId!){ client(id:$id){ id firstName lastName companyName isCompany tags(first:50){ nodes{ label } } customFields{ __typename ... on CustomFieldText{ id label valueText customFieldConfiguration{ id } } ... on CustomFieldTrueFalse{ id label valueTrueFalse customFieldConfiguration{ id } } ... on CustomFieldNumeric{ id label valueNumeric customFieldConfiguration{ id } } ... on CustomFieldDropdown{ id label valueDropdown customFieldConfiguration{ id } } } phones{ id number primary description } emails{ id address primary description } billingAddress{ street1 city province postalCode } } }`, { id: c.external_id }))?.client;
  if (!cur) return res.status(404).json({ error: 'Not found in Jobber' });
  const i = {};
  if ((c.first_name || '') !== (cur.firstName || '')) i.firstName = c.first_name || '';
  if ((c.last_name || '') !== (cur.lastName || '')) i.lastName = c.last_name || '';
  if ((c.company_name || '') !== (cur.companyName || '')) i.companyName = c.company_name || '';
  // Tags (Hub's 'archived' tag is Jobber's archive switch, not a tag)
  const hubTags = new Set((c.tags || []).filter((t) => t && t !== 'archived'));
  const jobTags = new Set((cur.tags?.nodes || []).map((t) => t.label));
  const tAdd = [...hubTags].filter((t) => !jobTags.has(t)); const tDel = [...jobTags].filter((t) => !hubTags.has(t));
  if (tAdd.length) i.tagsToAdd = tAdd;
  if (tDel.length) i.tagsToDelete = tDel;
  // Custom fields Jobber already has (matched by label): send changed values
  const want = new Map((c.custom_fields?.jobber_fields || []).map((f) => [String(f.label || '').trim().toLowerCase(), f.value]));
  const cfEdit = (cur.customFields || []).filter((f) => f.id && want.has(String(f.label).trim().toLowerCase())).map((f) => {
    const v = want.get(String(f.label).trim().toLowerCase());
    if (f.__typename === 'CustomFieldTrueFalse') return v === !!f.valueTrueFalse ? null : { id: f.id, customFieldConfigurationId: f.customFieldConfiguration?.id, valueTrueFalse: !!v };
    if (f.__typename === 'CustomFieldNumeric') return Number(v) === Number(f.valueNumeric) ? null : { id: f.id, customFieldConfigurationId: f.customFieldConfiguration?.id, valueNumeric: Number(v) || 0 };
    if (f.__typename === 'CustomFieldDropdown') return String(v ?? '') === String(f.valueDropdown ?? '') ? null : { id: f.id, customFieldConfigurationId: f.customFieldConfiguration?.id, valueDropdown: String(v ?? '') };
    return String(v ?? '') === String(f.valueText ?? '') ? null : { id: f.id, customFieldConfigurationId: f.customFieldConfiguration?.id, valueText: String(v ?? '') };
  }).filter(Boolean);
  if (cfEdit.length) i.customFields = cfEdit;
  if (typeof c.custom_fields?.is_company === 'boolean' && c.custom_fields.is_company !== !!cur.isCompany) i.isCompany = c.custom_fields.is_company;
  const add = phones.filter((p) => !(cur.phones || []).some((q) => digits(q.number) === digits(p.number)));
  const del = (cur.phones || []).filter((q) => !phones.some((p) => digits(p.number) === digits(q.number)));
  if (add.length) i.phonesToAdd = add.map((p) => ({ number: p.number, primary: !!p.primary, smsAllowed: p.sms !== false, description: pType(p.label) }));
  const pEdit = (cur.phones || []).map((q) => { const p = phones.find((x) => digits(x.number) === digits(q.number)); return p && (pType(p.label) !== String(q.description || '').toUpperCase() || !!p.primary !== !!q.primary) ? { id: q.id, description: pType(p.label), primary: !!p.primary } : null; }).filter(Boolean);
  if (pEdit.length) i.phonesToEdit = pEdit;
  if (del.length) i.phonesToDelete = del.map((q) => q.id);
  const eAdd = emails.filter((e) => !(cur.emails || []).some((q) => low(q.address) === low(e.address)));
  const eDel = (cur.emails || []).filter((q) => !emails.some((e) => low(e.address) === low(q.address)));
  if (eAdd.length) i.emailsToAdd = eAdd.map((e) => ({ address: e.address, primary: !!e.primary, description: eType(e.label) }));
  const eEdit = (cur.emails || []).map((q) => { const e = emails.find((x) => low(x.address) === low(q.address)); return e && (eType(e.label) !== String(q.description || '').toUpperCase() || !!e.primary !== !!q.primary) ? { id: q.id, description: eType(e.label), primary: !!e.primary } : null; }).filter(Boolean);
  if (eEdit.length) i.emailsToEdit = eEdit;
  if (eDel.length) i.emailsToDelete = eDel.map((q) => q.id);
  const b = cur.billingAddress || {};
  if (billing && ['street1', 'city', 'province', 'postalCode'].some((k) => String(billing[k] || '').trim() !== String(b[k] || '').trim())) i.billingAddress = billing;
  if (!Object.keys(i).length) return res.json({ ok: true, unchanged: true });
  if (dry) return res.json({ ok: true, dry: true, edit: i });
  const d = await jobberQuery(`mutation($id:EncodedId!,$i:ClientEditInput!){ clientEdit(clientId:$id, input:$i){ userErrors{ message } } }`, { id: c.external_id, i });
  const err = d?.clientEdit?.userErrors?.[0]?.message;
  if (err) return res.status(422).json({ error: err });
  return res.json({ ok: true, changed: Object.keys(i) });
}

// Hub archive/unarchive/delete → Jobber. Jobber has no client delete, so a Hub delete archives
// them in Jobber and remembers they're deleted so the Jobber refresh doesn't bring them back.
// POST { clientId, op: 'archive' | 'unarchive' | 'delete' } (owner only)
async function handleClientArchive(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const db = getSupabaseAdmin();
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const { data: who } = token ? await db.auth.getUser(token) : { data: null };
  if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const op = String(req.body?.op || '');
  if (!['archive', 'unarchive', 'delete'].includes(op)) return res.status(400).json({ error: 'op must be archive | unarchive | delete' });
  const { data: c } = await db.from('clients').select('id, external_id, tags, org_id').eq('id', String(req.body?.clientId || '')).maybeSingle();
  if (!c) return res.status(404).json({ error: 'Client not found' });
  if (c.external_id) {
    const m = op === 'unarchive' ? 'clientUnarchive' : 'clientArchive';
    const d = await jobberQuery(`mutation($id:EncodedId!){ ${m}(clientId:$id){ userErrors{ message } } }`, { id: c.external_id });
    const err = d?.[m]?.userErrors?.[0]?.message;
    if (err && !/already/i.test(err)) return res.status(422).json({ error: `Jobber: ${err}` });
  }
  if (op === 'delete') {
    if (c.external_id) {
      const { data: gone } = await db.from('app_state').select('value').eq('key', 'hub-deleted-clients').maybeSingle();
      const list = new Set(Array.isArray(gone?.value) ? gone.value : []); list.add(c.external_id);
      const { error: e2 } = await db.from('app_state').upsert({ key: 'hub-deleted-clients', value: [...list], org_id: c.org_id }, { onConflict: 'key' });
      if (e2) return res.status(500).json({ error: `Couldn't remember the delete: ${e2.message}` });
    }
    await db.from('properties').delete().eq('client_id', c.id);
    const { error } = await db.from('clients').delete().eq('id', c.id);
    if (error) return res.status(422).json({ error: error.message });
  } else {
    const t = new Set(c.tags || []); if (op === 'archive') t.add('archived'); else t.delete('archived');
    await db.from('clients').update({ tags: [...t] }).eq('id', c.id);
  }
  return res.json({ ok: true });
}

// Client page extras, live from Jobber: billing (invoices, payments, balance, lifetime value), notes, contacts.
// GET ?action=client-extras&id=<hub client id>  · POST ?action=client-extras { id, op, ... } to add a note/contact or remove a contact.
async function handleClientExtras(req, res) {
  const db = getSupabaseAdmin();
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const { data: who } = token ? await db.auth.getUser(token) : { data: null };
  if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const body = req.method === 'POST' ? (req.body || {}) : {};
  const id = String(req.query.id || body.id || '');
  const { data: c } = await db.from('clients').select('id, external_id').eq('id', id).maybeSingle();
  if (!c?.external_id) return res.json({ linked: false });
  const jid = c.external_id;
  const err = (d, m) => d?.[m]?.userErrors?.[0]?.message;
  if (req.method === 'POST') {
    if (body.op === 'note') {
      const msg = String(body.message || '').trim().slice(0, 5000);
      if (!msg) return res.status(400).json({ error: 'Empty note' });
      const d = await jobberQuery(`mutation($id:EncodedId!,$i:ClientCreateNoteInput!){ clientCreateNote(clientId:$id, input:$i){ userErrors{ message } } }`, { id: jid, i: { message: msg } });
      if (err(d, 'clientCreateNote')) return res.status(422).json({ error: err(d, 'clientCreateNote') });
    } else if (body.op === 'contact-add') {
      const k = body.contact || {};
      const [firstName, ...rest] = String(k.name || '').trim().split(/\s+/);
      if (!firstName) return res.status(400).json({ error: 'Name required' });
      const digits = String(k.phone || '').replace(/\D/g, '');
      const add = { firstName, lastName: rest.join(' ') || '', role: k.role || '', isBillingContact: !!k.billing,
        phones: digits.length >= 10 ? [{ number: k.phone, primary: true, description: 'MOBILE', smsAllowed: true }] : [],
        emails: /@/.test(k.email || '') ? [{ address: k.email, primary: true, description: 'MAIN' }] : [] };
      const d = await jobberQuery(`mutation($id:EncodedId!,$i:ClientEditInput!){ clientEdit(clientId:$id, input:$i){ userErrors{ message } } }`, { id: jid, i: { contactsToAdd: [add] } });
      if (err(d, 'clientEdit')) return res.status(422).json({ error: err(d, 'clientEdit') });
    } else if (body.op === 'contact-delete') {
      const d = await jobberQuery(`mutation($id:EncodedId!,$i:ClientEditInput!){ clientEdit(clientId:$id, input:$i){ userErrors{ message } } }`, { id: jid, i: { contactsToDelete: [String(body.contactId)] } });
      if (err(d, 'clientEdit')) return res.status(422).json({ error: err(d, 'clientEdit') });
    } else return res.status(400).json({ error: 'Unknown op' });
  }
  const d = await jobberQuery(`query($id:EncodedId!){ client(id:$id){
    balance jobberWebUri
    invoices(first:25){ nodes{ id invoiceNumber subject issuedDate dueDate invoiceStatus jobberWebUri amounts{ total invoiceBalance paymentsTotal } } }
    unallocatedDepositRecords(first:20){ nodes{ __typename amount entryDate quote{ quoteNumber } } }
    notes(first:15){ nodes{ id message createdAt pinned } }
    contacts(first:10){ nodes{ id name role isBillingContact phones{ nodes{ number } } emails{ nodes{ address } } } }
    jobs(first:20){ nodes{ id jobNumber title jobStatus total startAt jobberWebUri } }
    quotes(first:20){ nodes{ id quoteNumber title quoteStatus amounts{ total } createdAt jobberWebUri } }
    requests(first:20){ nodes{ id title requestStatus createdAt jobberWebUri } }
  } }`, { id: jid });
  // Schedule in its own small query (one big query gets throttled by Jobber)
  const sch = await jobberQuery(`query($id:EncodedId!){ client(id:$id){
    scheduledItems(first:25){ nodes{ __typename ... on Visit{ id title startAt completedAt job{ jobNumber } assignedUsers(first:4){ nodes{ name{ full } } } } ... on Assessment{ id title startAt completedAt } ... on Task{ id title startAt isComplete } } }
  } }`, { id: jid }).catch(() => null);
  const cl = d?.client && { ...d.client, scheduledItems: sch?.client?.scheduledItems };
  if (!cl) return res.json({ linked: false });
  const invoices = (cl.invoices?.nodes || []).map((v) => ({ id: v.id, number: v.invoiceNumber, subject: v.subject, date: v.issuedDate, due: v.dueDate, status: v.invoiceStatus, total: v.amounts?.total || 0, balance: v.amounts?.invoiceBalance || 0, paid: v.amounts?.paymentsTotal || 0, url: v.jobberWebUri }));
  const deposits = (cl.unallocatedDepositRecords?.nodes || []).map((p) => ({ amount: p.amount, date: p.entryDate, quote: p.quote?.quoteNumber || null, kind: p.__typename.replace(/PaymentRecord$/, '').replace(/([a-z])([A-Z])/g, '$1 $2') }));
  return res.json({
    linked: true, jobberUrl: cl.jobberWebUri, balance: cl.balance || 0,
    lifetime: invoices.reduce((t, v) => t + v.paid, 0) + deposits.reduce((t, p) => t + p.amount, 0),
    invoices, deposits,
    notes: (cl.notes?.nodes || []).map((n) => ({ id: n.id, message: n.message, at: n.createdAt, pinned: n.pinned })),
    work: [
      ...(cl.requests?.nodes || []).map((r) => ({ kind: 'request', id: r.id, label: 'Request', title: r.title, date: r.createdAt, status: r.requestStatus, url: r.jobberWebUri })),
      ...(cl.quotes?.nodes || []).map((q) => ({ kind: 'quote', id: q.id, label: `Quote #${q.quoteNumber}`, title: q.title, date: q.createdAt, status: q.quoteStatus, amount: q.amounts?.total, url: q.jobberWebUri })),
      ...(cl.jobs?.nodes || []).map((j) => ({ kind: 'job', id: j.id, label: `Job #${j.jobNumber}`, title: j.title, date: j.startAt, status: j.jobStatus, amount: j.total, url: j.jobberWebUri })),
      ...invoices.map((v) => ({ kind: 'invoice', id: v.id, label: `Invoice #${v.number}`, title: v.subject, date: v.date, status: v.status, amount: v.total, url: v.url })),
    ],
    schedule: (cl.scheduledItems?.nodes || []).map((v) => ({
      id: v.id, type: v.__typename, title: v.title, date: v.startAt, job: v.job?.jobNumber || null,
      done: !!(v.completedAt || v.isComplete), crew: (v.assignedUsers?.nodes || []).map((u) => u.name?.full).filter(Boolean),
    })),
    contacts: (cl.contacts?.nodes || []).map((k) => ({ id: k.id, name: k.name, role: k.role, billing: k.isBillingContact, phone: k.phones?.nodes?.[0]?.number || '', email: k.emails?.nodes?.[0]?.address || '' })),
  });
}

async function handleLeadArchive(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const db = getSupabaseAdmin();
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const { data: who } = token ? await db.auth.getUser(token) : { data: null };
  if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const id = String(req.body?.requestId || '');
  if (!id || id.length > 200) return res.status(400).json({ error: 'requestId required' });
  const m = req.body?.undo ? 'requestUnarchive' : 'requestArchive';
  try {
    const d = await jobberQuery(`mutation($id: EncodedId!) { ${m}(requestId: $id) { userErrors { message } } }`, { id });
    const err = d?.[m]?.userErrors?.[0]?.message;
    if (err) return res.status(422).json({ error: err });
    leadsCache = { at: 0, data: null };
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
}
const formAnswerCache = {};
async function handleLeads(req, res) {
  // Owner only: names + phone numbers of people who reached out.
  const db = getSupabaseAdmin();
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const { data: who } = token ? await db.auth.getUser(token) : { data: null };
  if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  try {
    res.json(await loadLeads({ refresh: req.query.refresh === '1' }));
  } catch (e) {
    if (leadsCache.data) return res.json({ ...leadsCache.data, stale: true });
    res.status(502).json({ error: e.message });
  }
}

// Open Jobber requests (not yet quoted) + quotes waiting on the client / changes requested / drafts.
// Shared by the Start of Day Leads page and the Manager. No auth here: callers check owner.
export async function loadLeads({ refresh = false } = {}) {
  if (leadsCache.data && !refresh && Date.now() - leadsCache.at < 3 * 60 * 1000) return { ...leadsCache.data, cached: true };
  {
    const d = await jobberQueryRetry(`{
      requests(first: 80) { nodes { id title createdAt requestStatus jobberWebUri
        client { id name phones { number } } property { address { street } } assessment { startAt completedAt } } }
      aq: quotes(first: 40, filter: { status: awaiting_response }) { nodes { id quoteNumber title sentAt createdAt quoteStatus jobberWebUri client { name phones { number } } amounts { total } } }
      cq: quotes(first: 20, filter: { status: changes_requested }) { nodes { id quoteNumber title sentAt createdAt quoteStatus jobberWebUri client { name phones { number } } amounts { total } } }
      dq: quotes(first: 20, filter: { status: draft }) { nodes { id quoteNumber title sentAt createdAt quoteStatus jobberWebUri client { name phones { number } } amounts { total } } }
      rq: quotes(first: 50, sort: { key: CREATED_AT, direction: DESCENDING }) { nodes { createdAt quoteStatus client { id } } }
    }`);
    // A quote made for the client after the request came in = request is handled, even if it
    // wasn't converted from the request in Jobber (Jobber's API can't link them after the fact).
    const quotedAt = {};
    d.rq.nodes.filter((q) => q.quoteStatus !== 'archived' && q.client?.id).forEach((q) => { const t = new Date(q.createdAt).getTime(); if (!(quotedAt[q.client.id] > t)) quotedAt[q.client.id] = t; });
    const phone = (c) => c?.phones?.[0]?.number || '';
    const requests = d.requests.nodes.filter((r) => !['archived', 'converted'].includes(r.requestStatus))
      .filter((r) => !(quotedAt[r.client?.id] >= new Date(r.createdAt).getTime() - 864e5)).map((r) => ({
      id: r.id, status: r.requestStatus, createdAt: r.createdAt, title: r.title || '', client: r.client?.name || 'Unknown', phone: phone(r.client),
      assessmentAt: r.assessment?.startAt || null, assessed: !!r.assessment?.completedAt, url: r.jobberWebUri, street: r.property?.address?.street || '',
    }));
    const quotes = [...d.aq.nodes, ...d.cq.nodes, ...d.dq.nodes].map((q) => ({
      id: q.id, number: q.quoteNumber, status: q.quoteStatus, sentAt: q.sentAt, createdAt: q.createdAt, title: q.title || '',
      client: q.client?.name || 'Unknown', phone: phone(q.client), total: Number(q.amounts?.total) || 0, url: q.jobberWebUri,
    }));
    // Website-form requests have no title: read "What do you need done?" from the form
    // (one small aliased query for just those; answers never change, so they're kept in memory).
    const missing = requests.filter((r) => !r.title && !(r.id in formAnswerCache)).slice(0, 12);
    if (missing.length) {
      const q = missing.map((r, i) => `r${i}: request(id: "${r.id}") { requestDetails { form { sections(first: 6) { nodes { items(first: 15) { nodes { label ... on FormTextInput { answer } } } } } } } }`).join('\n');
      const fd = await jobberQueryRetry(`{ ${q} }`).catch(() => null);
      missing.forEach((r, i) => {
        const items = (fd?.[`r${i}`]?.requestDetails?.form?.sections?.nodes || []).flatMap((sec) => sec.items?.nodes || []);
        const need = items.find((it) => /need|service|interested|help/i.test(it.label || '') && String(it.answer || '').trim());
        formAnswerCache[r.id] = need ? String(need.answer).trim() : '';
      });
    }
    requests.forEach((r) => { if (!r.title && formAnswerCache[r.id]) r.need = formAnswerCache[r.id]; });
    leadsCache = { at: Date.now(), data: { requests, quotes } };
    // Catch-up for missed webhooks: anyone with an open request who isn't a Quo contact yet gets added.
    const openClients = new Map(d.requests.nodes.filter((r) => !['archived', 'converted'].includes(r.requestStatus) && r.client?.id).map((r) => [r.client.id, phone(r.client)]));
    const quoSync = [];
    for (const [id, ph] of [...openClients].slice(0, 40)) quoSync.push(await syncJobberClientToQuo(id, ph).catch((e) => ({ error: e.message })));
    const addedToQuo = quoSync.filter((x) => x?.created).map((x) => x.name);
    if (addedToQuo.length) console.log('[Leads] added to Quo:', addedToQuo.join(', '));
    return { requests, quotes, addedToQuo };
  }
}

const PLANS_KEY = 'jobber-plans-cache';
async function readSavedPlans() {
  try { const { data } = await getSupabaseAdmin().from('app_state').select('value').eq('key', PLANS_KEY).maybeSingle(); return data?.value || null; } catch { return null; }
}
async function savePlans(data) {
  try {
    const db = getSupabaseAdmin();
    const { data: org } = await db.from('app_state').select('org_id').eq('key', 'greenteam-lightsOrders').maybeSingle();
    await db.from('app_state').upsert({ key: PLANS_KEY, value: data, ...(org?.org_id ? { org_id: org.org_id } : {}), updated_at: new Date().toISOString() }, { onConflict: 'key' });
  } catch (e) { console.warn('[plans] save failed', e.message); }
}
let plansCache = null; // { data, time }
const PLANS_TTL = 10 * 60 * 1000;
const fmtAddress = (a) => {
  if (!a?.street1) return '';
  const street = [a.street1, a.street2].filter(Boolean).join(' ');
  return [street, a.city, [a.province, a.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
};

// ── Requests list (Jobber → Hub copy) ──
// Every Jobber request, saved in app_state so the Requests page opens instantly; refreshes every 5 min or on ?refresh=1.
const REQS_KEY = 'jobber-requests';
const REQS_TTL = 5 * 60 * 1000;
let reqsCache = null; // { data, time }
async function handleRequestsList(req, res) {
  const force = req.query.refresh === '1';
  // Not forced: answer instantly from the last copy (any age). The page asks again with refresh=1 in the background.
  if (!force && reqsCache) return res.json({ ...reqsCache.data, stale: Date.now() - reqsCache.time > REQS_TTL });
  const db = getSupabaseAdmin();
  if (!force) {
    try {
      const { data } = await db.from('app_state').select('value').eq('key', REQS_KEY).maybeSingle();
      if (data?.value?.requests) {
        reqsCache = { data: data.value, time: new Date(data.value.updatedAt || 0).getTime() };
        return res.json({ ...data.value, stale: true });
      }
    } catch { /* fall through to Jobber */ }
  }
  try {
    const nodes = [];
    let after = null;
    for (let i = 0; i < 30; i++) {
      const d = await jobberQueryRetry(`{ requests(first: 50${after ? `, after: "${after}"` : ''}) { nodes { id title requestStatus createdAt jobberWebUri phone email source
        client { id name phones { number primary } emails { address primary } }
        property { address { street1 street2 city province postalCode } }
        assessment { startAt completedAt } } pageInfo { hasNextPage endCursor } } }`);
      nodes.push(...(d.requests?.nodes || []));
      if (!d.requests?.pageInfo?.hasNextPage) break;
      after = d.requests.pageInfo.endCursor;
    }
    const pick = (list, k) => (list || []).find((x) => x.primary)?.[k] || list?.[0]?.[k] || '';
    const requests = nodes.map((r) => ({
      id: r.id,
      title: r.title || '',
      status: r.requestStatus,
      createdAt: r.createdAt,
      url: r.jobberWebUri,
      clientId: r.client?.id || null,
      client: r.client?.name || '',
      phone: r.phone || pick(r.client?.phones, 'number'),
      email: r.email || pick(r.client?.emails, 'address'),
      address: fmtAddress(r.property?.address),
      assessmentAt: r.assessment?.startAt || null,
      assessmentDoneAt: r.assessment?.completedAt || null,
      source: r.source || '',
    }));
    const payload = { requests, updatedAt: new Date().toISOString() };
    reqsCache = { data: payload, time: Date.now() };
    // Save (update the existing row; first time insert with the org id app_state rows use).
    try {
      const { data: row } = await db.from('app_state').select('key').eq('key', REQS_KEY).maybeSingle();
      if (row) await db.from('app_state').update({ value: payload, updated_at: payload.updatedAt }).eq('key', REQS_KEY);
      else {
        const { data: org } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
        await db.from('app_state').insert({ key: REQS_KEY, value: payload, org_id: org?.org_id, updated_at: payload.updatedAt });
      }
    } catch (e) { console.warn('[requests-list] save failed', e.message); }
    return res.json(payload);
  } catch (err) {
    console.error('[requests-list]', err.message);
    if (reqsCache) return res.json({ ...reqsCache.data, stale: true });
    return res.status(500).json({ error: err.message });
  }
}

// ── One request, full detail (Hub's request page) + the actions Jobber's buttons do ──
async function ownerOnly(req) {
  const db = getSupabaseAdmin();
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const { data: who } = token ? await db.auth.getUser(token) : { data: null };
  return who?.user?.user_metadata?.role === 'owner';
}
async function handleRequestDetail(req, res) {
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const id = String(req.query.id || '');
  if (!id || id.length > 200) return res.status(400).json({ error: 'id required' });
  try {
    const d = await jobberQueryRetry(`query($id: EncodedId!) { request(id: $id) {
      id title requestStatus createdAt jobberWebUri source phone email
      salesperson { name { full } }
      client { id name phones { number primary } emails { address primary } }
      property { address { street1 street2 city province postalCode } }
      assessment { id startAt endAt completedAt isComplete instructions }
      requestDetails { form { sections(first: 8) { nodes { label items(first: 20) { nodes { label ... on FormTextInput { answer } } } } } } }
      notes(first: 30) { nodes { ... on RequestNote { id message createdAt } ... on ClientNote { id message createdAt } } }
      quotes(first: 5) { nodes { id quoteNumber quoteStatus jobberWebUri amounts { total } } }
      jobs(first: 5) { nodes { id jobNumber jobStatus jobberWebUri total } }
    } }`, { id });
    const r = d.request;
    if (!r) return res.status(404).json({ error: 'Request not found in Jobber' });
    const pick = (list, k) => (list || []).find((x) => x.primary)?.[k] || list?.[0]?.[k] || '';
    let hubClientId = null;
    if (r.client?.id) {
      const { data: hc, error: hcErr } = await getSupabaseAdmin().from('clients').select('id').eq('external_id', r.client.id).limit(1);
      if (hcErr) console.warn('[request-detail] client lookup', hcErr.message);
      hubClientId = hc?.[0]?.id || null;
    }
    res.json({
      id: r.id, title: r.title || '', status: r.requestStatus, createdAt: r.createdAt, url: r.jobberWebUri, source: r.source || '',
      salesperson: r.salesperson?.name?.full || '',
      client: r.client?.name || '', clientId: r.client?.id || null, hubClientId,
      phone: r.phone || pick(r.client?.phones, 'number'), email: r.email || pick(r.client?.emails, 'address'),
      address: fmtAddress(r.property?.address),
      assessment: r.assessment || null,
      answers: (r.requestDetails?.form?.sections?.nodes || []).map((sec) => ({ label: sec.label || '', items: (sec.items?.nodes || []).map((it) => ({ label: it.label || '', answer: it.answer ?? '' })) })),
      notes: (r.notes?.nodes || []).filter((n) => n?.id).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')),
      quotes: r.quotes?.nodes || [], jobs: r.jobs?.nodes || [],
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
}
async function handleRequestAction(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const { id, op } = req.body || {};
  if (!id || String(id).length > 200) return res.status(400).json({ error: 'id required' });
  const run = async (q, vars, key) => {
    const d = await jobberQuery(q, vars);
    const e = d?.[key]?.userErrors?.[0]?.message;
    if (e) throw Object.assign(new Error(e), { status: 422 });
    return d[key];
  };
  try {
    if (op === 'archive' || op === 'unarchive') {
      const m = op === 'archive' ? 'requestArchive' : 'requestUnarchive';
      await run(`mutation($id: EncodedId!) { ${m}(requestId: $id) { userErrors { message } } }`, { id }, m);
    } else if (op === 'note') {
      const message = String(req.body.message || '').trim().slice(0, 5000);
      if (!message) return res.status(400).json({ error: 'Note is empty' });
      await run(`mutation($id: EncodedId!, $m: String!) { requestCreateNote(requestId: $id, input: { message: $m }) { userErrors { message } } }`, { id, m: message }, 'requestCreateNote');
    } else if (op === 'title') {
      const title = String(req.body.title || '').trim().slice(0, 255);
      await run(`mutation($id: EncodedId!, $t: String!) { requestEdit(requestId: $id, input: { title: $t }) { userErrors { message } } }`, { id, t: title }, 'requestEdit');
    } else if (op === 'assessment') {
      // date YYYY-MM-DD, time HH:MM (local, America/New_York), minutes long
      const date = String(req.body.date || ''); const time = String(req.body.time || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return res.status(400).json({ error: 'Pick a date and time' });
      const mins = Math.min(Math.max(Number(req.body.minutes) || 60, 15), 480);
      const [h, mi] = time.split(':').map(Number);
      const endM = h * 60 + mi + mins;
      const endTime = `${String(Math.floor(endM / 60) % 24).padStart(2, '0')}:${String(endM % 60).padStart(2, '0')}`;
      const tz = 'America/New_York';
      await run(`mutation($id: EncodedId!, $input: AssessmentCreateInput!) { assessmentCreate(requestId: $id, input: $input) { userErrors { message } } }`,
        { id, input: { instructions: String(req.body.instructions || '').slice(0, 2000) || undefined, schedule: { startAt: { date, time: `${time}:00`, timezone: tz }, endAt: { date, time: `${endTime}:00`, timezone: tz } } } }, 'assessmentCreate');
    } else if (op === 'assessment-complete') {
      const aid = String(req.body.assessmentId || '');
      await run(`mutation($a: EncodedId!) { assessmentComplete(assessmentId: $a) { userErrors { message } } }`, { a: aid }, 'assessmentComplete');
    } else {
      return res.status(400).json({ error: 'Unknown action' });
    }
    reqsCache = null; leadsCache = { at: 0, data: null };
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
}

// Exact map pin Jobber has for a client's first property (used for the Schedule shop address).
async function handleClientPin(req, res) {
  const id = String(req.query.id || '');
  if (!id || id.length > 200) return res.status(400).json({ error: 'id required' });
  try {
    const d = await jobberQueryRetry(`query($id: EncodedId!) { client(id: $id) { properties { address { street city province coordinates { latitudeString longitudeString } } } } }`, { id });
    const a = d.client?.properties?.[0]?.address;
    const lat = Number(a?.coordinates?.latitudeString); const lng = Number(a?.coordinates?.longitudeString);
    if (!lat || !lng) return res.status(404).json({ error: 'Jobber has no map pin for this client' });
    res.json({ address: [a.street, a.city, a.province].filter(Boolean).join(', '), lat, lng });
  } catch (err) { res.status(502).json({ error: err.message }); }
}

// ── Quotes list + detail (Jobber → Hub), same pattern as requests: instant saved copy, refresh in background ──
const QUOTES_KEY = 'jobber-quotes';
let quotesListCache = null; // { data, time }
async function saveAppState(key, value) {
  const db = getSupabaseAdmin();
  const { data: row } = await db.from('app_state').select('key').eq('key', key).maybeSingle();
  if (row) return db.from('app_state').update({ value, updated_at: new Date().toISOString() }).eq('key', key);
  const { data: org } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
  return db.from('app_state').insert({ key, value, org_id: org?.org_id, updated_at: new Date().toISOString() });
}
async function handleQuotesList(req, res) {
  const force = req.query.refresh === '1';
  if (!force && quotesListCache) return res.json({ ...quotesListCache.data, stale: true });
  if (!force) {
    try {
      const { data } = await getSupabaseAdmin().from('app_state').select('value').eq('key', QUOTES_KEY).maybeSingle();
      if (data?.value?.quotes) { quotesListCache = { data: data.value, time: Date.now() }; return res.json({ ...data.value, stale: true }); }
    } catch { /* fall through */ }
  }
  try {
    const nodes = [];
    let after = null;
    for (let i = 0; i < 30; i++) {
      const d = await jobberQueryRetry(`{ quotes(first: 50${after ? `, after: "${after}"` : ''}) { nodes { id quoteNumber title quoteStatus createdAt sentAt transitionedAt clientHubViewedAt jobberWebUri
        amounts { total } client { id name } property { address { street1 street2 city province postalCode } } salesperson { name { full } } }
        pageInfo { hasNextPage endCursor } } }`);
      nodes.push(...(d.quotes?.nodes || []));
      if (!d.quotes?.pageInfo?.hasNextPage) break;
      after = d.quotes.pageInfo.endCursor;
    }
    const quotes = nodes.map((q) => ({
      id: q.id, number: q.quoteNumber, title: q.title || '', status: q.quoteStatus, createdAt: q.createdAt, sentAt: q.sentAt,
      changedAt: q.transitionedAt, viewedAt: q.clientHubViewedAt, url: q.jobberWebUri, total: Number(q.amounts?.total || 0),
      clientId: q.client?.id || null, client: q.client?.name || '', address: fmtAddress(q.property?.address), salesperson: q.salesperson?.name?.full || '',
    }));
    const payload = { quotes, updatedAt: new Date().toISOString() };
    quotesListCache = { data: payload, time: Date.now() };
    saveAppState(QUOTES_KEY, payload).catch((e) => console.warn('[quotes-list] save', e.message));
    return res.json(payload);
  } catch (err) {
    console.error('[quotes-list]', err.message);
    if (quotesListCache) return res.json({ ...quotesListCache.data, stale: true });
    return res.status(500).json({ error: err.message });
  }
}
async function handleQuoteDetail(req, res) {
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const id = String(req.query.id || '');
  if (!id || id.length > 200) return res.status(400).json({ error: 'id required' });
  try {
    const d = await jobberQueryRetry(`query($id: EncodedId!) { quote(id: $id) {
      id quoteNumber title quoteStatus createdAt sentAt transitionedAt clientHubViewedAt jobberWebUri clientHubUri message
      amounts { subtotal total discountAmount taxAmount depositAmount }
      salesperson { name { full } }
      client { id name phones { number primary } emails { address primary } }
      property { id address { street1 street2 city province postalCode } }
      contractDisclaimer
      lineItems(first: 60) { nodes { id name description quantity unitPrice totalPrice optional textOnly sortOrder linkedProductOrService { id } } }
      notes(first: 30) { nodes { __typename ... on QuoteNote { id message createdAt pinned } ... on ClientNote { id message createdAt } } }
      jobs(first: 5) { nodes { id jobNumber jobStatus jobberWebUri } }
      request { id title }
    } }`, { id });
    const q = d.quote;
    if (!q) return res.status(404).json({ error: 'Quote not found in Jobber' });
    const pick = (list, k) => (list || []).find((x) => x.primary)?.[k] || list?.[0]?.[k] || '';
    let hubClientId = null;
    if (q.client?.id) { const { data: hc } = await getSupabaseAdmin().from('clients').select('id').eq('external_id', q.client.id).limit(1); hubClientId = hc?.[0]?.id || null; }
    res.json({
      id: q.id, number: q.quoteNumber, title: q.title || '', status: q.quoteStatus, createdAt: q.createdAt, sentAt: q.sentAt, changedAt: q.transitionedAt,
      viewedAt: q.clientHubViewedAt, url: q.jobberWebUri, clientHubUrl: q.clientHubUri, message: q.message || '', amounts: q.amounts || {},
      salesperson: q.salesperson?.name?.full || '', client: q.client?.name || '', clientId: q.client?.id || null, hubClientId,
      phone: pick(q.client?.phones, 'number'), email: pick(q.client?.emails, 'address'), address: fmtAddress(q.property?.address),
      disclaimer: q.contractDisclaimer || '', propertyId: q.property?.id || null,
      lineItems: (q.lineItems?.nodes || []).slice().sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)).map((l) => ({ id: l.id, name: l.name, description: l.description || '', qty: l.quantity, unit: l.unitPrice, total: l.totalPrice, optional: !!l.optional, textOnly: !!l.textOnly, productId: l.linkedProductOrService?.id || null })),
      view: await readQuoteLinks().then((ql) => ql.view[q.id] || null).catch(() => null),
      notes: (q.notes?.nodes || []).filter((n) => n?.id && n.__typename === 'QuoteNote').sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')),
      jobs: q.jobs?.nodes || [], request: q.request || null,
    });
  } catch (err) { res.status(502).json({ error: err.message }); }
}
// Jobber's quote templates (read-only in the API) → "Use a template" on Hub's New Quote.
let quoteTemplatesCache = null;
async function handleQuoteTemplates(req, res) {
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  if (quoteTemplatesCache && Date.now() - quoteTemplatesCache.at < 10 * 60 * 1000 && !req.query.refresh) return res.json(quoteTemplatesCache.data);
  try {
    // Kept small — a bigger query blows Jobber's cost limit and just comes back THROTTLED.
    const d = await jobberQueryRetry(`{ quoteTemplates(first: 25) { nodes { id name message disclaimer requiredDeposit { rate type }
      lineItems(first: 30) { nodes { name description quantity unitPrice optional textOnly } } } } }`);
    const data = { templates: (d.quoteTemplates?.nodes || []).filter((t) => !/^archive/i.test(t.name || '')).map((t) => ({ id: t.id, name: t.name, message: t.message || '', disclaimer: t.disclaimer || '',
      deposit: t.requiredDeposit?.type === 'Percent' || t.requiredDeposit?.type === 'PERCENT' ? t.requiredDeposit.rate : null,
      lineItems: (t.lineItems?.nodes || []).map((l) => ({ name: l.name, description: l.description || '', qty: l.quantity, unit: l.unitPrice, optional: !!l.optional, textOnly: !!l.textOnly, productId: null })) })) };
    quoteTemplatesCache = { at: Date.now(), data };
    res.json(data);
  } catch (err) { res.status(502).json({ error: err.message }); }
}

// Convert to Job: creates the job in Jobber from the quote (approved lines only) — visits are added after via the schedule API.
async function handleQuoteConvert(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const b = req.body || {};
  const id = String(b.id || '');
  if (!id) return res.status(400).json({ error: 'id required' });
  try {
    const d = await jobberQueryRetry(`query($id: EncodedId!) { quote(id: $id) { id title property { id } salesperson { id } amounts { subtotal discountAmount }
      lineItems(first: 100) { nodes { id name description quantity unitPrice unitCost optional textOnly sortOrder taxable linkedProductOrService { id } } } } }`, { id });
    const q = d.quote;
    if (!q?.property?.id) return res.status(400).json({ error: 'Quote has no property' });
    const ql = await readQuoteLinks();
    const picked = new Set((ql.responses[id]?.optional || []).map((x) => x.id));
    const include = new Set(Array.isArray(b.lineIds) ? b.lineIds : []);
    const lines = (q.lineItems?.nodes || []).slice().sort((a, c) => (a.sortOrder ?? 0) - (c.sortOrder ?? 0))
      .filter((l) => (include.size ? include.has(l.id) : (!l.optional || picked.has(l.id))))
      .map((l, i) => ({ name: l.name, description: l.description || '', quantity: l.textOnly ? 1 : Number(l.quantity) || 1, unitPrice: l.textOnly ? 0 : Number(l.unitPrice) || 0,
        totalPrice: l.textOnly ? 0 : Math.round((Number(l.quantity) || 1) * (Number(l.unitPrice) || 0) * 100) / 100, unitCost: Number(l.unitCost) || 0,
        saveToProductsAndServices: false, quoteLineItemId: l.id, sortOrder: i, ...(l.linkedProductOrService?.id ? { productOrServiceId: l.linkedProductOrService.id } : {}) }));
    // Jobs have no discount field in the API — carry the quote's discount as a negative line, same total as Jobber's convert.
    const disc = Number(q.amounts?.discountAmount) || 0; const sub = Number(q.amounts?.subtotal) || 0;
    if (disc > 0 && sub > 0) {
      const pctOff = disc / sub;
      const base = lines.reduce((n, l) => n + (l.totalPrice || 0), 0);
      const off = Math.round(base * pctOff * 100) / 100;
      if (off > 0) lines.push({ name: `Discount (${Math.round(pctOff * 1000) / 10}%)`, description: '', quantity: 1, unitPrice: -off, totalPrice: -off, saveToProductsAndServices: false, sortOrder: lines.length });
    }
    const input = {
      propertyId: q.property.id, quoteId: q.id, title: String(b.title || q.title || '').slice(0, 255),
      ...(q.salesperson?.id ? { salespersonId: q.salesperson.id } : {}),
      ...(b.instructions ? { instructions: String(b.instructions).slice(0, 4000) } : {}),
      invoicing: { invoicingType: 'FIXED_PRICE', invoicingSchedule: b.remindInvoice === false ? 'NEVER' : 'ON_COMPLETION' },
      scheduling: { createVisits: false, notifyTeam: false },
      lineItems: lines,
    };
    const r = await jobberQuery('mutation($input: JobCreateAttributes!) { jobCreate(input: $input) { job { id jobNumber jobberWebUri total } userErrors { message path } } }', { input });
    const ue = (r.jobCreate?.userErrors || []).map((e) => e.message).join('; ');
    if (ue || !r.jobCreate?.job) throw new Error(ue || 'Jobber did not create the job');
    quotesListCache = null;
    res.json({ ok: true, job: r.jobCreate.job });
  } catch (err) { res.status(502).json({ error: err.message }); }
}

// Hub-owned status: mark approved / awaiting / clear (Jobber's API can't change quote status).
async function handleQuoteHubStatus(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const { id, status } = req.body || {};
  if (!id) return res.status(400).json({ error: 'id required' });
  const ql = await readQuoteLinks();
  const now = new Date().toISOString();
  if (status === 'approved') ql.responses[id] = { status: 'approved', at: now, name: 'Jude (marked approved)', marked: true, optional: ql.responses[id]?.optional || [] };
  else if (status === 'awaiting') { delete ql.responses[id]; ql.sent = { ...ql.sent, [id]: ql.sent[id] || { at: now, via: 'marked' } }; }
  else if (status === 'clear') { delete ql.responses[id]; }
  else return res.status(400).json({ error: 'Bad status' });
  await saveAppState(QL_KEY, ql);
  const m = status === 'approved' ? '✅ Marked approved in Hub' : status === 'awaiting' ? '⏳ Marked awaiting response in Hub' : '↩︎ Hub approval cleared';
  await jobberQuery('mutation($id: EncodedId!, $m: String!) { quoteCreateNote(quoteId: $id, input: { message: $m }) { userErrors { message } } }', { id, m }).catch(() => {});
  quotesListCache = null;
  res.json({ ok: true });
}

// Edit an existing quote in Jobber from Hub: header fields + add / change / delete / reorder lines.
async function handleQuoteUpdate(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const b = req.body || {};
  const id = String(b.id || '');
  if (!id || id.length > 200) return res.status(400).json({ error: 'id required' });
  const errs = (p) => (p?.userErrors || []).map((e) => e.message).join('; ');
  try {
    const cur = await jobberQueryRetry('query($id: EncodedId!) { quote(id: $id) { lineItems(first: 100) { nodes { id } } } }', { id });
    const curIds = new Set((cur.quote?.lineItems?.nodes || []).map((l) => l.id));
    const lines = (Array.isArray(b.lineItems) ? b.lineItems : []).filter((l) => String(l.name || '').trim()).slice(0, 60);
    if (!lines.length) return res.status(400).json({ error: 'Add at least one line item' });
    const keep = new Set(lines.filter((l) => l.id && curIds.has(l.id)).map((l) => l.id));
    // 1) delete lines that were removed
    const del = [...curIds].filter((x) => !keep.has(x));
    if (del.length) {
      const d = await jobberQuery('mutation($id: EncodedId!, $ids: [EncodedId!]!) { quoteDeleteLineItems(quoteId: $id, lineItemIds: $ids) { userErrors { message } } }', { id, ids: del });
      if (errs(d.quoteDeleteLineItems)) throw new Error(errs(d.quoteDeleteLineItems));
    }
    // 2) create new lines, remember their new ids in order
    const newIds = {};
    for (const [i, l] of lines.entries()) {
      if (l.id && keep.has(l.id)) continue;
      if (l.textOnly) {
        const d = await jobberQuery('mutation($id: EncodedId!, $li: [QuoteCreateTextLineItemAttributes!]!) { quoteCreateTextLineItems(quoteId: $id, lineItems: $li) { createdLineItems { id } userErrors { message } } }',
          { id, li: [{ name: String(l.name).slice(0, 255), description: String(l.description || '') }] });
        if (errs(d.quoteCreateTextLineItems)) throw new Error(errs(d.quoteCreateTextLineItems));
        newIds[i] = d.quoteCreateTextLineItems.createdLineItems?.[0]?.id;
      } else {
        const qty = Number(l.quantity) || 1; const unit = Number(l.unitPrice) || 0;
        const d = await jobberQuery('mutation($id: EncodedId!, $li: [QuoteCreateLineItemAttributes!]!) { quoteCreateLineItems(quoteId: $id, lineItems: $li) { createdLineItems { id } userErrors { message } } }',
          { id, li: [{ name: String(l.name).slice(0, 255), description: String(l.description || ''), quantity: qty, unitPrice: unit, totalPrice: Math.round(qty * unit * 100) / 100, optional: !!l.optional, saveToProductsAndServices: false, ...(l.productOrServiceId ? { productOrServiceId: l.productOrServiceId } : {}) }] });
        if (errs(d.quoteCreateLineItems)) throw new Error(errs(d.quoteCreateLineItems));
        newIds[i] = d.quoteCreateLineItems.createdLineItems?.[0]?.id;
      }
    }
    // 3) edit every line (values + order)
    const edits = lines.map((l, i) => {
      const lineItemId = keep.has(l.id) ? l.id : newIds[i];
      if (!lineItemId) return null;
      if (l.textOnly) return { lineItemId, name: String(l.name).slice(0, 255), description: String(l.description || ''), sortOrder: i };
      const qty = Number(l.quantity) || 1; const unit = Number(l.unitPrice) || 0;
      return { lineItemId, name: String(l.name).slice(0, 255), description: String(l.description || ''), quantity: qty, unitPrice: unit, totalPrice: Math.round(qty * unit * 100) / 100, optional: !!l.optional, sortOrder: i };
    }).filter(Boolean);
    const e = await jobberQuery('mutation($id: EncodedId!, $li: [QuoteEditLineItemAttributes!]!) { quoteEditLineItems(quoteId: $id, lineItems: $li) { userErrors { message } } }', { id, li: edits });
    if (errs(e.quoteEditLineItems)) throw new Error(errs(e.quoteEditLineItems));
    // 4) header fields
    const cv = b.clientView && typeof b.clientView === 'object' ? b.clientView : null;
    const attrs = {
      title: String(b.title || '').slice(0, 255), message: String(b.message || ''), contractDisclaimer: String(b.disclaimer || ''),
      ...(b.quoteNumber ? { quoteNumber: String(b.quoteNumber) } : {}),
      discount: { rate: Math.max(0, Math.min(100, Number(b.discountPercent) || 0)), type: 'Percent' },
      deposit: { rate: Math.max(0, Math.min(100, Number(b.depositPercent) || 0)), type: 'Percent' },
      ...(cv ? { clientViewOptions: { showLineItemQty: !!cv.showLineItemQty, showLineItemUnitCosts: !!cv.showLineItemUnitCosts, showLineItemTotalCosts: !!cv.showLineItemTotalCosts, showTotals: !!cv.showTotals } } : {}),
    };
    const h = await jobberQuery('mutation($id: EncodedId!, $a: QuoteEditAttributes!) { quoteEdit(quoteId: $id, attributes: $a) { quote { id quoteNumber amounts { total } } userErrors { message } } }', { id, a: attrs });
    if (errs(h.quoteEdit)) throw new Error(errs(h.quoteEdit));
    if (cv) { const ql = await readQuoteLinks(); ql.view = { ...ql.view, [id]: { qty: !!cv.showLineItemQty, unit: !!cv.showLineItemUnitCosts, line: !!cv.showLineItemTotalCosts, totals: !!cv.showTotals } }; await saveAppState(QL_KEY, ql).catch(() => {}); }
    quotesListCache = null;
    res.json({ ok: true, id, number: h.quoteEdit.quote?.quoteNumber, total: h.quoteEdit.quote?.amounts?.total });
  } catch (err) { res.status(502).json({ error: err.message }); }
}

async function handleQuoteAction(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const { id, op } = req.body || {};
  if (!id || String(id).length > 200) return res.status(400).json({ error: 'id required' });
  try {
    let key; let d;
    if (op === 'archive') {
      key = 'quoteArchive';
      d = await jobberQuery('mutation($id: EncodedId!) { quoteArchive(id: $id) { userErrors { message } } }', { id });
    } else if (op === 'note-edit' || op === 'note-pin') {
      const noteId = String(req.body.noteId || '');
      if (!noteId) return res.status(400).json({ error: 'noteId required' });
      key = 'quoteEditNote';
      const input = op === 'note-pin' ? { noteId, pinned: !!req.body.pinned } : { noteId, message: String(req.body.message || '').trim().slice(0, 5000) };
      if (op === 'note-edit' && !input.message) return res.status(400).json({ error: 'Note is empty' });
      d = await jobberQuery('mutation($input: QuoteEditNoteInput!) { quoteEditNote(input: $input) { userErrors { message } } }', { input });
    } else if (op === 'note') {
      const message = String(req.body.message || '').trim().slice(0, 5000);
      if (!message) return res.status(400).json({ error: 'Note is empty' });
      key = 'quoteCreateNote';
      d = await jobberQuery('mutation($id: EncodedId!, $m: String!) { quoteCreateNote(quoteId: $id, input: { message: $m }) { userErrors { message } } }', { id, m: message });
    } else return res.status(400).json({ error: 'Unknown action' });
    const e = d?.[key]?.userErrors?.[0]?.message;
    if (e) return res.status(422).json({ error: e });
    quotesListCache = null;
    res.json({ ok: true });
  } catch (err) { res.status(502).json({ error: err.message }); }
}

// ── New quote (Hub → Jobber) ──
let productsCache = null; // { at, data }
async function handleProducts(req, res) {
  const all = req.query.all === '1';
  if (productsCache && Date.now() - productsCache.at < 30 * 60e3 && req.query.refresh !== '1') {
    return res.json({ items: all ? productsCache.data.items : productsCache.data.items.filter((p) => p.visible) });
  }
  try {
    const d = await jobberQueryRetry(`{ products(first: 300) { nodes { id name description category visible taxable defaultUnitCost internalUnitCost markup durationMinutes
      lastQuoteLineItem { unitPrice } lastJobLineItem { unitPrice } } } }`);
    const items = (d.products?.nodes || []).map((p) => ({
      id: p.id, name: p.name, description: p.description || '', category: p.category, taxable: !!p.taxable, visible: p.visible !== false,
      unitPrice: Number(p.defaultUnitCost) || 0, cost: Number(p.internalUnitCost) || 0, markup: Number(p.markup) || 0, duration: p.durationMinutes || 60,
      lastPrice: Number(p.lastQuoteLineItem?.unitPrice) || Number(p.lastJobLineItem?.unitPrice) || 0,
      // What a new quote line fills in: Jobber's unit price, or what you last charged if that's blank.
      price: Number(p.defaultUnitCost) || Number(p.lastQuoteLineItem?.unitPrice) || Number(p.lastJobLineItem?.unitPrice) || 0,
    })).sort((a, b) => a.name.localeCompare(b.name));
    productsCache = { at: Date.now(), data: { items } };
    res.json({ items: all ? items : items.filter((p) => p.visible) });
  } catch (err) { res.status(502).json({ error: err.message }); }
}
async function handleProductSave(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 255);
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const input = {
    name, description: String(b.description || '').slice(0, 4000), category: b.category === 'PRODUCT' ? 'PRODUCT' : 'SERVICE',
    defaultUnitCost: Math.max(0, Number(b.unitPrice) || 0), internalUnitCost: Math.max(0, Number(b.cost) || 0), markup: Number(b.markup) || 0,
    taxable: !!b.taxable, durationMinutes: Math.max(0, Math.round(Number(b.duration) || 0)),
  };
  try {
    let d; let key;
    if (b.id) {
      key = 'productsAndServicesEdit';
      d = await jobberQuery('mutation($id: EncodedId!, $in: ProductsAndServicesEditInput!) { productsAndServicesEdit(productOrServiceId: $id, input: $in) { productOrService { id } userErrors { message } } }', { id: b.id, in: { ...input, visible: b.visible !== false } });
    } else {
      key = 'productsAndServicesCreate';
      d = await jobberQuery('mutation($in: ProductsAndServicesInput!) { productsAndServicesCreate(input: $in) { productOrService { id } userErrors { message } } }', { in: input });
    }
    const e = d?.[key]?.userErrors?.[0]?.message;
    if (e) return res.status(422).json({ error: e });
    productsCache = null;
    res.json({ ok: true, id: d[key]?.productOrService?.id });
  } catch (err) { res.status(502).json({ error: err.message }); }
}
async function handleClientProperties(req, res) {
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const id = String(req.query.id || '');
  if (!id || id.length > 200) return res.status(400).json({ error: 'id required' });
  try {
    const d = await jobberQueryRetry(`query($id: EncodedId!) { client(id: $id) { id name
      phones { number primary } emails { address primary }
      properties { id address { street1 street2 city province postalCode } }
      requests(first: 15) { nodes { id title requestStatus createdAt } } } }`, { id });
    const c = d.client;
    if (!c) return res.status(404).json({ error: 'Client not found in Jobber' });
    const pick = (list, k) => (list || []).find((x) => x.primary)?.[k] || list?.[0]?.[k] || '';
    res.json({
      id: c.id, name: c.name, phone: pick(c.phones, 'number'), email: pick(c.emails, 'address'),
      properties: (c.properties || []).map((p) => ({ id: p.id, address: fmtAddress(p.address) })),
      requests: (c.requests?.nodes || []).filter((r) => !['converted', 'archived'].includes(r.requestStatus)).map((r) => ({ id: r.id, title: r.title || 'Request', status: r.requestStatus, createdAt: r.createdAt })),
    });
  } catch (err) { res.status(502).json({ error: err.message }); }
}
async function handleQuoteCreate(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const b = req.body || {};
  if (!b.clientId || !b.propertyId) return res.status(400).json({ error: 'Pick a client and property' });
  const lines = (Array.isArray(b.lineItems) ? b.lineItems : []).filter((l) => String(l.name || '').trim()).slice(0, 60).map((l) => {
    const qty = Number(l.quantity) || 1; const unit = Number(l.unitPrice) || 0;
    return {
      name: String(l.name).trim().slice(0, 255), description: String(l.description || '').slice(0, 4000),
      quantity: qty, unitPrice: unit, totalPrice: Math.round(qty * unit * 100) / 100,
      ...(l.productOrServiceId ? { productOrServiceId: l.productOrServiceId } : {}), ...(l.optional ? { optional: true } : {}),
      ...(l.textOnly ? { textOnly: true, quantity: 1, unitPrice: 0, totalPrice: 0 } : {}),
      saveToProductsAndServices: false,
    };
  });
  if (!lines.length) return res.status(400).json({ error: 'Add at least one line item' });
  const attributes = {
    clientId: b.clientId, propertyId: b.propertyId,
    ...(b.requestId ? { requestId: b.requestId } : {}),
    ...(String(b.title || '').trim() ? { title: String(b.title).trim().slice(0, 255) } : {}),
    ...(String(b.message || '').trim() ? { message: String(b.message).slice(0, 4000) } : {}),
    ...(Number(b.depositPercent) > 0 ? { deposit: { rate: Math.min(100, Number(b.depositPercent)), type: 'Percent' } } : {}),
    ...(Number(b.discountPercent) > 0 ? { discount: { rate: Math.min(100, Number(b.discountPercent)), type: 'Percent' } } : {}),
    ...(Number(b.quoteNumber) > 0 ? { quoteNumber: Math.floor(Number(b.quoteNumber)) } : {}),
    ...(b.salespersonId ? { salespersonId: b.salespersonId } : {}),
    ...(String(b.disclaimer || '').trim() ? { contractDisclaimer: String(b.disclaimer).slice(0, 4000) } : {}),
    ...(b.awaiting ? { transitionQuoteTo: 'AWAITING_RESPONSE' } : {}),
    ...(b.clientView && typeof b.clientView === 'object' ? { clientViewOptions: {
      showLineItemQty: !!b.clientView.showLineItemQty, showLineItemUnitCosts: !!b.clientView.showLineItemUnitCosts,
      showLineItemTotalCosts: !!b.clientView.showLineItemTotalCosts, showTotals: !!b.clientView.showTotals } } : {}),
    lineItems: lines,
  };
  try {
    if (!attributes.salespersonId) { // default salesperson = the account owner (Jude), like Jobber does
      const u = await jobberQuery('{ users(first: 30) { nodes { id isAccountOwner } } }').catch(() => null);
      const owner = (u?.users?.nodes || []).find((x) => x.isAccountOwner);
      if (owner) attributes.salespersonId = owner.id;
    }
    const r = await jobberQuery('mutation($a: QuoteCreateAttributes!) { quoteCreate(attributes: $a) { quote { id quoteNumber jobberWebUri amounts { total } } userErrors { message path } } }', { a: attributes });
    const e = r?.quoteCreate?.userErrors?.[0];
    if (e) return res.status(422).json({ error: e.message });
    const q = r.quoteCreate.quote;
    const note = String(b.note || '').trim();
    if (note) await jobberQuery('mutation($id: EncodedId!, $m: String!) { quoteCreateNote(quoteId: $id, input: { message: $m }) { userErrors { message } } }', { id: q.id, m: note.slice(0, 5000) }).catch(() => {});
    quotesListCache = null;
    if (b.clientView && typeof b.clientView === 'object') {
      // Jobber's API won't read client view back, so Hub keeps a copy for its own quote page.
      const ql = await readQuoteLinks(); ql.view = { ...(ql.view || {}), [q.id]: { qty: !!b.clientView.showLineItemQty, unit: !!b.clientView.showLineItemUnitCosts, line: !!b.clientView.showLineItemTotalCosts, totals: !!b.clientView.showTotals } };
      await saveAppState(QL_KEY, ql).catch(() => {});
    }
    res.json({ ok: true, id: q.id, number: q.quoteNumber, url: q.jobberWebUri, total: q.amounts?.total });
  } catch (err) { res.status(502).json({ error: err.message }); }
}

// ── Hub quote links + approvals (Jude's way: client approves on a Hub page, texted from Quo) ──
// app_state 'quote-links' = { byToken: { token: quoteId }, byQuote: { quoteId: token }, responses: { quoteId: { status, at, name, note } } }
const QL_KEY = 'quote-links';
async function readQuoteLinks() {
  const { data } = await getSupabaseAdmin().from('app_state').select('value').eq('key', QL_KEY).maybeSingle();
  const v = data?.value || {};
  return { byToken: v.byToken || {}, byQuote: v.byQuote || {}, responses: v.responses || {}, sent: v.sent || {}, view: v.view || {} };
}
const siteOrigin = (req) => (process.env.VERCEL ? 'https://hub.heyjudeslawncare.com' : `http://${req.headers.host}`);
async function handleQuoteLink(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const id = String(req.body?.id || '');
  if (!id || id.length > 200) return res.status(400).json({ error: 'id required' });
  const ql = await readQuoteLinks();
  let token = ql.byQuote[id];
  if (!token) {
    token = crypto.randomBytes(12).toString('base64url');
    ql.byToken[token] = id; ql.byQuote[id] = token;
    await saveAppState(QL_KEY, ql);
  }
  const url = process.env.VERCEL ? `https://hub.heyjudeslawncare.com/q/${token}` : `${siteOrigin(req)}/api/jobber-data?action=quote-page&token=${token}`;
  res.json({ token, url, response: ql.responses[id] || null, sent: ql.sent[id] || null });
}
async function handleQuoteResponses(req, res) {
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const ql = await readQuoteLinks();
  res.json({ responses: Object.fromEntries(Object.entries(ql.responses).map(([k, v]) => [k, { ...v, signature: undefined }])), sent: ql.sent });
}
async function loadPublicQuote(quoteId) {
  const d = await jobberQueryRetry(`query($id: EncodedId!) { quote(id: $id) { id quoteNumber title quoteStatus message contractDisclaimer createdAt
    amounts { subtotal discountAmount taxAmount total depositAmount }
    client { firstName name } property { address { street1 street2 city province postalCode } }
    lineItems(first: 60) { nodes { id name description quantity unitPrice totalPrice optional textOnly } } } }`, { id: quoteId });
  return d.quote;
}
const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (n) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
async function handleQuotePage(req, res) {
  const token = String(req.query.token || req.body?.token || '');
  if (!/^[A-Za-z0-9_-]{10,40}$/.test(token)) return res.status(404).send('Not found');
  const ql = await readQuoteLinks();
  const quoteId = ql.byToken[token];
  if (!quoteId) return res.status(404).send('This quote link is no longer active. Text us at (803) 902-7447.');
  if (req.method === 'POST') {
    const b = req.body || {};
    const status = b.decision === 'approve' ? 'approved' : b.decision === 'changes' ? 'changes' : null;
    if (!status) return res.status(400).json({ error: 'Bad decision' });
    const name = String(b.name || '').trim().slice(0, 80);
    const note = String(b.note || '').trim().slice(0, 2000);
    const signature = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(String(b.signature || '')) && String(b.signature).length < 300000 ? String(b.signature) : '';
    if (status === 'approved' && name.length < 2 && !signature) return res.status(400).json({ error: 'Type your name or sign to approve' });
    if (status === 'changes' && !note) return res.status(400).json({ error: 'Tell us what to change' });
    const picks = Array.isArray(b.optional) ? b.optional.map(String).slice(0, 30) : [];
    let extras = [];
    if (status === 'approved' && picks.length) {
      try { const qq = await loadPublicQuote(quoteId); extras = (qq?.lineItems?.nodes || []).filter((l) => l.optional && picks.includes(l.id)).map((l) => ({ id: l.id, name: l.name, total: l.totalPrice })); } catch { /* ignore */ }
    }
    ql.responses[quoteId] = { status, at: new Date().toISOString(), name: name || (signature ? 'signature' : ''), signed: !!signature, signature, optional: extras, total: Number(b.total) || null };
    await saveAppState(QL_KEY, ql);
    quotesListCache = null;
    const msg = status === 'approved' ? `✅ Approved via Hub link by ${name || 'signature (signed on screen)'}${extras.length ? ` — added optional: ${extras.map((x) => `${x.name} (${usd(x.total)})`).join(', ')}` : ''}${b.total ? ` — total ${usd(b.total)}` : ''}${note ? ` — "${note}"` : ''}` : `✏️ Changes requested via Hub link${name ? ` by ${name}` : ''}: ${note}`;
    await jobberQuery('mutation($id: EncodedId!, $m: String!) { quoteCreateNote(quoteId: $id, input: { message: $m }) { userErrors { message } } }', { id: quoteId, m: msg }).catch(() => {});
    return res.json({ ok: true, status });
  }
  let q;
  try { q = await loadPublicQuote(quoteId); } catch { return res.status(502).send('Could not load this quote right now. Please try again in a minute.'); }
  if (!q) return res.status(404).send('Quote not found.');
  const resp = ql.responses[quoteId] || null;
  const view = ql.view[quoteId] || { qty: false, unit: false, line: true, totals: true }; // Jobber's defaults
  const a = q.amounts || {};
  const addr = fmtAddress(q.property?.address);
  const done = resp?.status === 'approved' || ['approved', 'converted'].includes(q.quoteStatus);
  const chosen = new Set((resp?.optional || []).map((x) => x.id));
  const qtyLine = (l) => {
    const parts = [];
    if (view.qty) parts.push(`Qty ${esc(l.quantity)}`);
    if (view.unit) parts.push(`${usd(l.unitPrice)} each`);
    return parts.length ? `<p class="q">${parts.join(' · ')}</p>` : '';
  };
  const rows = (q.lineItems?.nodes || []).map((l) => {
    if (l.textOnly) return `<div class="li text">${esc(l.description || l.name).replace(/\n/g, '<br>')}</div>`;
    const amt = view.line ? `<span class="amt">${usd(l.totalPrice)}</span>` : '';
    const desc = l.description ? `<p>${esc(l.description).replace(/\n/g, '<br>')}</p>` : '';
    if (l.optional) {
      const on = chosen.has(l.id);
      return `<label class="li opt${done ? ' locked' : ''}"><div class="lt"><input type="checkbox" class="pick" data-id="${esc(l.id)}" data-total="${Number(l.totalPrice) || 0}" ${on ? 'checked' : ''} ${done ? 'disabled' : ''}><b>${esc(l.name)}</b><span class="tag">Optional</span>${amt}</div>${desc}${qtyLine(l)}</label>`;
    }
    return `<div class="li"><div class="lt"><b>${esc(l.name)}</b>${amt}</div>${desc}${qtyLine(l)}</div>`;
  }).join('');
  const hasOpt = (q.lineItems?.nodes || []).some((l) => l.optional && !l.textOnly);
  const baseTotal = Number(a.total) || 0;
  const pickedTotal = (resp?.optional || []).reduce((n, x) => n + (Number(x.total) || 0), 0);
  const logo = 'https://assets.cdn.filesafe.space/Umlo2UnfqbijiGqNU6g2/media/6a0c9c767f72486315221b19.png'; // same logo as the Hub sidebar
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Your quote from Hey Jude's</title><meta name="robots" content="noindex">
<meta property="og:title" content="Your quote from Hey Jude's Lawn Care"><meta property="og:description" content="${esc(q.title || 'Tap to view and approve')}">
<style>
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,system-ui,Segoe UI,Roboto,sans-serif;background:#f4f6f3;color:#16211a}
.w{max-width:640px;margin:0 auto;padding:20px 16px 60px}.hd{display:flex;justify-content:center;margin:8px 0 18px}.hd img{height:84px;max-width:90%;object-fit:contain}
.card{background:#fff;border-radius:16px;padding:20px;box-shadow:0 1px 3px rgba(0,0,0,.08);margin-bottom:14px}
h1{font-size:24px;margin:0 0 4px}.mut{color:#6b766e;font-size:14px;margin:0}.li{padding:12px 0;border-top:1px solid #eef0ed}.li:first-child{border-top:0}
.lt{display:flex;gap:8px;align-items:baseline}.lt b{flex:1}.amt{font-weight:700}.li p{margin:4px 0 0;color:#525d55;font-size:14px;line-height:1.45}.li .q{color:#8a948c;font-size:13px}
.li.text{color:#525d55;font-size:14px}label.opt{display:block;cursor:pointer;border-radius:10px}label.opt .pick{width:22px;height:22px;accent-color:#7DC243;margin:0 4px 0 0;flex:none;align-self:center}label.opt:has(.pick:not(:checked)) b,label.opt:has(.pick:not(:checked)) .amt{color:#8a948c}.hint{font-size:13px;color:#4d7c0f;margin:8px 0 0}.tag{font-size:11px;background:#eef4e6;color:#4d7c0f;border-radius:99px;padding:2px 8px;font-weight:600}
.tot{display:flex;justify-content:space-between;padding:4px 0;font-size:15px;color:#525d55}.tot.big{font-size:22px;font-weight:800;color:#16211a;border-top:2px solid #16211a;margin-top:6px;padding-top:10px}
.btn{display:block;width:100%;border:0;border-radius:12px;padding:16px;font-size:17px;font-weight:800;cursor:pointer;margin-top:10px}
.go{background:#7DC243;color:#0d1a05}.ghost{background:#fff;color:#16211a;border:2px solid #d8ddd6}input,textarea{width:100%;border:2px solid #d8ddd6;border-radius:10px;padding:12px;font-size:16px;font-family:inherit;margin-top:8px}
.ok{background:#eaf6dc;border:2px solid #7DC243;border-radius:14px;padding:18px;text-align:center}.ok b{font-size:20px;display:block;margin-bottom:4px}
.tabs{display:flex;gap:6px;margin-top:10px}.tabs button{flex:1;border:2px solid #d8ddd6;background:#fff;border-radius:10px;padding:10px;font-weight:700;font-size:15px;cursor:pointer;color:#16211a}.tabs .on{border-color:#7DC243;background:#eaf6dc}#sigwrap{position:relative;margin-top:8px}#sig{width:100%;height:150px;border:2px dashed #b9c2b6;border-radius:10px;background:#fff;touch-action:none}.clr{position:absolute;top:6px;right:8px;border:0;background:none;color:#6b766e;font-weight:600;cursor:pointer}.sigimg{max-height:70px;display:block;margin:6px auto 0}@media print{#act,.hint{display:none!important}body{background:#fff}.card{box-shadow:none;border:1px solid #ddd}}.small{font-size:12px;color:#8a948c;line-height:1.5}.err{color:#c0392b;font-size:14px;margin-top:8px}[hidden]{display:none!important}
</style></head><body><div class="w">
<div class="hd"><img src="${logo}" alt="Hey Jude's Lawn Care" onerror="this.remove()"></div>
<div class="card"><p class="mut">Quote #${esc(q.quoteNumber)} · for ${esc(q.client?.firstName || q.client?.name || '')}</p><h1>${esc(q.title || 'Your quote')}</h1>${addr ? `<p class="mut">${esc(addr)}</p>` : ''}</div>
${q.message ? `<div class="card"><p style="margin:0;white-space:pre-wrap;line-height:1.5">${esc(q.message)}</p></div>` : ''}
<div class="card">${rows}
${hasOpt && !done ? '<p class="hint">Tap an optional item to add it to your quote.</p>' : ''}
${view.totals ? `<div style="margin-top:10px">${a.subtotal != null && a.subtotal !== a.total ? `<div class="tot"><span>Subtotal</span><span>${usd(a.subtotal)}</span></div>` : ''}${a.discountAmount ? `<div class="tot"><span>Discount</span><span>−${usd(a.discountAmount)}</span></div>` : ''}${a.taxAmount ? `<div class="tot"><span>Tax</span><span>${usd(a.taxAmount)}</span></div>` : ''}
<div class="tot" id="addrow" ${pickedTotal ? '' : 'hidden'}><span>Optional items added</span><span id="addamt">+${usd(pickedTotal)}</span></div>
<div class="tot big"><span>Total</span><span id="total">${usd(baseTotal + pickedTotal)}</span></div>${a.depositAmount ? `<div class="tot"><span>Deposit to book</span><span>${usd(a.depositAmount)}</span></div>` : ''}</div>` : ''}</div>
<div class="card" id="act">
${done ? `<div class="ok"><b>✅ Approved — thank you${resp?.name && !resp.signed ? `, ${esc(resp.name.split(' ')[0])}` : ''}!</b>${resp?.signature ? `<img class="sigimg" src="${resp.signature}" alt="signature">` : ''}We'll text you to lock in your date.</div>`
  : resp?.status === 'changes' ? `<div class="ok" style="background:#fff7e6;border-color:#f0b429"><b>Got it — changes requested.</b>Jude will send an updated quote soon.</div>`
  : `<div id="choose"><button class="btn go" onclick="show('ap')">Approve quote</button><button class="btn ghost" onclick="show('ch')">Request changes</button></div>
<div id="ap" hidden><b>Approve this quote</b>
<div class="tabs"><button type="button" id="tb-type" class="on" onclick="mode('type')">Type name</button><button type="button" id="tb-sign" onclick="mode('sign')">Sign</button></div>
<input id="nm" placeholder="Type your full name" autocomplete="name">
<div id="sigwrap" hidden><canvas id="sig" width="600" height="180"></canvas><button type="button" class="clr" onclick="clearSig()">Clear</button></div><button class="btn go" id="apbtn" onclick="send('approve')">Approve${view.totals ? ` ${usd(baseTotal)}` : ''}</button><button class="btn ghost" onclick="show('choose')">Back</button></div>
<div id="ch" hidden><b>What would you like changed?</b><textarea id="chn" rows="4" placeholder="Tell Jude what to change"></textarea><input id="chnm" placeholder="Your name (optional)"><button class="btn go" onclick="send('changes')">Send to Jude</button><button class="btn ghost" onclick="show('choose')">Back</button></div>
<p class="err" id="err"></p>`}
</div>
${q.contractDisclaimer ? `<p class="small">${esc(q.contractDisclaimer)}</p>` : ''}
<p class="small">Questions? Text or call us at <a href="sms:8039027447">(803) 902-7447</a>.</p>
</div><script>
if(/[?&]print=1/.test(location.search))window.addEventListener('load',function(){setTimeout(function(){window.print()},400)});
var BASE=${baseTotal};function fmt(n){return '$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});}
function picks(){return Array.prototype.slice.call(document.querySelectorAll('.pick:checked'));}
function retotal(){var add=picks().reduce(function(n,x){return n+Number(x.dataset.total)},0);var t=document.getElementById('total');if(t)t.textContent=fmt(BASE+add);var r=document.getElementById('addrow');if(r){r.hidden=!add;document.getElementById('addamt').textContent='+'+fmt(add);}var b=document.getElementById('apbtn');if(b&&t)b.textContent='Approve '+fmt(BASE+add);}
document.querySelectorAll('.pick').forEach(function(x){x.addEventListener('change',retotal)});
var M='type',drew=false;function mode(m){M=m;document.getElementById('tb-type').className=m==='type'?'on':'';document.getElementById('tb-sign').className=m==='sign'?'on':'';document.getElementById('nm').hidden=m!=='type';document.getElementById('sigwrap').hidden=m!=='sign';}
(function(){var c=document.getElementById('sig');if(!c)return;var x=c.getContext('2d'),down=false;x.lineWidth=3;x.lineCap='round';x.strokeStyle='#16211a';
function p(e){var r=c.getBoundingClientRect();return[(e.clientX-r.left)*c.width/r.width,(e.clientY-r.top)*c.height/r.height];}
c.addEventListener('pointerdown',function(e){down=true;drew=true;var q=p(e);x.beginPath();x.moveTo(q[0],q[1]);c.setPointerCapture(e.pointerId);});
c.addEventListener('pointermove',function(e){if(!down)return;var q=p(e);x.lineTo(q[0],q[1]);x.stroke();});
c.addEventListener('pointerup',function(){down=false;});})();
function clearSig(){var c=document.getElementById('sig');c.getContext('2d').clearRect(0,0,c.width,c.height);drew=false;}
function show(id){['choose','ap','ch'].forEach(function(x){var e=document.getElementById(x);if(e)e.hidden=x!==id;});document.getElementById('err').textContent='';}
function send(d){var b={token:${JSON.stringify(token)},decision:d,name:d==='approve'?(M==='type'?document.getElementById('nm').value:''):document.getElementById('chnm').value,signature:d==='approve'&&M==='sign'&&drew?document.getElementById('sig').toDataURL('image/png'):'',note:d==='approve'?'':document.getElementById('chn').value,optional:picks().map(function(x){return x.dataset.id}),total:BASE+picks().reduce(function(n,x){return n+Number(x.dataset.total)},0)};
var btns=document.querySelectorAll('#act .btn');btns.forEach(function(x){x.disabled=true});
fetch(location.pathname.indexOf('/q/')===0?'/api/jobber-data?action=quote-page':location.href,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||'Something went wrong');return j;})})
.then(function(){location.reload()}).catch(function(e){document.getElementById('err').textContent=e.message;btns.forEach(function(x){x.disabled=false});});}
</script></body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).send(html);
}

async function handleQuoteSent(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!(await ownerOnly(req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const id = String(req.body?.id || '');
  try {
    await jobberQuery('mutation($id: EncodedId!, $a: QuoteEditAttributes!) { quoteEdit(quoteId: $id, attributes: $a) { userErrors { message } } }', { id, a: { sentAt: new Date().toISOString() } });
    // Hub remembers it was sent (Jobber's API can't move a draft to Awaiting response, so Hub tracks it).
    const ql = await readQuoteLinks(); ql.sent = { ...(ql.sent || {}), [id]: { at: new Date().toISOString(), via: req.body?.via || 'text' } }; await saveAppState(QL_KEY, ql);
    const m = req.body?.via === 'email' ? `📧 Quote link emailed from Hub${req.body?.to ? ` to ${String(req.body.to).slice(0, 80)}` : ''}` : `📱 Quote link texted from Hub (Quo)${req.body?.to ? ` to ${String(req.body.to).slice(0, 20)}` : ''}`;
    await jobberQuery('mutation($id: EncodedId!, $m: String!) { quoteCreateNote(quoteId: $id, input: { message: $m }) { userErrors { message } } }', { id, m }).catch(() => {});
    quotesListCache = null;
    res.json({ ok: true });
  } catch (err) { res.status(502).json({ error: err.message }); }
}

async function handlePlans(req, res) {
  if (plansCache && req.query.refresh !== '1' && Date.now() - plansCache.time < PLANS_TTL) return res.json(plansCache.data);
  const saved = plansCache ? null : await readSavedPlans();
  if (saved && req.query.refresh !== '1' && Date.now() - new Date(saved.updatedAt || 0).getTime() < PLANS_TTL) {
    plansCache = { data: saved, time: new Date(saved.updatedAt).getTime() };
    return res.json(saved);
  }
  try {
    const jobs = [];
    let after = null;
    do {
      const data = await jobberQueryRetry(`{ jobs(first: 50${after ? `, after: "${after}"` : ''}, ) { nodes { id jobNumber title jobType jobStatus startAt endAt completedAt total billingType lineItems(first: 10) { nodes { quantity totalPrice } } client { id name emails { address primary } phones { number primary } billingAddress { street1 street2 city province postalCode } } property { address { street1 street2 city province postalCode } } visitSchedule { recurrenceSchedule { friendly } } invoiceSchedule { scheduleSummary } } pageInfo { hasNextPage endCursor } } }`);
      jobs.push(...(data.jobs?.nodes || []));
      after = data.jobs?.pageInfo?.hasNextPage ? data.jobs.pageInfo.endCursor : null;
      if (after) await new Promise((r) => setTimeout(r, 300));
    } while (after && jobs.length < 2000);

    // Jobber's job list lags behind its single-job records, so a job reopened a few minutes ago
    // can still list as archived. Re-check recently closed recurring jobs one by one (aliased in one query).
    const weekAgo = Date.now() - 7 * 864e5;
    const recent = jobs.filter((j) => j.jobType === 'RECURRING' && j.jobStatus === 'archived' && j.completedAt && new Date(j.completedAt).getTime() > weekAgo).slice(0, 40);
    if (recent.length) {
      try {
        const q = recent.map((j, i) => `j${i}: job(id: "${j.id}") { jobStatus completedAt }`).join(' ');
        const live = await jobberQuery(`{ ${q} }`);
        recent.forEach((j, i) => { const l = live[`j${i}`]; if (l) { j.jobStatus = l.jobStatus; j.completedAt = l.completedAt; } });
      } catch (e) { console.warn('[plans] recheck of recently closed jobs failed:', e.message); }
    }

    const byClient = {};
    for (const j of jobs) {
      const c = j.client; if (!c?.id) continue;
      const row = byClient[c.id] || (byClient[c.id] = {
        clientId: c.id, name: c.name || 'Unknown',
        phone: (c.phones?.find((p) => p.primary) || c.phones?.[0])?.number || '',
        email: (c.emails?.find((e) => e.primary) || c.emails?.[0])?.address || '',
        billing: fmtAddress(c.billingAddress),
        jobs: [],
      });
      row.jobs.push({
        id: j.id, jobNumber: j.jobNumber, title: j.title || '', recurring: j.jobType === 'RECURRING', status: j.jobStatus,
        active: j.jobStatus !== 'archived', startAt: j.startAt, endAt: j.endAt, closedAt: j.jobStatus === 'archived' ? j.completedAt : null,
        total: j.total, billingType: j.billingType, address: fmtAddress(j.property?.address),
        visits: j.visitSchedule?.recurrenceSchedule?.friendly || '', invoices: j.invoiceSchedule?.scheduleSummary || '',
        ...planMoney(j),
      });
    }
    const clients = Object.values(byClient).map((r) => {
      r.jobs.sort((a, b) => (b.startAt || '').localeCompare(a.startAt || ''));
      // Service address from their latest job; billing address if no job has a property
      r.address = r.jobs.find((j) => j.address)?.address || r.billing || '';
      delete r.billing;
      const rec = r.jobs.filter((j) => j.recurring);
      r.kind = rec.some((j) => j.active) ? 'plan' : rec.length ? 'ended' : 'one-time';
      r.endedAt = r.kind === 'ended' ? rec.map((j) => j.closedAt || j.endAt || '').sort().pop() || null : null;
      // Last time we did anything for them: latest close, else latest scheduled end that's passed.
      const now = new Date().toISOString();
      r.lastService = r.jobs.map((j) => j.closedAt || (j.endAt && j.endAt < now ? j.endAt : '') || '').sort().pop() || null;
      return r;
    }).sort((a, b) => a.name.localeCompare(b.name));
    const data = { clients, updatedAt: new Date().toISOString() };
    plansCache = { data, time: Date.now() };
    await savePlans(data);
    return res.json(data);
  } catch (err) {
    if (plansCache) return res.json(plansCache.data);
    const last = saved || await readSavedPlans();
    if (last) return res.json({ ...last, stale: true }); // Jobber busy: show the last good list
    if (err.code === 'JOBBER_DISCONNECTED') return res.status(401).json({ error: err.message, code: 'JOBBER_DISCONNECTED' });
    if (err.message?.includes('Throttled')) return res.status(429).json({ error: 'Jobber needs a moment — try again.', code: 'THROTTLED' });
    return res.status(500).json({ error: err.message });
  }
}


// ── Lights: client said yes on the Present page → build the Jobber quote ──
// POST /api/jobber-data?action=lights-quote-create  { id, years, addonIds }   (owner login required)
// Prices come from the saved quote (lq-meta) + its add-ons (lq-ba), never from the browser.
// Mirrors Jude's hand-built lights quotes: Roofline C9 line, add-on lines, $0 term line,
// % discount for multi-year, 50% deposit, the usual terms message. Created as a DRAFT —
// Jude reviews it in Jobber and sends it / collects the deposit from there.
const LQ_PRODUCTS = {
  roofline: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNTUwNDIxOTY=',
  trees: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNTUwNDIxOTk=',
  bushes: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNTUwNDIyMDA=',
  wreath24: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNTUwNDIyMDU=',
  garland: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNTUwNDIyMDQ=',
  term1: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNTUwNDIyMDk=',
  term2: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNTUwNDIyMTA=',
  term3: 'Z2lkOi8vSm9iYmVyL1Byb2R1Y3RPclNlcnZpY2UvNTUwNDIyMTE=',
};
const LQ_OFF = { 1: 0, 2: 5, 3: 10 }; // must match PLANS on the Present page
const LQ_COLORS = { warm: 'Warm White', cool: 'Pure White', multi: 'Multicolor', redwhite: 'Red & White', redgreen: 'Red & Green' };
const LQ_MESSAGE = `Ownership - Single installation & renewal - Unless explicitly stated to be a purchase agreement, all materials are leased to the client from the installation date until the scheduled date of removal.

Ownership - Multi-year agreement - Unless explicitly stated to be a purchase agreement, all materials are leased to the client from the time on initial installation until the removal during the final year of the agreed upon multi-year term.

Payment terms - Single installation & renewal - A 50% deposit is required upon approval of this quote before installation can be scheduled. The final deposit of the remaining 50% is due at the time of installation unless payment plan terms approved by client and Hey Jude's.

Payment terms - Multi-year agreement - The total balance for the multi-year agreement will be paid in equal bi-annual installments over the period of the agreement. The first installment is due upon signing this agreement with the following amounts and cadence referred to in the above section of this agreement. During the agreement term, you may choose to cancel your subscription to services early, provided that, we will not provide any refunds and you will promptly pay any discounts received to date from the benefits of having signed a multi-year agreement.

Payments are to be made by credit card unless agreed upon in writing by Hey Jude's. When paying by credit card, you authorize us to charge your credit card or bank account for all fees payable during the agreement term. You further authorize us to use a third party to process payments, and consent to the disclosure of your payment information to such third party.

Removal - Removal dates will be scheduled upon completion of installation. Pending unavoidable weather conditions, all displays will be removed prior to February 1st.

Maintenance - Maintenance of the display is included in the service provided for the duration of the installation.

Use of Media - Your display will look extraordinary, and deserves to be shared. By accepting this contract, you agree that we may capture, store and use images and video of your property's display on our website and social media without compromising the privacy of your home.

Property Access - You agree to provide unmitigated access at the scheduled work times to ensure we have reasonable access to the working area needed to install and remove the display.

Disclaimers - We will provide all materials and equipment necessary to complete the display. No other person(s) are permitted to make alterations or repairs without prior written consent from Hey Jude's. Any alterations or repairs made by other person(s) will void the inclusive maintenance warranty and any further replacements or repairs performed by Hey Jude's will be considered additional billable services. In certain instances, we may use tape, hot glue, or staples to mount components of the display. These methods are used on an as-needed basis. By accepting the quote, you agree to these installation methods.`;

export function lqTermText(years, startYear) {
  const ys = Array.from({ length: years }, (_, i) => startYear + i);
  const words = { 2: 'two (2)', 3: 'three (3)' };
  const pay = [];
  ys.forEach((y, i) => { if (i > 0) pay.push(`August 1, ${y}`); pay.push(`${y} installation date`); });
  const lines = ['Due upon quote acceptance', ...pay];
  return [
    `- The display described above will be installed, maintained, removed and stored for ${words[years]} seasons: ${ys.slice(0, -1).join(', ')} and ${ys[ys.length - 1]}. Changes to the display may be made in ${years === 2 ? 'the second season' : 'later seasons'}, but may be billed as additional work outside the scope of this quote.`,
    `- A ${LQ_OFF[years]}% discount is applied to each season's price, and pricing is locked for ${years === 2 ? 'both' : 'all three'} seasons.`,
    `- All lights and equipment remain the property of Hey Jude's.`,
    `- If the agreement is cancelled before the end of the term, the discount received on completed seasons becomes due.`,
    `- The total agreement is paid in ${lines.length} equal installments:`,
    ...lines.map((l, i) => `${i + 1}${['st', 'nd', 'rd'][i] || 'th'} payment: ${l}`),
  ].join('\n');
}

// Builds the Jobber quote line items for a lights quote. Shared by the real quote (quoteCreate)
// and the Present-step preview, so the preview always says exactly what the quote will say.
// Wire color as drawn on the plan: each roof line's own color (Mark up), else the quote's default.
// Weighted by feet, same as the materials list. Mixed → "Black & White".
function lqWireLabel(meta, angles) {
  const ft = { black: 0, white: 0, green: 0 };
  for (const a of angles || []) for (const l of a.lines || []) {
    const c = String(l.color || meta.wire || 'white').toLowerCase();
    const k = /black/.test(c) ? 'black' : /green/.test(c) ? 'green' : 'white';
    ft[k] += Number(l.feet) || 1;
  }
  const used = Object.entries(ft).filter(([, v]) => v > 0).sort((x, y) => y[1] - x[1]).map(([k]) => k[0].toUpperCase() + k.slice(1));
  if (used.length) return used.join(' & ');
  return /black/i.test(String(meta.wire || '')) ? 'Black' : /green/i.test(String(meta.wire || '')) ? 'Green' : 'White';
}

function buildLqQuote({ meta, ba, base, years, addonIds, angles }) {
  const baRow = { value: ba };
  const wanted = new Set(Array.isArray(addonIds) ? addonIds.map(String) : []);
  const addons = pricedAddons(baRow?.value?.addons, baRow?.value?.perStrand).filter((a) => Number(a.price) > 0 && wanted.has(String(a.id)));
  const perks = (baRow?.value?.perks || []).filter((p) => p.title);
  // Offers (same math as the Present page): % is of roofline + kept add-ons.
  const full = base + addons.reduce((t, a) => t + Number(a.price), 0);
  const offers = (baRow?.value?.offers || []).filter((o) => o.on !== false && Number(o.amount) > 0)
    .map((o) => ({ label: o.label || 'Special offer', free: o.kind === 'free', value: Number(o.amount), off: o.kind === 'free' ? 0 : Math.round((o.kind === '%' ? full * Number(o.amount) / 100 : Number(o.amount)) * 100) / 100, when: o.when }));

  const color = LQ_COLORS[meta.style] || (meta.customColor ? String(meta.customColor) : 'Warm White');
  const wire = lqWireLabel(meta, angles);
  const startYear = Number(String(meta.installDate || '').slice(0, 4)) || new Date().getFullYear();
  const lineItems = [
    {
      name: 'Roofline C9 Lighting', productOrServiceId: LQ_PRODUCTS.roofline, saveToProductsAndServices: false, quantity: 1, unitPrice: base,
      description: ['- Commercial-grade, energy-efficient LED C9 lights, custom-cut to fit your home', '- Lighting covers: All shown in your design', `- Bulb color: ${color}`, `- Wire color: ${wire}`, '- Includes installation, in-season maintenance, takedown and storage'].join('\n'),
    },
    ...addons.map((a) => {
      const what = `${a.id} ${a.label}`;
      const kind = /wreath/i.test(what) ? 'wreath24' : /garland/i.test(what) ? 'garland' : /bush|shrub/i.test(what) ? 'bushes' : /tree/i.test(what) ? 'trees' : '';
      const NAMES = { trees: 'Deciduous Tree Lighting', bushes: 'Bush & Shrub Lighting', wreath24: 'Lit Wreath - 24 in', garland: 'Lit Garland' };
      const DESC = {
        trees: ['- Commercial-grade, energy-efficient LED mini lights, 24 ft per strand', `- Wrapping includes: ${a.sub || 'tight spiral trunk wrap'}`, `- Bulb color: ${color}`, '- Includes installation, in-season maintenance, takedown and storage'],
        bushes: ['- Commercial-grade, energy-efficient LED mini lights, 24 ft per strand', `- ${a.sub || 'Net-style wrap for even, full coverage across each bush'}`, `- Bulb color: ${color}`, '- Includes installation, in-season maintenance, takedown and storage'],
        wreath24: ['- 24-inch commercial-grade evergreen Christmas wreath, pre-lit with LED lights', `- ${a.sub || 'Light color: ' + color}`, '- Professionally hung without damage to your siding or stucco', '- Includes installation, in-season maintenance, takedown and storage'],
        garland: ['- Commercial-grade 14-inch evergreen garland, pre-lit with LED mini lights', `- ${a.sub || 'Wrapped on the railing or doorway'}`, '- Includes installation, in-season maintenance, takedown and storage'],
      };
      return {
        name: kind ? `${NAMES[kind]} — ${a.label}` : a.label,
        ...(kind ? { productOrServiceId: LQ_PRODUCTS[kind] } : {}),
        saveToProductsAndServices: false, quantity: 1, unitPrice: Number(a.price),
        description: (DESC[kind] || [`- ${a.sub || 'Outlined in lights'}`, `- Bulb color: ${color}`, '- Includes installation, in-season maintenance, takedown and storage']).join('\n'),
      };
    }),
    ...perks.map((p) => ({ name: (() => { const t = String(p.title).replace(/^[^\w"]+\s*/u, ''); return /^free\b/i.test(t) ? `🎁 ${t}` : `🎁 ${t} — FREE`; })(), description: p.sub || '', saveToProductsAndServices: false, quantity: 1, unitPrice: 0 })),
    ...offers.map((o) => ({ name: `🎁 ${o.label}${o.free ? ' — FREE' : ''}`, description: [o.free ? `A $${o.value} value, included free` : '', o.when === 'today' ? 'Offer good when booked today' : ''].filter(Boolean).join('\n'), saveToProductsAndServices: false, quantity: 1, unitPrice: o.free ? 0 : -o.off })),
    years > 1
      ? { name: `Holiday Display - ${years} Season term`, productOrServiceId: LQ_PRODUCTS[`term${years}`], saveToProductsAndServices: false, quantity: 1, unitPrice: 0, description: lqTermText(years, startYear) }
      : { name: 'Holiday Display - Seasonal Rental', productOrServiceId: LQ_PRODUCTS.term1, saveToProductsAndServices: false, quantity: 1, unitPrice: 0 },
  ];

  return { lineItems, addons, offers };
}

// What the client's exact-price page needs to price any pick: base, add-ons (with their default on/off) and offers.
export function lqPriceParts(meta, ba) {
  const roof = Number(meta?.quoted) || Number(meta?.total) || 0;
  const base = roof + Math.max(0, Number(ba?.adjust) || 0);
  const addons = pricedAddons(ba?.addons, ba?.perStrand).filter((a) => Number(a.price) > 0).map((a) => ({ id: String(a.id), label: a.label || '', sub: a.sub || '', price: Number(a.price), on: a.on !== false, photo: /^lq-img:[\w-]+:[A-Za-z0-9_-]{1,80}$/.test(String(a.photo || '')) ? String(a.photo).split(':').pop() : '' }));
  const offers = (ba?.offers || []).filter((o) => o.on !== false && Number(o.amount) > 0).map((o) => ({ label: o.label || 'Special offer', kind: o.kind === 'free' ? 'free' : o.kind === '%' ? '%' : '$', amount: Number(o.amount), when: o.when || '' }));
  const perks = (ba?.perks || []).filter((p) => p.title).map((p) => ({ title: String(p.title), sub: p.sub || '' }));
  return { base, addons, offers, perks, off: LQ_OFF };
}

export async function handleLightsQuotePreview(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const db = getSupabaseAdmin();
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const { data: who } = token ? await db.auth.getUser(token) : { data: null };
  if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const { id, years: y, addonIds } = req.body || {};
  const years = [1, 2, 3].includes(Number(y)) ? Number(y) : 1;
  if (!/^[\w-]+$/.test(String(id || ''))) return res.status(400).json({ error: 'Bad quote id' });
  const [{ data: metaRow }, { data: baRow }, { data: dataRow }] = await Promise.all([
    db.from('app_state').select('value').eq('key', `lq-meta:${id}`).maybeSingle(),
    db.from('app_state').select('value').eq('key', `lq-ba:${id}`).maybeSingle(),
    db.from('app_state').select('value').eq('key', `lq-data:${id}`).maybeSingle(),
  ]);
  const meta = metaRow?.value;
  if (!meta) return res.status(404).json({ error: 'Save the quote first (pick the client).' });
  const roof = Number(meta.quoted) || Number(meta.total) || 0;
  const base = roof + Math.max(0, Number(baRow?.value?.adjust) || 0);
  const { lineItems } = buildLqQuote({ meta, ba: baRow?.value, base, years, addonIds, angles: dataRow?.value?.angles });
  const subtotal = lineItems.reduce((t, li) => t + (Number(li.unitPrice) || 0) * (Number(li.quantity) || 1), 0);
  const discountRate = LQ_OFF[years] || 0;
  const discount = Math.round(subtotal * discountRate) / 100;
  const total = Math.round((subtotal - discount) * 100) / 100;
  const allAddons = pricedAddons(baRow?.value?.addons, baRow?.value?.perStrand).filter((a) => Number(a.price) > 0).map((a) => ({ id: String(a.id), label: a.label, price: Number(a.price) }));
  return res.json({
    title: '🎄✨Christmas Magic Makeover',
    lineItems: lineItems.map((li) => ({ name: li.name, description: li.description || '', quantity: li.quantity, unitPrice: li.unitPrice })),
    subtotal, discountRate, discount, total, depositRate: 50, deposit: Math.round(total * 50) / 100,
    message: LQ_MESSAGE, years, availableAddons: allAddons, priced: roof > 0,
  });
}

async function handleLightsQuoteCreate(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const db = getSupabaseAdmin();
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const { data: who } = token ? await db.auth.getUser(token) : { data: null };
  if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const { id, years, addonIds } = req.body || {};
  const r = await createLqJobberQuote(db, id, years, addonIds);
  return res.status(r.status).json(r.body);
}

// POST /api/jobber-data?action=bush-quote-create (owner): a bushes + garland-only lights quote → Jobber DRAFT.
// Body: { clientId, color, bushes: [{ h, around }], options: [{ name, spacing }], perStrand, garlandFt, perPiece, garlandWhere }
// Each spacing option = one OPTIONAL line item (client picks one in Jobber). Math matches LightsBushQuote.jsx:
// rows = ceil(height in ÷ spacing), feet = rows × around, strands = ceil(feet ÷ 24) (min 1 per bush).
export const BUSH_STRAND_FT = 24;
export function bushOptionMath(bushes, spacing) {
  const n = (v) => Math.max(0, Number(v) || 0);
  const s = n(spacing) || 8;
  const per = bushes.map((x) => { const rows = Math.max(1, Math.ceil((n(x.h) * 12) / s)); const ft = rows * n(x.around) * (x.cone ? 0.5 : 1); return { rows, ft, strands: Math.max(1, Math.ceil(ft / BUSH_STRAND_FT)) }; });
  return { per, strands: per.reduce((t, x) => t + x.strands, 0), ft: per.reduce((t, x) => t + x.ft, 0) };
}
export function bushQuoteMath(b) {
  const n = (v) => Math.max(0, Number(v) || 0);
  const perStrand = n(b.perStrand) || 40;
  const perPiece = n(b.perPiece) || 180;
  const bushes = (Array.isArray(b.bushes) ? b.bushes : []).filter((x) => n(x.h) && n(x.around)).slice(0, 60).map((x) => ({ h: n(x.h), around: n(x.around), cone: !!x.cone }));
  const options = (Array.isArray(b.options) ? b.options : []).filter((o) => n(o.spacing)).slice(0, 4)
    .map((o) => { const m = bushOptionMath(bushes, o.spacing); return { name: String(o.name || '').slice(0, 40), spacing: n(o.spacing), ...m, price: m.strands * perStrand }; });
  const pieces = Math.ceil(n(b.garlandFt) / 9);
  return { bushes, options: bushes.length ? options : [], perStrand, pieces, perPiece, garlandPrice: pieces * perPiece, garlandFt: n(b.garlandFt) };
}

async function handleBushQuoteCreate(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const db = getSupabaseAdmin();
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const { data: who } = token ? await db.auth.getUser(token) : { data: null };
  if (who?.user?.user_metadata?.role !== 'owner') return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
  const b = req.body || {};
  if (!b.clientId) return res.status(400).json({ error: 'Pick the client first.' });
  const m = bushQuoteMath(b);
  if (!m.options.length && !m.pieces) return res.status(400).json({ error: 'Add at least one bush or some garland.' });
  const color = LQ_COLORS[b.color] || 'Warm White';
  const c = await jobberQuery(`query($id: EncodedId!) { client(id: $id) { properties { id } requests(first: 10) { nodes { id title requestStatus } } } }`, { id: b.clientId });
  const prop = c?.client?.properties?.[0];
  if (!prop) return res.status(400).json({ error: 'That Jobber client has no property — add their address in Jobber first.' });
  const req0 = (c.client.requests?.nodes || []).find((r) => /light|christmas|holiday|bush|garland/i.test(r.title || '') && !/converted|archived/i.test(r.requestStatus || ''));
  const sizes = m.bushes.map((x) => `${x.h} ft tall × ${x.around} ft around${x.cone ? ' (cone)' : ''}`).join(', ');
  const looks = (s) => (s >= 10 ? 'Light, classic wrap' : s >= 6 ? 'Fuller wrap, even glow' : 'Dense wrap — the whole bush glows');
  const baseLines = [
    ...(m.pieces ? [{
      name: `Lit Garland — ${m.garlandFt} ft`, productOrServiceId: LQ_PRODUCTS.garland, saveToProductsAndServices: false, quantity: 1, unitPrice: m.garlandPrice,
      description: ['- Commercial-grade 14-inch evergreen garland, pre-lit with LED mini lights', `- ${String(b.garlandWhere || 'Wrapped on the railing').slice(0, 200)}`, '- Includes installation, in-season maintenance, takedown and storage'].join('\n'),
    }] : []),
    { name: 'Holiday Display - Seasonal Rental', productOrServiceId: LQ_PRODUCTS.term1, saveToProductsAndServices: false, quantity: 1, unitPrice: 0 },
  ];
  const r = await jobberQuery(`mutation($a: QuoteCreateAttributes!) { quoteCreate(attributes: $a) { quote { id quoteNumber jobberWebUri } userErrors { message } } }`, { a: {
    clientId: b.clientId, propertyId: prop.id, ...(req0 ? { requestId: req0.id } : {}),
    title: m.pieces && m.options.length ? '🎄 Bush & Garland Lighting' : m.pieces ? '🎄 Garland Lighting' : '🎄 Bush Lighting',
    message: LQ_MESSAGE, lineItems: baseLines, deposit: { rate: 50, type: 'Percent' },
  } });
  const q = r?.quoteCreate?.quote;
  if (!q) return res.status(400).json({ error: (r?.quoteCreate?.userErrors || []).map((e) => e.message).join('; ') || 'Jobber did not create the quote' });
  // Spacing options → optional line items (client picks one).
  const optLines = m.options.map((o) => ({
    name: `${o.name ? `${o.name} — ` : ''}Bush Lighting, ${o.spacing}" spacing (${m.bushes.length} bush${m.bushes.length === 1 ? '' : 'es'})`,
    description: [`- ${looks(o.spacing)}: rows of lights about ${o.spacing} inches apart, top to bottom`, '- Commercial-grade, energy-efficient LED mini lights', `- Bushes: ${sizes}`, `- Bulb color: ${color}`, '- Includes installation, in-season maintenance, takedown and storage', '- Pick ONE bush option'].join('\n'),
    quantity: 1, unitPrice: o.price, totalPrice: o.price, optional: m.options.length > 1, saveToProductsAndServices: false, productOrServiceId: LQ_PRODUCTS.bushes,
  }));
  if (optLines.length) {
    const d = await jobberQuery('mutation($id: EncodedId!, $li: [QuoteCreateLineItemAttributes!]!) { quoteCreateLineItems(quoteId: $id, lineItems: $li) { createdLineItems { id } userErrors { message } } }', { id: q.id, li: optLines });
    const e = (d?.quoteCreateLineItems?.userErrors || []).map((x) => x.message).join('; ');
    if (e) return res.status(400).json({ error: `Quote #${q.quoteNumber} was made, but the bush options failed: ${e}` });
  }
  return res.json({ quoteNumber: q.quoteNumber, url: q.jobberWebUri, ...m });
}

// Their mockups + the picked add-ons' photos, attached to a note on the Jobber quote
// (Jobber's API can't put pictures on line items; in Jobber's Send screen, tick the note's attachments).
// Public picture links = the same ones their exact-price page uses (needs the quote's presentToken).
export async function lqAttachPhotos(quoteId, meta, ba, data, addons) {
  const tok = meta?.presentToken; if (!tok) return 0;
  const base = `https://hub.heyjudeslawncare.com/api/app-state?key=lights-present&token=${encodeURIComponent(tok)}&img=`;
  const urls = [];
  // Plan photos: every side with lights drawn on it (the ones marked to show, if any are marked).
  const sides = (data?.angles || []).map((a, i) => ({ i, show: !!a?.show, has: (a?.lines || []).length > 0 })).filter((a) => a.has);
  const shown = sides.some((a) => a.show) ? sides.filter((a) => a.show) : sides;
  for (const a of shown.slice(0, 8)) urls.push(base + encodeURIComponent(`plan:${a.i}`));
  const nPrev = Math.min(6, (data?.previews || []).length);
  for (let i = 0; i < nPrev; i++) urls.push(base + encodeURIComponent(`prev:${i}`));
  for (const a of addons || []) {
    const ph = String((ba?.addons || []).find((x) => String(x.id) === String(a.id))?.photo || '');
    const k = ph.startsWith('lq-img:') ? ph.split(':').slice(2).join(':') : '';
    if (k) urls.push(base + encodeURIComponent(`k:${k}`));
  }
  if (!urls.length) return 0;
  const r = await jobberQuery(`mutation($id: EncodedId!, $i: QuoteCreateNoteInput!) { quoteCreateNote(quoteId: $id, input: $i) { userErrors { message } } }`,
    { id: quoteId, i: { message: 'Their design: plan, mockups + add-on photos', attachments: urls.map((url) => ({ url })) } });
  if (r?.quoteCreateNote?.userErrors?.length) throw new Error(r.quoteCreateNote.userErrors[0].message);
  return urls.length;
}

// Shared by the Present step (owner) and the client's exact-price page (/estimate/<presentToken>, Accept):
// creates the Jobber quote as a DRAFT once per lights quote; later calls return the one already made.
export async function createLqJobberQuote(db, id, y, addonIds) {
  const res = { status(n) { this.n = n; return this; }, json(b) { return { status: this.n || 200, body: b }; } };
  const years = [1, 2, 3].includes(Number(y)) ? Number(y) : 1;
  if (!/^[\w-]+$/.test(String(id || ''))) return res.status(400).json({ error: 'Bad quote id' });

  // One Jobber quote per presentation — tapping again just reopens it.
  const { data: done } = await db.from('app_state').select('value').eq('key', `lq-jq:${id}`).maybeSingle();
  if (done?.value?.quoteId) return res.json({ ...done.value, existing: true });

  const [{ data: metaRow }, { data: baRow }, { data: dataRow }] = await Promise.all([
    db.from('app_state').select('value, org_id').eq('key', `lq-meta:${id}`).maybeSingle(),
    db.from('app_state').select('value').eq('key', `lq-ba:${id}`).maybeSingle(),
    db.from('app_state').select('value').eq('key', `lq-data:${id}`).maybeSingle(),
  ]);
  const meta = metaRow?.value;
  if (!meta) return res.status(404).json({ error: 'Quote not found' });
  const roof = Number(meta.quoted) || Number(meta.total) || 0;
  if (!(roof > 0)) return res.status(400).json({ error: 'This quote has no price yet.' });
  const base = roof + Math.max(0, Number(baRow?.value?.adjust) || 0); // price bump folds into the roofline line
  const clientId = meta.clientInfo?.id;
  if (!clientId) return res.status(400).json({ error: 'No Jobber client on this quote — pick the client in the Quoter first.' });

  // Their property (match the quote's address, else their first one) + their open lights request, if any.
  const c = await jobberQuery(`query($id: EncodedId!) { client(id: $id) { properties { id address { street } } requests(first: 10) { nodes { id title requestStatus } } } }`, { id: clientId });
  const props = c?.client?.properties || [];
  const street = String(meta.clientInfo?.address || '').toLowerCase().split(',')[0].trim();
  const prop = props.find((p) => street && String(p.address?.street || '').toLowerCase().includes(street)) || props[0];
  if (!prop) return res.status(400).json({ error: 'That Jobber client has no property — add their address in Jobber first.' });
  const req0 = (c.client.requests?.nodes || []).find((r) => /light|christmas|holiday/i.test(r.title || '') && !/converted|archived/i.test(r.requestStatus || ''));

  const { lineItems, addons } = buildLqQuote({ meta, ba: baRow?.value, base, years, addonIds, angles: dataRow?.value?.angles });
  const attributes = {
    clientId, propertyId: prop.id, ...(req0 ? { requestId: req0.id } : {}),
    title: '🎄✨Christmas Magic Makeover',
    message: LQ_MESSAGE,
    lineItems,
    deposit: { rate: 50, type: 'Percent' },
    ...(LQ_OFF[years] ? { discount: { rate: LQ_OFF[years], type: 'Percent' } } : {}),
  };
  const r = await jobberQuery(`mutation($a: QuoteCreateAttributes!) { quoteCreate(attributes: $a) { quote { id quoteNumber jobberWebUri amounts { subtotal discountAmount total depositAmount } } userErrors { message path } } }`, { a: attributes });
  const errs = r?.quoteCreate?.userErrors || [];
  const q = r?.quoteCreate?.quote;
  if (!q) return res.status(400).json({ error: errs.map((e) => e.message).join('; ') || 'Jobber did not create the quote' });

  const photos = await lqAttachPhotos(q.id, meta, baRow?.value, dataRow?.value, addons).catch(() => 0);
  const out = { quoteId: q.id, quoteNumber: q.quoteNumber, url: q.jobberWebUri, total: q.amounts?.total, deposit: q.amounts?.depositAmount, years, addons: addons.map((a) => a.id), photos, at: new Date().toISOString() };
  await db.from('app_state').upsert({ key: `lq-jq:${id}`, value: out, org_id: metaRow.org_id, updated_at: out.at }, { onConflict: 'key' });
  return res.json(out);
}

export default async function handler(req, res) {
  try {
    const action = req.query.action;
    if (action === 'status') {
      const status = await jobberStatus();
      return res.json(status);
    }
    if (action === 'refresh') {
      const result = await forceRefresh();
      return res.status(result.ok ? 200 : 400).json(result);
    }
    if (action === 'crew-status') return handleCrewStatus(req, res);
    if (action === 'clients') return handleClientSearch(req, res);
    if (action === 'all-clients') return handleAllClients(req, res);
    if (action === 'labor') return handleLaborData(req, res);
    if (action === 'today-visits') return handleTodayVisits(req, res);
    if (action === 'open-quotes') return handleOpenQuotes(req, res);
    if (action === 'lights-quotes') return handleLightsQuotes(req, res);
    if (action === 'lights-money') return handleLightsMoney(req, res);
    if (action === 'new-requests') return handleNewRequests(req, res);
    if (action === 'lights-requests') return handleLightsRequests(req, res);
    if (action === 'recent-jobs') return handleRecentJobs(req, res);
    if (action === 'requests-history') return handleRequestsHistory(req, res);
    if (action === 'quotes-history') return handleQuotesHistory(req, res);
    if (action === 'booked-history') return handleBookedHistory(req, res);
    if (action === 'backfill-job-dates') return handleBackfillJobDates(req, res);
    if (action === 'month-visits') return handleMonthVisits(req, res);
    if (action === 'hub-sync') return handleHubSync(req, res);
    if (action === 'ytd-revenue') return handleYTDRevenue(req, res);
    if (action === 'recurring-summary') return handleRecurringSummary(req, res);
    if (action === 'plans') return handlePlans(req, res);
    if (action === 'requests-list') return handleRequestsList(req, res);
    if (action === 'client-pin') return handleClientPin(req, res);
    if (action === 'quotes-list') return handleQuotesList(req, res);
    if (action === 'quote-detail') return handleQuoteDetail(req, res);
    if (action === 'quote-action') return handleQuoteAction(req, res);
    if (action === 'products') return handleProducts(req, res);
    if (action === 'product-save') return handleProductSave(req, res);
    if (action === 'client-properties') return handleClientProperties(req, res);
    if (action === 'quote-create') return handleQuoteCreate(req, res);
    if (action === 'quote-link') return handleQuoteLink(req, res);
    if (action === 'quote-update') return handleQuoteUpdate(req, res);
    if (action === 'quote-templates') return handleQuoteTemplates(req, res);
    if (action === 'quote-convert') return handleQuoteConvert(req, res);
    if (action === 'quote-hub-status') return handleQuoteHubStatus(req, res);
    if (action === 'quote-responses') return handleQuoteResponses(req, res);
    if (action === 'quote-page') return handleQuotePage(req, res);
    if (action === 'quote-sent') return handleQuoteSent(req, res);
    if (action === 'request-detail') return handleRequestDetail(req, res);
    if (action === 'request-action') return handleRequestAction(req, res);
    if (action === 'leads') return handleLeads(req, res);
    if (action === 'lead-archive') return handleLeadArchive(req, res);
    if (action === 'client-push') return handleClientPush(req, res);
    if (action === 'client-archive') return handleClientArchive(req, res);
    if (action === 'client-extras') return handleClientExtras(req, res);
    if (action === 'lights-job-summary') return handleLightsJobSummary(req, res);
    if (action === 'lights-job-expense') return handleLightsJobExpense(req, res);
    if (action === 'lights-quote-create') return handleLightsQuoteCreate(req, res);
    if (action === 'bush-quote-create') return handleBushQuoteCreate(req, res);
    if (action === 'lights-quote-preview') return handleLightsQuotePreview(req, res);
    return res.status(400).json({ error: 'action param required: status | crew-status | clients | labor | ytd-revenue' });
  } catch (err) {
    console.error('[Jobber Data] Error:', err.message);
    if (err instanceof JobberDisconnectedError || err.code === 'JOBBER_DISCONNECTED') {
      return res.status(401).json({ error: err.message, code: 'JOBBER_DISCONNECTED' });
    }
    return res.status(500).json({ error: err.message });
  }
}
