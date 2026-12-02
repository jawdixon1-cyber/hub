// Sends this device's real load time + any app errors to the Hub (app_state perf-log) for the Speed check agent.
// Tiny: one request per page open, at most 5 errors per visit. Never breaks the app.
import { supabase } from './supabase';

const MAX_ERRORS = 5;
let sent = 0;
const queue = [];
let timer = null;

async function post(body) {
  try {
    const { data } = await supabase.auth.getSession();
    const tok = data?.session?.access_token;
    if (!tok) return;
    await fetch('/api/app-state?key=perf-log', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
  } catch { /* offline: skip */ }
}
const flush = () => { timer = null; if (queue.length) post({ errors: queue.splice(0) }); };
function onError(msg, where) {
  if (sent >= MAX_ERRORS) return;
  const m = String(msg || '').slice(0, 300);
  if (!m || /ResizeObserver loop|Script error\.?$|Load failed$|NetworkError|Failed to fetch/i.test(m)) return; // browser noise / offline
  sent++;
  queue.push({ msg: m, where: String(where || '').slice(0, 200), page: location.pathname });
  if (!timer) timer = setTimeout(flush, 3000);
}

export function startSpeedReport() {
  if (typeof window === 'undefined' || /^\/(e\/|estimate\/|q\/|rough-|lights-start|refer\/|crew)/.test(location.pathname)) return;
  window.addEventListener('error', (e) => onError(e.message, `${(e.filename || '').split('/').pop()}:${e.lineno || ''}`));
  window.addEventListener('unhandledrejection', (e) => onError(e.reason?.message || e.reason, 'promise'));
  // Wait until the Hub's data has loaded (or 30s), then report the timings once.
  const t0 = Date.now();
  const check = () => {
    if (!window.__hubDataMs && Date.now() - t0 < 30000) return setTimeout(check, 1000);
    const nav = performance.getEntriesByType('navigation')[0];
    const res = performance.getEntriesByType('resource');
    const kb = Math.round(res.reduce((t, r) => t + (r.transferSize || 0), 0) / 1024) + Math.round((nav?.transferSize || 0) / 1024);
    post({ load: {
      page: location.pathname,
      shown: Math.round(nav?.domContentLoadedEventEnd || 0), // app code ready
      data: window.__hubDataMs || null, // Hub data loaded (null = took over 30s)
      kb,
      phone: /iPhone|Android|iPad/i.test(navigator.userAgent),
      app: !!(window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone),
      net: navigator.connection?.effectiveType || '',
    } });
  };
  setTimeout(check, 1500);
}
