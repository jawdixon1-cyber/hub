import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Check, CheckCheck, SkipForward, Archive, Inbox, Mail, Plus, ExternalLink, ChevronDown, Trash2, Search, ArrowLeft, Tag, ChevronRight, Reply } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { Composer } from './QuoTextsStep';

// Work email step: a Gmail inbox laid out like the Quo texts inbox.
// Left: Needs reply / Suggest archive / You replied last. Right: the thread + reply box.
// Archive suggestions come from Gmail's own categories and headers (no AI).
// AI drafts only happen when Jude taps "Draft with AI". Nothing sends until he taps Send.

const DRAFT_KEY = 'hub-gmail-drafts';
const ACCT_KEY = 'hub-gmail-account';
const draftKey = (t) => `${t.id}:${t.at}`;
function readDrafts() { try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}'); } catch { return {}; } }
function saveDraft(t, value) {
  try {
    const all = readDrafts();
    if (value) all[draftKey(t)] = value; else delete all[draftKey(t)];
    localStorage.setItem(DRAFT_KEY, JSON.stringify(all));
  } catch { /* ignore */ }
}

function ago(iso) {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 60) return `${Math.max(1, m)}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}
function stamp(iso) {
  const d = new Date(iso), now = new Date();
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const days = Math.floor((new Date(now.toDateString()) - new Date(d.toDateString())) / 864e5);
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  if (days < 7) return `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${time}`;
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
}

export default function EmailStep({ scope = 'work' }) {
  const personal = scope === 'personal';
  const all = scope === 'all'; // Mail page: every inbox in one list
  const { session } = useAuth();
  const token = session?.access_token || '';
  const location = useLocation();
  const [accounts, setAccounts] = useState(null);
  const acctKey = `${ACCT_KEY}-${scope}`;
  const [account, setAccount] = useState(() => { try { return localStorage.getItem(acctKey) || ''; } catch { return ''; } });
  const [state, setState] = useState({ loading: false, error: null, setup: false, reconnect: false, threads: [] });
  const [selectedId, setSelectedId] = useState(null);
  const [threadCache, setThreadCache] = useState({}); // id → { loading, messages, error }
  const [drafts, setDrafts] = useState({});
  const [gone, setGone] = useState({}); // archived / sent this session
  const [undo, setUndo] = useState(null); // { ids, label }
  const [cleared, setCleared] = useState(0);
  const [notice, setNotice] = useState(() => new URLSearchParams(location.search).get('gmail'));
  const loadId = useRef(0);
  const [view, setView] = useState('inbox'); // 'inbox' or a tag name (e.g. Waiting)
  const [only, setOnly] = useState(''); // all-inboxes mode: '' = both, else one email
  const [shared, setShared] = useState([]); // [{name,color}]
  const [tagEdit, setTagEdit] = useState(false);
  const [tagCounts, setTagCounts] = useState({});
  const [qIn, setQIn] = useState(''); // search box text
  const [q, setQ] = useState(''); // submitted search

  const api = useCallback(async (action, { query = {}, body } = {}) => {
    const qs = new URLSearchParams({ action, ...query }).toString();
    const r = await fetch(`/api/gmail?${qs}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || `Error ${r.status}`), { setup: data.setup, reconnect: data.reconnect });
    return data;
  }, [token]);

  // Connected inboxes
  useEffect(() => {
    if (!token) return;
    api('accounts').then((d) => {
      // Work step: Google sign-in inboxes. Personal step: the app-password inbox.
      const mine = (d.accounts || []).filter((x) => (all || (personal ? x.kind === 'imap' : x.kind !== 'imap')));
      setAccounts(mine);
      setAccount((a) => (mine.some((x) => x.email === a) ? a : mine[0]?.email || ''));
    }).catch((e) => { setAccounts([]); setState((s) => ({ ...s, error: e.message, setup: !!e.setup })); });
  }, [token, api]);

  useEffect(() => { try { if (account) localStorage.setItem(acctKey, account); } catch { /* ignore */ } }, [account, acctKey]);

  const activeAccts = useMemo(() => (all ? (accounts || []).map((a) => a.email).filter((e) => !only || e === only) : (account ? [account] : [])), [all, accounts, only, account]);
  const load = useCallback(async () => {
    if (!activeAccts.length) return;
    const id = ++loadId.current;
    // Last inbox for this account (this browser): show it instantly, then refresh in the background.
    const cacheKey = q ? '' : `hub-inbox-cache-${activeAccts.join('+')}-${view}`;
    let cached = null;
    try { cached = cacheKey ? JSON.parse(localStorage.getItem(cacheKey) || 'null') : null; } catch { /* ignore */ }
    if (q) setState((s) => ({ ...s, threads: [] }));
    setState((s) => ({ ...s, loading: true, error: null, reconnect: false, threads: cached?.threads || [], tags: cached?.tags || s.tags || [] }));
    try {
      // "All tags": every tag's emails, both inboxes, grouped by tag. Nothing is changed.
      const jobs = view === 'alltags'
        ? activeAccts.flatMap((a) => shared.map((x) => [a, x.name]))
        : activeAccts.map((a) => [a, '']);
      const parts = await Promise.all(jobs.map(([a, tag]) => api('inbox', { query: { account: a, ...(q ? { q } : tag ? { label: tag } : view === 'subs' ? { all: 1 } : view !== 'inbox' ? { label: view } : {}) } })
        .then((r) => ({ ...r, threads: (r.threads || []).map((t) => ({ ...t, id: `${a}|${tag}|${t.id}`, rid: t.id, account: a, tagGroup: tag })) }))
        .catch((e) => (activeAccts.length > 1 ? { threads: [], err: `${a}: ${e.message}` } : Promise.reject(e)))));
      const d = { threads: parts.flatMap((x) => x.threads).sort((x, y) => new Date(y.at) - new Date(x.at)), tags: parts.find((x) => x.tags)?.tags || [] };
      const errs = parts.map((x) => x.err).filter(Boolean);
      if (id !== loadId.current) return;
      setState({ loading: false, error: errs.length ? errs.join(' · ') : null, setup: false, reconnect: false, threads: d.threads || [], tags: d.tags || [] });
      try { if (cacheKey) localStorage.setItem(cacheKey, JSON.stringify({ at: Date.now(), threads: d.threads || [], tags: d.tags || [] })); } catch { /* full or blocked */ }
      const cache = readDrafts();
      const restored = {};
      for (const t of d.threads || []) { const c = cache[draftKey(t)]; if (c) restored[t.id] = { ...c, loading: false }; }
      setDrafts(restored);
      setGone({});
    } catch (e) {
      if (id !== loadId.current) return;
      setState((s) => ({ ...s, loading: false, error: e.message, setup: !!e.setup, reconnect: !!e.reconnect, threads: cached?.threads || [] }));
    }
  }, [api, activeAccts, view, q, view === 'alltags' ? shared.map((x) => x.name).join('|') : '']); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(); setSelectedId(null); setThreadCache({}); }, [load]);
  const loadTags = useCallback(() => {
    api('tags').then((d) => setShared(d.tags || [])).catch(() => {});
    if (all) api('tag-counts').then((d) => setTagCounts(d.tags || {})).catch(() => {});
  }, [api, all]);
  useEffect(() => { if (token) loadTags(); }, [token, loadTags]);
  const saveTags = async (tags) => {
    setShared(tags);
    try { const r = await api('tags', { body: { tags } }); if (r.errors?.length) setState((s) => ({ ...s, error: `Some labels didn't sync: ${r.errors.slice(0, 3).join(', ')}` })); load(); }
    catch (e) { setState((s) => ({ ...s, error: `Tags didn't save: ${e.message}` })); }
  };
  const colorOf = (name) => shared.find((x) => x.name === name)?.color || '';
  const acctOf = (t) => t.account || account;
  const rid = (t) => t.rid || t.id;
  // Run one action per inbox (a selection can span both Gmails).
  const perAcct = (list, fn) => Promise.all(Object.entries(list.reduce((m, t) => { (m[acctOf(t)] ||= []).push(rid(t)); return m; }, {})).map(([a, ids]) => fn(a, ids)));

  const connect = async () => {
    try {
      const { url } = await api('connect', { query: { returnTo: location.pathname } });
      window.location.href = url;
    } catch (e) { setState((s) => ({ ...s, error: e.message, setup: !!e.setup })); }
  };

  // Groups
  // Tag views show only emails still in your inbox (like Gmail's inbox), unless "Show archived" is on.
  const [showArchived, setShowArchived] = useState(false);
  // Inbox view = Gmail's Primary tab only. Promotions / Social / Updates hide behind "+ N in other tabs".
  const hidden = () => false; // tag views show every email with that tag, archived or not (like Gmail)
  const archivedCount = state.threads.filter((t) => !gone[t.id] && hidden(t)).length;
  const open = state.threads.filter((t) => !gone[t.id] && (showArchived || !hidden(t)));
  const wt = shared.find((x) => /waiting/i.test(x.name))?.name;
  const isWaiting = (t) => !!wt && (t.tags || []).includes(wt);
  const groups = useMemo(() => (view === 'alltags' && !q ? shared.map((x) => (
    { key: `tag:${x.name}`, tagKey: x.name, title: x.name, items: open.filter((t) => t.tagGroup === x.name).sort((a, b) => new Date(b.at) - new Date(a.at)) }
  )) : q ? [
    { key: 'search', title: `Results for "${q}"`, items: [...open].sort((a, b) => new Date(b.at) - new Date(a.at)) },
  ] : view !== 'inbox' && view !== 'subs' ? [
    { key: 'tag', title: `${view} · oldest first`, items: [...open].sort((a, b) => new Date(a.at) - new Date(b.at)) },
  ] : [
    { key: 'reply', title: 'Needs reply', items: open.filter((t) => !isWaiting(t) && t.bucket === 'reply' && drafts[t.id]?.needsReply !== false) },
    { key: 'money', title: 'Bills & money', items: open.filter((t) => !isWaiting(t) && t.bucket === 'money') },
    { key: 'orders', title: 'Orders & receipts', items: open.filter((t) => !isWaiting(t) && t.bucket === 'orders'), bulk: true },
    { key: 'archive', title: 'Suggest archive', items: open.filter((t) => !isWaiting(t) && (t.bucket === 'archive' || (t.bucket === 'reply' && drafts[t.id]?.needsReply === false))), bulk: true },
    { key: 'waittag', tagKey: wt, title: `${wt || 'Waiting'} · follow up`, items: open.filter((t) => isWaiting(t)).sort((a, b) => new Date(a.at) - new Date(b.at)) },
    { key: 'waiting', title: 'You replied last', items: open.filter((t) => !isWaiting(t) && t.bucket === 'waiting') },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ]), [state.threads, gone, drafts, view, q, shared, showArchived]);
  // Mail page inbox: one list, newest first, like Gmail.
  const order = all && view === 'inbox' && !q ? open.slice().sort((a, b) => new Date(b.at) - new Date(a.at)) : groups.flatMap((g) => g.items);
  // Mail page (Gmail style): nothing is open until you click an email.
  const selected = order.find((t) => t.id === selectedId) || (all ? null : order[0]) || null;

  // Load the full thread when one is selected
  useEffect(() => {
    if (!selected || threadCache[selected.id]) return;
    const id = selected.id;
    setThreadCache((c) => ({ ...c, [id]: { loading: true } }));
    api('thread', { query: { account: acctOf(selected), id: rid(selected) } })
      .then((d) => setThreadCache((c) => ({ ...c, [id]: { messages: d.messages } })))
      .catch((e) => setThreadCache((c) => ({ ...c, [id]: { error: e.message } })));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, threadCache, api, account]);

  const goNext = (t) => {
    if (all) { setSelectedId(null); return; } // Gmail: after archive/delete, back to the list
    const i = order.findIndex((x) => x.id === t.id);
    setSelectedId((order[i + 1] || order[i - 1] || null)?.id || null);
  };

  const archive = async (list, label, how = 'archive') => {
    if (list.length === 1) goNext(list[0]);
    setGone((g) => ({ ...g, ...Object.fromEntries(list.map((t) => [t.id, how === 'trash' ? 'deleted' : 'archived'])) }));
    setCleared((n) => n + list.length);
    setUndo({ ids: list.map((t) => t.id), list, label, how });
    try { await perAcct(list, (a, ids) => api(how, { body: { account: a, ids } })); }
    catch (e) { setState((s) => ({ ...s, error: `${how === 'trash' ? 'Delete' : 'Archive'} failed: ${e.message}` })); }
  };
  const undoArchive = async () => {
    const u = undo; setUndo(null);
    if (!u) return;
    setGone((g) => { const n = { ...g }; u.ids.forEach((id) => delete n[id]); return n; });
    setCleared((n) => Math.max(0, n - u.ids.length));
    try { await perAcct(u.list, (a, ids) => api(u.how === 'trash' ? 'untrash' : 'unarchive', { body: { account: a, ids } })); }
    catch (e) { setState((s) => ({ ...s, error: `Undo failed: ${e.message}` })); }
  };
  useEffect(() => { if (!undo) return; const t = setTimeout(() => setUndo(null), 8000); return () => clearTimeout(t); }, [undo]);

  // Your Gmail labels: tap to add / remove (the suggested one is highlighted).
  const toggleTag = async (t, name) => {
    const has = (t.tags || []).includes(name);
    setState((s) => ({ ...s, threads: s.threads.map((x) => (x.id === t.id ? { ...x, tags: has ? (x.tags || []).filter((n) => n !== name) : [...(x.tags || []), name] } : x)) }));
    try { await api('tag', { body: { account: acctOf(t), ids: [rid(t)], name, remove: has } }); }
    catch (e) { setState((s) => ({ ...s, error: `Label failed: ${e.message}` })); }
  };
  // "Move to Waiting": label it + take it out of the inbox. It shows under the Waiting tab, oldest first, to follow up.
  const moveTo = async (t, name) => { if (!(t.tags || []).includes(name)) { goNext(t); await toggleTag(t, name); } };
  // Unsubscribe: one-click when the sender allows it (else opens their page), archives all their mail, sweeper keeps them out.
  const fromAddr = (t) => (String(t.lastFrom || '').match(/<([^>]+)>/)?.[1] || String(t.lastFrom || '')).trim().toLowerCase();
  const [removed, setRemoved] = useState([]);
  useEffect(() => { if (token && all) api('removed').then((d) => setRemoved(d.list || [])).catch(() => {}); }, [token, all, api]);
  const unsubscribe = async (t) => {
    const who = fromAddr(t);
    const same = state.threads.filter((x) => x.account === t.account && fromAddr(x) === who);
    if (selected && same.some((x) => x.id === selected.id)) goNext(selected);
    setGone((g) => ({ ...g, ...Object.fromEntries(same.map((x) => [x.id, 'unsubscribed'])) }));
    setCleared((n) => n + same.length);
    try {
      const r = await api('unsubscribe', { body: { account: acctOf(t), id: rid(t) } });
      if ((r.method === 'link' || r.method === 'mailto') && r.url) window.open(r.url, '_blank', 'noopener');
      setNotice(r.method === 'done' ? `Unsubscribed from ${r.name} ✓ · archived ${r.archived}` : r.method === 'none' ? `${r.name} has no unsubscribe link: archived ${r.archived}, the nightly sweeper keeps them out` : `Finish unsubscribing from ${r.name} in the tab that opened · archived ${r.archived}`);
      api('removed').then((d) => setRemoved(d.list || [])).catch(() => {});
    } catch (e) { setState((s) => ({ ...s, error: `Unsubscribe failed: ${e.message}` })); }
  };
  const subs = useMemo(() => {
    const m = {};
    for (const t of state.threads) {
      if (!t.unsubscribe || gone[t.id]) continue;
      const k = `${t.account}|${fromAddr(t)}`;
      (m[k] ||= { key: k, t, name: t.fromName, from: fromAddr(t), account: t.account, n: 0, last: t.at }).n++;
    }
    return Object.values(m).sort((a, b) => b.n - a.n || new Date(b.last) - new Date(a.last));
  }, [state.threads, gone]);
  const waitingTag = shared.find((x) => /waiting/i.test(x.name))?.name;
  // Select many: checkboxes on the list (shift-click selects a range), then one action for all of them.
  const [sel, setSel] = useState(() => new Set());
  const lastPick = useRef(null);
  const pick = (t, range) => {
    setSel((cur) => {
      const n = new Set(cur);
      if (range && lastPick.current) {
        const a = order.findIndex((x) => x.id === lastPick.current); const b = order.findIndex((x) => x.id === t.id);
        if (a >= 0 && b >= 0) { order.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((x) => n.add(x.id)); return n; }
      }
      if (n.has(t.id)) n.delete(t.id); else n.add(t.id);
      return n;
    });
    lastPick.current = t.id;
  };
  const selList = order.filter((t) => sel.has(t.id));
  useEffect(() => { setSel(new Set()); setShowArchived(false); }, [view, q, only]);
  // Drag emails onto a tag in the sidebar: takes off the tag you're viewing (if any) and puts on the one you dropped on.
  const [dragIds, setDragIds] = useState(null);
  const dropOnTag = async (target) => {
    const list = order.filter((t) => (dragIds || []).includes(t.id));
    setDragIds(null);
    if (!list.length) return;
    const names = shared.map((x) => x.name);
    const fromOf = (t) => (view === 'alltags' ? t.tagGroup : names.includes(view) ? view : '');
    const moving = list.filter((t) => fromOf(t) !== target);
    if (!moving.length) return;
    setSel(new Set());
    setState((s) => ({ ...s, threads: s.threads.map((x) => {
      const t = moving.find((m) => m.rid === x.rid && m.account === x.account);
      if (!t) return x;
      const from = fromOf(t);
      const tags = [...new Set([...(x.tags || []).filter((n) => n !== from), target])];
      return { ...x, tags };
    }) }));
    if (view !== 'inbox' && !q) setGone((g) => ({ ...g, ...Object.fromEntries(moving.filter((t) => fromOf(t)).map((t) => [t.id, 'moved'])) }));
    setNotice(`${moving.length} moved to ${target}`);
    try {
      const froms = [...new Set(moving.map(fromOf).filter(Boolean))];
      for (const f of froms) await perAcct(moving.filter((t) => fromOf(t) === f), (a, ids) => api('tag', { body: { account: a, ids, name: f, remove: true } }));
      await perAcct(moving, (a, ids) => api('tag', { body: { account: a, ids, name: target } }));
      loadTags();
    } catch (e) { setState((s) => ({ ...s, error: `Move failed: ${e.message}` })); }
  }; // eslint-disable-line react-hooks/set-state-in-effect
  const bulk = async (how, name) => {
    const list = selList; if (!list.length) return;
    setSel(new Set());
    if (how === 'archive') return archive(list, `${list.length} archived`);
    if (how === 'trash') return archive(list, `${list.length} deleted (in Trash 30 days)`, 'trash');
    if (how === 'unsub') {
      const seen = new Set();
      for (const t of list.filter((x) => x.unsubscribe)) { const k = `${t.account}|${fromAddr(t)}`; if (!seen.has(k)) { seen.add(k); await unsubscribe(t); } }
      return undefined;
    }
    const tag = how === 'wait' ? waitingTag : name;
    setState((s) => ({ ...s, threads: s.threads.map((x) => (sel.has(x.id) && !(x.tags || []).includes(tag) ? { ...x, tags: [...(x.tags || []), tag] } : x)) }));
    try { await perAcct(list, (a, ids) => api('tag', { body: { account: a, ids, name: tag } })); }
    catch (e) { setState((s) => ({ ...s, error: `${tag} failed: ${e.message}` })); }
    return undefined;
  };

  const draftFor = async (t) => {
    const msgs = threadCache[t.id]?.messages;
    if (!msgs) return;
    setDrafts((d) => ({ ...d, [t.id]: { ...(d[t.id] || {}), loading: true, err: null } }));
    try {
      const r = await api('draft', { body: { account: acctOf(t), messages: msgs } });
      const value = { text: r.draft || '', needsReply: r.needs_reply };
      setDrafts((d) => ({ ...d, [t.id]: { ...value, loading: false } }));
      saveDraft(t, value);
    } catch (e) {
      setDrafts((d) => ({ ...d, [t.id]: { ...(d[t.id] || {}), loading: false, err: e.message } }));
    }
  };

  const send = async (t, text) => {
    const msgs = threadCache[t.id]?.messages || [];
    const theirs = [...msgs].reverse().find((m) => !m.mine);
    const last = msgs[msgs.length - 1];
    const to = theirs ? theirs.from : last?.to;
    if (!to) throw new Error('Could not tell who to reply to.');
    await api('send', { body: {
      account: acctOf(t), threadId: rid(t), to,
      subject: last?.subject || t.subject,
      inReplyTo: last?.messageId || '', references: last?.references || '',
      content: text,
    } });
    goNext(t);
    saveDraft(t, null);
    setDrafts((d) => ({ ...d, [t.id]: { text: '', loading: false } }));
    setGone((g) => ({ ...g, [t.id]: 'sent' }));
    setCleared((n) => n + 1);
  };

  /* ── states before the inbox ── */
  if (state.setup) {
    return (
      <Card>
        <h2 className="text-lg font-black text-primary mb-2">Set up Gmail</h2>
        <p className="text-sm text-primary">{state.error}</p>
        <p className="text-sm text-muted mt-2">Add the Google keys to the Hub server, restart it, then reload this page.</p>
      </Card>
    );
  }
  if (accounts === null) return <Card><p className="text-sm text-muted">Loading…</p></Card>;
  if (accounts.length === 0 && personal) {
    return (
      <Card>
        <Mail size={28} className="text-brand mb-2" />
        <h2 className="text-lg font-black text-primary mb-1">Connect your personal Gmail</h2>
        <ol className="text-sm text-primary space-y-1.5 list-decimal pl-5 mt-2">
          <li>Go to <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener noreferrer" className="text-brand underline">myaccount.google.com/apppasswords</a> (signed in to your personal Gmail).</li>
          <li>Name it <b>Hub</b> → Create. Google shows a 16-letter password.</li>
          <li>Paste it into <code className="bg-surface-alt px-1.5 py-0.5 rounded">hub/.env.local</code> over <code className="bg-surface-alt px-1.5 py-0.5 rounded">PUTAPPPASSWORDHERE</code>, save, and tell Claude to restart the server.</li>
        </ol>
        <p className="text-xs text-muted mt-3">If Google says app passwords aren't available, turn on 2-Step Verification for that account first.</p>
      </Card>
    );
  }
  if (accounts.length === 0) {
    return (
      <Card>
        <Mail size={28} className="text-brand mb-2" />
        <h2 className="text-lg font-black text-primary mb-1">Connect your work inbox</h2>
        <p className="text-sm text-muted mb-4">Sign in with Google once. The Hub can then show your inbox, archive, and send replies you approve.</p>
        {notice && <p className="text-sm font-bold text-amber-400 mb-3">{notice}</p>}
        {state.error && <p className="text-sm font-bold text-rose-400 mb-3">{state.error}</p>}
        <button onClick={connect} className="inline-flex items-center gap-2 bg-brand text-black font-black px-5 py-2.5 rounded-2xl hover:brightness-110 cursor-pointer">
          <Mail size={16} /> Connect Gmail
        </button>
      </Card>
    );
  }

  const replyCount = groups[0].items.length;
  const th = selected ? threadCache[selected.id] : null;

  return (
    <section className={`${all ? '' : 'border-y border-card-border'} bg-card overflow-hidden relative`}>
      {all ? (
        <div className="flex items-center gap-2 px-4 py-2 border-b border-card-border">
          <form onSubmit={(e) => { e.preventDefault(); setQ(qIn.trim()); if (view === 'subs') setView('inbox'); }} className="relative flex-1 min-w-0 max-w-xl">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
            <input value={qIn} onChange={(e) => { setQIn(e.target.value); if (!e.target.value) setQ(''); }} placeholder="Search both inboxes (name, words, from:walmart…)"
              className="w-full rounded-xl border border-card-border bg-surface-alt/60 pl-9 pr-8 py-1.5 text-sm text-primary placeholder:text-muted" />
            {qIn && <button type="button" onClick={() => { setQIn(''); setQ(''); }} className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-primary text-sm cursor-pointer">✕</button>}
          </form>
          <select value={only} onChange={(e) => { if (e.target.value === '+') { connect(); return; } setOnly(e.target.value); }}
            className="shrink-0 rounded-xl border border-card-border bg-card px-2.5 py-1.5 text-xs font-bold text-primary cursor-pointer">
            <option value="">📥 Both inboxes</option>
            {accounts.map((a) => <option key={a.email} value={a.email}>{a.personal ? '🏠 Personal' : '💼 Work'}</option>)}
            <option value="+">＋ Connect another inbox</option>
          </select>
          <select value={view} onChange={(e) => { if (e.target.value === 'edit') { setTagEdit(true); return; } setView(e.target.value); setQ(''); setQIn(''); }}
            className="md:hidden shrink-0 rounded-xl border border-card-border bg-card px-2.5 py-1.5 text-xs font-bold text-primary cursor-pointer">
            <option value="inbox">👁 Show: Inbox</option>
            <option value="alltags">👁 Show: All tags</option>
            {shared.map((x) => <option key={x.name} value={x.name}>👁 Show: {x.name}</option>)}
            <option value="subs">👁 Show: Subscriptions{subs.length ? ` (${subs.length})` : ''}</option>
            <option value="edit">✎ Edit tags…</option>
          </select>
          {notice && <span className="min-w-0 truncate text-xs font-bold text-amber-400">{notice} <button onClick={() => setNotice(null)} className="underline cursor-pointer">ok</button></span>}
        </div>
      ) : (
      <div className="flex items-center gap-2 px-4 py-2 border-b border-card-border overflow-x-auto">
        {all && accounts.length > 1 && (
          <button onClick={() => setOnly('')}
            className={`shrink-0 text-xs font-bold px-3 py-1 rounded-full cursor-pointer ${!only ? 'bg-primary text-card' : 'text-muted hover:bg-surface-alt'}`}>
            Both inboxes
          </button>
        )}
        {accounts.map((a) => {
          const on = all ? only === a.email : a.email === account;
          return (
            <button key={a.email} onClick={() => (all ? setOnly(on ? '' : a.email) : setAccount(a.email))}
              className={`shrink-0 text-xs font-bold px-3 py-1 rounded-full cursor-pointer ${on ? 'bg-primary text-card' : 'text-muted hover:bg-surface-alt'}`}>
              {all ? (a.personal ? '🏠 Personal' : '💼 Work') : a.email}
            </button>
          );
        })}
        {!personal && <button onClick={connect} title="Connect another inbox" className="shrink-0 inline-flex items-center gap-1 text-xs font-bold text-muted hover:text-primary px-2 py-1 rounded-full hover:bg-surface-alt cursor-pointer">
          <Plus size={12} /> Inbox
        </button>}
        {notice && <span className="text-xs font-bold text-amber-400 ml-2">{notice} <button onClick={() => setNotice(null)} className="underline cursor-pointer">ok</button></span>}
      {/* Views: Inbox + one tab per tag (a tag tab shows everything with that label, in the inbox or not) */}
      {(all || shared.length > 0) && (
        <div className="flex items-center gap-1.5 overflow-x-auto">
          <span className="shrink-0 mx-1 h-5 w-px bg-card-border" />
          {['inbox', ...shared.map((x) => x.name), ...(all ? ['subs'] : [])].map((v) => (
            <button key={v} onClick={() => setView(v)}
              className={`shrink-0 inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1 rounded-full cursor-pointer border ${view === v ? 'bg-primary text-card border-primary' : 'border-card-border text-muted hover:text-primary'}`}>
              {v !== 'inbox' && v !== 'subs' && <span className="h-2 w-2 rounded-full" style={{ background: colorOf(v) || '#94a3b8' }} />}
              {v === 'inbox' ? 'Inbox' : v === 'subs' ? `📭 Subscriptions${subs.length ? ` · ${subs.length}` : ''}` : v}
            </button>
          ))}
          <button onClick={() => setTagEdit((x) => !x)} className="shrink-0 text-xs font-bold text-muted hover:text-primary px-2 py-1 cursor-pointer">{tagEdit ? 'Done' : '✎ Tags'}</button>
        </div>
      )}
      </div>
      )}
      {tagEdit && <TagEditor tags={shared} onSave={(t) => { saveTags(t); setTagEdit(false); if (view !== 'inbox' && !t.some((x) => x.name === view)) setView('inbox'); }} />}

      <div className={all ? 'flex' : ''}>
      {all && <MailNav dragging={!!dragIds} onDropTag={dropOnTag} view={view} setView={(v) => { setView(v); setQ(''); setQIn(''); }} shared={shared} counts={tagCounts} inboxCount={view === 'inbox' && !q ? order.length : null} subsCount={subs.length} colorOf={colorOf} onEdit={() => setTagEdit(true)} />}
      <div className={all ? 'flex-1 min-w-0' : ''}>
      {view === 'subs' && !q ? (
        <div className="overflow-y-auto md:h-[calc(100vh-100px)] px-4 py-3">
          <p className="text-xs text-muted mb-2">Mailing lists in your inbox right now, most emails first. <b>Unsubscribe</b> = unsubscribe + archive all their emails + the nightly sweeper keeps them out.</p>
          {state.loading && !subs.length && <p className="text-sm text-muted">Checking…</p>}
          {!state.loading && !subs.length && <p className="text-sm text-muted">No mailing lists in your inbox. 🎉</p>}
          <div className="divide-y divide-card-border">
            {subs.map((x) => (
              <div key={x.key} className="flex items-center gap-3 py-2">
                <span className="text-sm">{accounts.find((a) => a.email === x.account)?.personal ? '🏠' : '💼'}</span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-primary truncate">{x.name} <span className="text-xs font-normal text-muted">{x.from}</span></p>
                  <p className="text-xs text-muted truncate">{x.n} in inbox · latest: {x.t.subject}</p>
                </div>
                <button onClick={() => unsubscribe(x.t)} className="shrink-0 rounded-lg bg-red-500/15 px-3 py-1.5 text-xs font-bold text-red-400 hover:bg-red-500/25 cursor-pointer">Unsubscribe</button>
              </div>
            ))}
          </div>
          {removed.length > 0 && (
            <>
              <p className="mt-6 mb-1 text-[10px] font-black uppercase tracking-[0.15em] text-muted">Removed · {removed.length}</p>
              <div className="divide-y divide-card-border">
                {removed.map((x) => (
                  <div key={`${x.account}|${x.from}`} className="flex items-center gap-3 py-1.5 text-sm">
                    <span>{/gmail\.com$/i.test(x.account) ? '🏠' : '💼'}</span>
                    <p className="min-w-0 flex-1 truncate text-secondary">{x.name} <span className="text-xs text-muted">{x.from} · {x.method === 'done' ? 'unsubscribed' : x.method === 'none' ? 'sweeper only' : 'link opened'}</span></p>
                    <button onClick={() => api('removed', { body: { restore: x.from, account: x.account } }).then((d) => setRemoved(d.list || []))} className="shrink-0 text-xs text-muted underline cursor-pointer">Let back in</button>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      ) : all ? (
        selected ? (
          <div className="flex flex-col md:h-[calc(100vh-100px)] min-w-0">
            {state.error && <p className="px-5 pt-2 text-sm font-bold text-rose-400">{state.error}</p>}
            <EmailPane key={selected.id} t={selected} th={th} account={acctOf(selected)} tags={shared.map((x) => x.name)} colorOf={colorOf} onTag={(name) => toggleTag(selected, name)}
              onBack={() => setSelectedId(null)}
              onWait={waitingTag && !(selected.tags || []).includes(waitingTag) ? () => moveTo(selected, waitingTag) : null} waitName={waitingTag}
              onUnsub={selected.unsubscribe ? () => unsubscribe(selected) : null}
              draft={drafts[selected.id]}
              setText={(text) => { setDrafts((d) => ({ ...d, [selected.id]: { ...(d[selected.id] || {}), text } })); saveDraft(selected, { text, needsReply: drafts[selected.id]?.needsReply }); }}
              onRedraft={() => draftFor(selected)}
              onSend={(text) => send(selected, text)}
              onArchive={() => archive([selected], 'Archived')}
              onDelete={() => archive([selected], 'Deleted (in Trash 30 days)', 'trash')}
              onSkip={(() => { const i = order.findIndex((x) => x.id === selected.id); const nx = order[i + 1]; return nx ? () => setSelectedId(nx.id) : null; })()} />
          </div>
        ) : (
          <div className="flex flex-col md:h-[calc(100vh-100px)] min-w-0">
            {/* Gmail toolbar: select all, then actions for what's selected */}
            <div className="flex items-center gap-0.5 px-3 py-1.5 border-b border-card-border">
              <input type="checkbox" checked={sel.size > 0 && sel.size === order.length} ref={(el) => { if (el) el.indeterminate = sel.size > 0 && sel.size < order.length; }}
                onChange={() => setSel(sel.size ? new Set() : new Set(order.map((t) => t.id)))} title="Select all" className="h-4 w-4 mx-2 accent-sky-500 cursor-pointer" disabled={!order.length} />
              {sel.size === 0 ? (
                <button onClick={load} disabled={state.loading} title="Refresh" className={ICON}><RefreshCw size={16} className={state.loading ? 'animate-spin' : ''} /></button>
              ) : (
                <>
                  <button onClick={() => bulk('archive')} title="Archive" className={ICON}><Archive size={16} /></button>
                  <button onClick={() => bulk('trash')} title="Delete" className={ICON}><Trash2 size={16} /></button>
                  {waitingTag && <button onClick={() => bulk('wait')} title={`Tag ${waitingTag}`} className={`${ICON} text-[15px] leading-none`}>⏳</button>}
                  <select value="" onChange={(e) => e.target.value && bulk('tag', e.target.value)} title="Tag" className="mx-1 rounded-md border border-card-border bg-card px-1.5 py-1 text-xs font-bold text-primary cursor-pointer">
                    <option value="">🏷 Tag</option>
                    {shared.map((x) => <option key={x.name} value={x.name}>{x.name}</option>)}
                  </select>
                  {selList.some((t) => t.unsubscribe) && <button onClick={() => bulk('unsub')} title="Unsubscribe" className={`${ICON} text-[15px] leading-none`}>📭</button>}
                  <span className="ml-2 text-xs font-bold text-primary">{sel.size} selected</span>
                </>
              )}
              <span className="ml-auto flex items-center gap-3 text-xs text-muted">
                {cleared > 0 && <span>{cleared} cleared</span>}
                {archivedCount > 0 && <button onClick={() => setShowArchived((x) => !x)} className="font-semibold text-sky-500 cursor-pointer">{showArchived ? 'Hide archived' : `+ ${archivedCount} archived`}</button>}
                {state.loading && !order.length ? 'Loading…' : order.length ? `1–${order.length} of ${order.length}` : ''}
              </span>
            </div>
            {state.error && <p className="px-4 py-2 text-sm font-bold text-rose-400">{state.error}</p>}
            <div className="flex-1 overflow-y-auto">
              {order.map((t) => {
                const isSel = sel.has(t.id);
                return (
                  <div key={t.id} onClick={() => (sel.size ? pick(t) : setSelectedId(t.id))} draggable
                    onDragStart={(e) => { const ids = sel.has(t.id) ? [...sel] : [t.id]; setDragIds(ids); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', `${ids.length} email${ids.length > 1 ? 's' : ''}`); }}
                    onDragEnd={() => setTimeout(() => setDragIds(null), 50)}
                    className={`group relative flex items-center gap-2 pl-3 pr-3 h-10 border-b border-card-border/60 cursor-pointer hover:z-[1] hover:shadow-[inset_1px_0_0_#666,inset_-1px_0_0_#666,0_1px_2px_rgba(0,0,0,.3)] ${isSel ? 'bg-sky-500/15' : t.unread ? 'bg-card' : 'bg-surface-alt/40'}`}>
                    <input type="checkbox" checked={isSel} onClick={(e) => e.stopPropagation()} onChange={(e) => pick(t, e.nativeEvent.shiftKey)} className="h-4 w-4 mx-1 accent-sky-500 cursor-pointer shrink-0" />
                    {accounts.length > 1 && <span className="text-[11px] shrink-0" title={t.account}>{accounts.find((a) => a.email === t.account)?.personal ? '🏠' : '💼'}</span>}
                    <span className={`w-32 sm:w-48 shrink-0 truncate text-sm ${t.unread ? 'font-black text-primary' : 'text-primary/90'}`}>
                      {t.bucket === 'waiting' ? `me, ${t.contact}` : t.fromName}{t.count > 1 && <span className="ml-1 text-[11px] font-normal text-muted">{t.count}</span>}
                    </span>
                    <span className="flex-1 min-w-0 truncate text-sm">
                      {view !== 'inbox' && t.inInbox && <span className="mr-1 rounded bg-surface-alt px-1.5 py-px text-[11px] font-bold text-muted">Inbox</span>}
                      {t.sub && <span className="mr-1 rounded border border-card-border px-1 py-px text-[10px] font-bold text-muted">{t.sub}</span>}
                      {(t.tags || []).filter((n) => n !== view).map((n) => <span key={n} className="mr-1 rounded px-1.5 py-px text-[11px] font-bold text-white" style={{ background: colorOf(n) || '#64748b' }}>{n}</span>)}
                      <span className={t.unread ? 'font-black text-primary' : 'text-primary/90'}>{t.subject}</span>
                      <span className="text-muted"> - {t.snippet}</span>
                    </span>
                    <span className={`shrink-0 w-16 text-right text-xs group-hover:invisible ${t.unread ? 'font-bold text-primary' : 'text-muted'}`}>{shortDate(t.at)}</span>
                    {/* Hover actions, like Gmail */}
                    <div className="absolute right-2 top-1/2 -translate-y-1/2 hidden group-hover:flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
                      <button onClick={() => archive([t], 'Archived')} title="Archive" className={ICON}><Archive size={16} /></button>
                      <button onClick={() => archive([t], 'Deleted (in Trash 30 days)', 'trash')} title="Delete" className={ICON}><Trash2 size={16} /></button>
                      {waitingTag && !(t.tags || []).includes(waitingTag) && <button onClick={() => toggleTag(t, waitingTag)} title={`Tag ${waitingTag}`} className={`${ICON} text-[15px] leading-none`}>⏳</button>}
                    </div>
                  </div>
                );
              })}
              {!state.loading && !order.length && !state.error && (
                <div className="p-10 text-center text-muted"><Check size={24} className="mx-auto mb-2 text-emerald-400" /><p className="text-sm font-bold">{q ? 'No emails found.' : view === 'inbox' ? 'Inbox zero. 🎉' : `Nothing in ${view}.`}</p></div>
              )}
            </div>
          </div>
        )
      ) : (
      <div className={`grid grid-cols-1 ${all ? 'md:grid-cols-[340px_1fr] md:h-[calc(100vh-100px)]' : 'md:grid-cols-[280px_1fr] md:h-[calc(100vh-210px)]'} md:min-h-[420px]`}>
        {/* Left: list */}
        <aside className="min-w-0 border-b md:border-b-0 md:border-r border-card-border flex flex-col min-h-0 max-h-72 md:max-h-none">
          {(
          <div className="flex items-center gap-2 px-4 py-3 border-b border-card-border">
            <input type="checkbox" checked={sel.size > 0 && sel.size === order.length} onChange={() => setSel(sel.size === order.length ? new Set() : new Set(order.map((t) => t.id)))} title="Select all" className="h-4 w-4 accent-sky-500 cursor-pointer" disabled={!order.length} />
            <p className="text-sm font-black text-primary flex-1">
              {state.loading && !state.threads.length ? 'Checking Gmail…' : q ? `${replyCount} found` : view === 'alltags' ? `${order.length} tagged${showArchived ? '' : ' in inbox'}` : view !== 'inbox' ? `${replyCount} in ${view}` : replyCount ? `${replyCount} to reply` : 'All replied'}
              {cleared > 0 && <span className="text-muted font-bold"> · {cleared} cleared</span>}
              {archivedCount > 0 && <button onClick={() => setShowArchived((x) => !x)} className="ml-2 text-[11px] font-semibold text-sky-500 cursor-pointer">{showArchived ? 'Hide archived' : `+ ${archivedCount} archived`}</button>}
            </p>
            <button onClick={load} disabled={state.loading} title="Check for new email"
              className="text-muted hover:text-primary p-1 rounded-lg hover:bg-surface-alt cursor-pointer disabled:opacity-40">
              <RefreshCw size={14} className={state.loading ? 'animate-spin' : ''} />
            </button>
          </div>
          )}
          <div className="flex-1 overflow-y-auto">
            {groups.map((g) => g.items.length > 0 && (
              <div key={g.key}>
                <div className="sticky top-0 z-[1] bg-card flex items-center justify-between px-4 pt-3 pb-1">
                  <p className="text-[10px] font-black uppercase tracking-[0.15em] text-muted inline-flex items-center gap-1.5">{g.tagKey && <span className="h-2 w-2 rounded-full" style={{ background: colorOf(g.tagKey) || '#94a3b8' }} />}{g.title} · {g.items.length}</p>
                  {g.bulk && (
                    <button onClick={() => archive(g.items, `${g.items.length} archived`)}
                      className="inline-flex items-center gap-1 text-[10px] font-black text-brand hover:underline cursor-pointer">
                      <CheckCheck size={11} /> Archive all
                    </button>
                  )}
                </div>
                {g.items.map((t) => (
                  <div key={t.id} className={`group relative flex items-stretch border-l-4 ${sel.has(t.id) ? 'bg-sky-500/10 border-sky-500' : selected?.id === t.id ? 'bg-surface-alt border-brand' : 'border-transparent hover:bg-surface-alt/60'}`}>
                  <label className="flex items-start pl-3 pt-3 cursor-pointer" title="Select">
                    <input type="checkbox" checked={sel.has(t.id)} onChange={(e) => pick(t, e.nativeEvent.shiftKey)} className="h-4 w-4 accent-sky-500 cursor-pointer" />
                  </label>
                  <button onClick={() => (sel.size ? pick(t) : setSelectedId(t.id))}
                    className="flex-1 min-w-0 text-left pl-2.5 pr-4 py-2.5 cursor-pointer">
                    <div className="flex items-baseline gap-2">
                      <p className={`flex-1 min-w-0 text-sm truncate ${t.unread ? 'font-black text-primary' : 'font-bold text-primary/90'}`}>
                        {all && accounts.length > 1 && <span className="mr-1 text-[10px]" title={t.account}>{accounts.find((a) => a.email === t.account)?.personal ? '🏠' : '💼'}</span>}
                        {g.key === 'waiting' || ((g.key === 'tag' || g.tagKey) && t.bucket === 'waiting') ? `To ${t.contact}` : t.fromName}
                        {t.count > 1 && <span className="ml-1 text-[10px] text-muted font-bold">{t.count}</span>}
                      </p>
                      {/waiting/i.test(g.tagKey || (g.key === 'tag' ? view : '')) && t.bucket !== 'waiting' && <span className="shrink-0 text-[10px] font-black text-emerald-500">replied</span>}
                      <span className="shrink-0 text-[11px] text-muted">{ago(t.at)}</span>
                    </div>
                    <p className="text-xs text-primary/80 truncate">{t.sub && <span className="mr-1 rounded border border-card-border px-1 py-px text-[10px] font-bold text-muted">{t.sub}</span>}{(t.tags || []).filter((n) => n !== view && n !== t.tagGroup).map((n) => <span key={n} className="mr-1 rounded px-1 py-px text-[10px] font-bold text-white" style={{ background: colorOf(n) || '#64748b' }}>{n}</span>)}{t.subject}</p>
                    <p className="text-xs text-muted truncate">{t.snippet}</p>
                  </button>
                  {/* Hover actions, like Gmail */}
                  <div className="absolute right-2 top-1.5 hidden group-hover:flex items-center gap-0.5 rounded-lg bg-card border border-card-border shadow px-0.5 py-0.5">
                    <button onClick={() => archive([t], 'Archived')} title="Archive" className="p-1 rounded text-muted hover:text-emerald-500 hover:bg-surface-alt cursor-pointer"><Archive size={14} /></button>
                    <button onClick={() => archive([t], 'Deleted (in Trash 30 days)', 'trash')} title="Delete" className="p-1 rounded text-muted hover:text-red-500 hover:bg-surface-alt cursor-pointer"><Trash2 size={14} /></button>
                    {waitingTag && !(t.tags || []).includes(waitingTag) && <button onClick={() => toggleTag(t, waitingTag)} title={`Tag ${waitingTag}`} className="p-1 rounded text-muted hover:text-amber-500 hover:bg-surface-alt cursor-pointer text-[13px] leading-none">⏳</button>}
                  </div>
                  </div>
                ))}
              </div>
            ))}
            {!state.loading && order.length === 0 && !state.error && (
              <div className="p-6 text-center">
                <Check size={24} className="mx-auto mb-2 text-emerald-400" />
                <p className="text-sm font-black text-primary">{q ? 'No emails found.' : view === 'inbox' ? 'Inbox zero.' : `Nothing tagged ${view}.`}</p>
              </div>
            )}
          </div>
        </aside>

        {/* Right: thread */}
        <div className="min-h-0 min-w-0 flex flex-col">
          {state.error && (
            <div className="px-5 pt-3">
              <p className="text-sm font-bold text-rose-400">{state.error}</p>
              {state.reconnect && <button onClick={connect} className="mt-1 text-sm font-black text-brand underline cursor-pointer">Connect again</button>}
            </div>
          )}
          {sel.size > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 px-5 py-2 border-b border-card-border bg-sky-500/10">
            <span className="text-sm font-black text-primary mr-1">{sel.size} selected</span>
            <button onClick={() => bulk('archive')} className="rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-bold text-white cursor-pointer">Archive</button>
            <button onClick={() => bulk('trash')} className="rounded-lg border border-red-400/50 px-2 py-1 text-xs font-bold text-red-400 cursor-pointer">Delete</button>
            {waitingTag && <button onClick={() => bulk('wait')} className="rounded-lg bg-amber-500 px-2 py-1 text-xs font-bold text-white cursor-pointer">⏳ {waitingTag}</button>}
            <select value="" onChange={(e) => e.target.value && bulk('tag', e.target.value)} className="rounded-lg border border-card-border bg-card px-1.5 py-1 text-xs font-bold text-primary cursor-pointer">
              <option value="">🏷 Tag…</option>
              {shared.map((x) => <option key={x.name} value={x.name}>{x.name}</option>)}
            </select>
            {all && selList.some((t) => t.unsubscribe) && <button onClick={() => bulk('unsub')} className="rounded-lg px-2 py-1 text-xs font-bold text-muted hover:text-red-400 cursor-pointer">📭 Unsubscribe</button>}
            <button onClick={() => setSel(new Set())} className="ml-auto text-muted hover:text-primary px-1 text-sm cursor-pointer" title="Clear selection">✕</button>
          </div>
          )}
          {selected ? (
            <EmailPane hideBar={sel.size > 0} key={selected.id} t={selected} th={th} account={acctOf(selected)} tags={shared.length ? shared.map((x) => x.name) : state.tags || []} colorOf={colorOf} onTag={(name) => toggleTag(selected, name)}
              onWait={waitingTag && !(selected.tags || []).includes(waitingTag) ? () => moveTo(selected, waitingTag) : null} waitName={waitingTag}
              onUnsub={selected.unsubscribe && all ? () => unsubscribe(selected) : null}
              draft={drafts[selected.id]}
              setText={(text) => {
                setDrafts((d) => ({ ...d, [selected.id]: { ...(d[selected.id] || {}), text } }));
                saveDraft(selected, { text, needsReply: drafts[selected.id]?.needsReply });
              }}
              onRedraft={() => draftFor(selected)}
              onSend={(text) => send(selected, text)}
              onArchive={() => archive([selected], 'Archived')}
              onDelete={() => archive([selected], 'Deleted (in Trash 30 days)', 'trash')}
              onSkip={order.length > 1 ? () => goNext(selected) : null} />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center p-8 text-muted">
              <Inbox size={28} className="mb-2" />
              <p className="text-sm font-bold">{state.loading ? 'Loading your inbox…' : 'Nothing left. Hit Done & Next below.'}</p>
            </div>
          )}
        </div>
      </div>

      )}
      </div>
      </div>
      {undo && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-10 flex items-center gap-3 bg-primary text-card text-sm font-bold px-4 py-2 rounded-2xl shadow-xl">
          {undo.label}
          <button onClick={undoArchive} className="font-black underline cursor-pointer">Undo</button>
        </div>
      )}
    </section>
  );
}

// Long tracking URLs → a short clickable link. "( https://… )" loses its brackets.
function Linkify({ text }) {
  const re = /\(?\s*(https?:\/\/[^\s)<>]+)\s*\)?/g;
  const out = []; let last = 0; let m; let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const url = m[1];
    let label = 'link';
    try { const u = new URL(url); label = u.hostname.replace(/^www\./, '') + (u.pathname.length > 1 && url.length < 50 ? u.pathname : ''); } catch { /* keep "link" */ }
    out.push(<a key={i++} href={url} target="_blank" rel="noopener noreferrer" className="text-sky-500 underline break-all">🔗 {label}</a>);
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return <>{out}</>;
}

// Left sidebar like Gmail: Inbox, Subscriptions, then every tag (and its sub-labels) with how many emails it has.
function MailNav({ view, setView, shared, counts, inboxCount, subsCount, colorOf, onEdit, dragging, onDropTag }) {
  const [openSub, setOpenSub] = useState({});
  const [over, setOver] = useState('');
  const isTag = (v) => shared.some((x) => x.name === v);
  const item = (v, label, n, dot, indent) => (
    <button key={v} onClick={() => setView(v)}
      onDragOver={isTag(v) ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (over !== v) setOver(v); } : undefined}
      onDragLeave={isTag(v) ? () => setOver('') : undefined}
      onDrop={isTag(v) ? (e) => { e.preventDefault(); setOver(''); onDropTag?.(v); } : undefined}
      className={`w-full flex items-center gap-2 rounded-r-full ${indent ? 'pl-9' : 'pl-4'} pr-3 py-1.5 text-sm cursor-pointer ${over === v ? 'bg-sky-500/30 ring-2 ring-sky-500 font-bold text-primary' : dragging && isTag(v) ? 'ring-1 ring-dashed ring-sky-500/50 text-primary' : view === v ? 'bg-sky-500/15 font-bold text-primary' : 'text-secondary hover:bg-surface-alt'}`}>
      {dot}
      <span className="flex-1 min-w-0 truncate text-left">{label}</span>
      {n ? <span className="text-[11px] text-muted">{n}</span> : null}
    </button>
  );
  return (
    <nav className="hidden md:block w-52 shrink-0 border-r border-card-border overflow-y-auto md:h-[calc(100vh-100px)] py-2 pr-2">
      {item('inbox', 'Inbox', inboxCount, <Inbox size={15} />)}
      {item('alltags', 'All tags', null, <span className="text-[13px]">🏷</span>)}
      {item('subs', 'Subscriptions', subsCount || null, <span className="text-[13px]">📭</span>)}
      <div className="flex items-center justify-between pl-4 pr-2 mt-4 mb-1">
        <p className="text-[11px] font-bold text-muted">Tags</p>
        <button onClick={onEdit} title="Add / edit tags" className="text-muted hover:text-primary p-0.5 cursor-pointer"><Plus size={14} /></button>
      </div>
      {shared.map((x) => {
        const c = counts[x.name] || {};
        const subs = Object.entries(c.sub || {});
        const total = (c.n || 0) + subs.reduce((t, [, n]) => t + n, 0);
        return (
          <div key={x.name}>
            <div className="flex items-center">
              {subs.length > 0
                ? <button onClick={() => setOpenSub((o) => ({ ...o, [x.name]: !o[x.name] }))} className="pl-1 text-muted cursor-pointer"><ChevronDown size={12} className={openSub[x.name] ? '' : '-rotate-90'} /></button>
                : <span className="pl-1 w-3" />}
              <div className="flex-1 min-w-0">{item(x.name, x.name, total || null, <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ background: colorOf(x.name) || '#94a3b8' }} />)}</div>
            </div>
            {openSub[x.name] && subs.map(([sub, n]) => item(`${x.name}/${sub}`, sub, n || null, <span className="h-2 w-2 rounded-full shrink-0 opacity-60" style={{ background: colorOf(x.name) || '#94a3b8' }} />, true))}
          </div>
        );
      })}
    </nav>
  );
}

// "🏷 Tag ▾": one dropdown with every tag (✓ = on). The suggested one has a ✨.
function TagMenu({ tags, on, suggest, colorOf, onTag, icon }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const sug = suggest && !on.includes(suggest) ? suggest : null;
  return (
    <div className="relative" ref={ref}>
      {icon ? (
        <button onClick={() => setOpen((x) => !x)} title={sug ? `Tag (suggested: ${sug})` : 'Tag'} className={`${ICON} relative`}>
          <Tag size={17} />{sug && <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-brand" />}
        </button>
      ) : (
      <button onClick={() => setOpen((x) => !x)} className={`rounded-full border px-2.5 py-0.5 text-xs font-bold cursor-pointer ${sug ? 'border-brand text-brand-text bg-brand/10' : 'border-card-border text-muted hover:text-primary'}`}>
        🏷 {sug ? `Add tag: ${sug}?` : 'Add tag'} ▾
      </button>
      )}
      {open && (
        <div className="absolute left-0 top-full mt-1 z-20 w-48 rounded-xl border border-card-border bg-card shadow-xl p-1">
          {tags.map((name) => (
            <button key={name} onClick={() => { onTag?.(name); setOpen(false); }}
              className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-primary hover:bg-surface-alt cursor-pointer text-left">
              <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ background: colorOf(name) || '#94a3b8' }} />
              <span className="flex-1">{name}{name === sug ? ' ✨' : ''}</span>
              {on.includes(name) && <Check size={14} className="text-emerald-500" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// The real email, formatted like Gmail. Sandboxed: no scripts run, links open in a new tab, white page like Gmail.
function HtmlEmail({ html }) {
  const ref = useRef(null);
  const [h, setH] = useState(300);
  const doc = `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>body{margin:0;padding:12px;background:#fff;color:#222;font:14px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%!important}</style></head><body>${html}</body></html>`;
  const fit = () => { try { const d = ref.current?.contentDocument; if (d?.body) setH(Math.min(6000, Math.max(80, d.documentElement.scrollHeight))); } catch { /* cross-origin */ } };
  return <iframe ref={ref} title="email" srcDoc={doc} onLoad={() => { fit(); setTimeout(fit, 800); setTimeout(fit, 2500); }} sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" className="mt-2 w-full rounded-xl border-0 bg-white" style={{ height: h }} />;
}

const TAG_COLORS = ['#f59e0b', '#ef4444', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#64748b', '#0ea5e9'];
// Add / rename / recolor / remove shared tags. Saving makes each one a Gmail label in BOTH inboxes.
function TagEditor({ tags, onSave }) {
  const [list, setList] = useState(() => tags.map((t, i) => ({ ...t, color: t.color || TAG_COLORS[i % TAG_COLORS.length] })));
  const [name, setName] = useState('');
  const add = () => { const n = name.trim(); if (!n || list.some((x) => x.name.toLowerCase() === n.toLowerCase())) return; setList((l) => [...l, { name: n, color: TAG_COLORS[l.length % TAG_COLORS.length] }]); setName(''); };
  return (
    <div className="px-4 py-3 border-b border-card-border bg-surface-alt/40 space-y-2">
      {list.map((t, i) => (
        <div key={i} className="flex items-center gap-2">
          <button onClick={() => setList((l) => l.map((x, j) => (j === i ? { ...x, color: TAG_COLORS[(TAG_COLORS.indexOf(x.color) + 1) % TAG_COLORS.length] } : x)))}
            title="Change color" className="h-5 w-5 rounded-full shrink-0 cursor-pointer" style={{ background: t.color }} />
          <input value={t.name} onChange={(e) => setList((l) => l.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
            className="flex-1 min-w-0 rounded-lg border border-card-border bg-card px-2 py-1 text-sm text-primary" />
          <button onClick={() => setList((l) => l.filter((_, j) => j !== i))} title="Remove from the Hub (the Gmail label stays)" className="text-muted hover:text-red-500 p-1 cursor-pointer"><Trash2 size={14} /></button>
        </div>
      ))}
      <div className="flex items-center gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} placeholder="New tag (e.g. Refunds)"
          className="flex-1 min-w-0 rounded-lg border border-card-border bg-card px-2 py-1 text-sm text-primary" />
        <button onClick={add} className="text-xs font-bold text-brand px-2 py-1 cursor-pointer"><Plus size={12} className="inline" /> Add</button>
      </div>
      <button onClick={() => onSave(list.filter((x) => x.name.trim()))} className="w-full rounded-xl bg-brand px-3 py-2 text-sm font-bold text-on-brand cursor-pointer">Save + sync to both Gmails</button>
      <p className="text-[11px] text-muted">Renaming makes a new Gmail label; the old one stays in Gmail.</p>
    </div>
  );
}

function Card({ children }) {
  return <section className="rounded-3xl border border-card-border bg-card p-5 sm:p-6">{children}</section>;
}

const ICON = 'p-2 rounded-full text-muted hover:text-primary hover:bg-surface-alt cursor-pointer';
// Gmail-style date: time today, "Nov 30" this year, else "11/30/25".
function shortDate(iso) {
  const d = new Date(iso), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return d.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: '2-digit' });
}
const BTN = 'inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-bold cursor-pointer';

function EmailPane({ t, th, account, tags = [], colorOf = () => '', onTag, onWait, waitName, onUnsub, hideBar, onBack, draft, setText, onRedraft, onSend, onArchive, onDelete, onSkip }) {
  const scroller = useRef(null);
  const [expanded, setExpanded] = useState({});
  const [replyOpen, setReplyOpen] = useState(false);
  const [plain, setPlain] = useState(false); // show the plain-text version instead of the formatted email
  // Long threads: jump to the newest message. One email: start at the top.
  useEffect(() => { const el = scroller.current; if (el && (th?.messages?.length || 0) > 1) el.querySelector('[data-last]')?.scrollIntoView({ block: 'start' }); }, [th?.messages?.length]);
  const msgs = th?.messages || [];
  const gmailLink = `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(account)}#all/${t.id}`;

  return (
    <>
      {/* Gmail look (Mail page): icon toolbar, big subject, sender + Unsubscribe, Reply under the email */}
      {onBack && (
        <>
          <div className="flex items-center gap-0.5 px-3 py-1.5 border-b border-card-border">
            <button onClick={onBack} title="Back to inbox" className={ICON}><ArrowLeft size={18} /></button>
            <span className="mx-1 h-5 w-px bg-card-border" />
            <button onClick={onArchive} title="Archive" className={ICON}><Archive size={17} /></button>
            <button onClick={onDelete} title="Delete" className={ICON}><Trash2 size={17} /></button>
            {onWait && <button onClick={onWait} title={`Tag ${waitName} (follow up later)`} className={`${ICON} text-[16px] leading-none`}>⏳</button>}
            <span className="mx-1 h-5 w-px bg-card-border" />
            {tags.length > 0 && <TagMenu icon tags={tags} on={t.tags || []} suggest={t.suggest} colorOf={colorOf} onTag={onTag} />}
            <a href={gmailLink} target="_blank" rel="noopener noreferrer" title="Open in Gmail" className={ICON}><ExternalLink size={16} /></a>
            {onSkip && <button onClick={onSkip} title="Next email" className={`${ICON} ml-auto`}><ChevronRight size={18} /></button>}
          </div>
          <div className="px-6 pt-4 pb-1">
            <p className="text-2xl text-primary leading-snug">{t.subject}
              {(t.tags || []).map((name) => (
                <button key={name} onClick={() => onTag?.(name)} title="Remove this tag"
                  className="ml-2 align-middle rounded px-1.5 py-px text-xs font-bold text-white cursor-pointer hover:opacity-80" style={{ background: colorOf(name) || '#64748b' }}>
                  {name} ✕
                </button>
              ))}
            </p>
            <p className="mt-2 text-sm"><b className="text-primary">{t.fromName}</b> <span className="text-xs text-muted">&lt;{(String(t.lastFrom || '').match(/<([^>]+)>/)?.[1] || t.lastFrom)}&gt;</span>
              {onUnsub && <button onClick={onUnsub} className="ml-3 text-sky-500 hover:underline cursor-pointer">Unsubscribe</button>}
            </p>
          </div>
        </>
      )}
      {!hideBar && !onBack && (
        <div className="flex flex-wrap items-center gap-1.5 px-5 py-2 border-b border-card-border">
          {onBack && <button onClick={onBack} title="Back to the list" className={`${ICON} -ml-2`}><ArrowLeft size={18} /></button>}
          <button onClick={() => setReplyOpen(true)} className={`${BTN} bg-brand text-on-brand`}>↩ {t.bucket === 'waiting' ? 'Follow up' : 'Reply'}</button>
          <button onClick={() => { setReplyOpen(true); onRedraft(); }} disabled={!th?.messages} className={`${BTN} border border-card-border text-primary hover:bg-surface-alt disabled:opacity-40`}>✨ Draft</button>
          <span className="mx-1 h-5 w-px bg-card-border" />
          {onWait && <button onClick={onWait} title={`Tag it ${waitName} and take it out of the inbox`} className={`${BTN} bg-amber-500 text-white hover:bg-amber-600`}>⏳ {waitName}</button>}
          <button onClick={onArchive} title="Archive (still in All Mail)" className={`${BTN} bg-emerald-600 text-white hover:bg-emerald-700`}><Archive size={14} /> Archive</button>
          <button onClick={onDelete} title="Move to Trash (gone after 30 days)" className={`${BTN} border border-red-500/40 text-red-500 hover:bg-red-500/10`}><Trash2 size={14} /> Delete</button>
          {tags.length > 0 && <TagMenu tags={tags} on={t.tags || []} suggest={t.suggest} colorOf={colorOf} onTag={onTag} />}
          {onUnsub && <button onClick={onUnsub} title="Unsubscribe + archive all their emails" className={`${BTN} text-muted hover:text-red-400 hover:bg-surface-alt`}>📭 Unsubscribe</button>}
          {onSkip && <button onClick={onSkip} title="Leave it, go to the next one" className={`${BTN} text-muted hover:text-primary hover:bg-surface-alt`}><SkipForward size={14} /> Skip</button>}
          <a href={gmailLink} target="_blank" rel="noopener noreferrer" title="Open in Gmail" className={`${BTN} text-muted hover:text-primary hover:bg-surface-alt`}><ExternalLink size={13} /> Gmail</a>
        </div>
      )}
      {!onBack && <div className="px-5 pt-3 pb-2">
        <p className="text-lg font-black text-primary leading-snug">{t.subject}</p>
        <p className="text-xs text-muted">{t.bucket === 'waiting' ? `You replied last · ${t.contact}` : t.fromName} · {stamp(t.at)}
          {(t.tags || []).map((name) => (
            <button key={name} onClick={() => onTag?.(name)} title="Remove this tag"
              className="ml-1.5 rounded-full px-2 py-px text-[11px] font-bold text-white cursor-pointer hover:opacity-80" style={{ background: colorOf(name) || '#64748b' }}>
              {name} ✕
            </button>
          ))}
        </p>
      </div>}

      <div ref={scroller} className="flex-1 min-h-[200px] overflow-y-auto px-5 py-4 space-y-3">
        {th?.loading && <p className="text-sm text-muted">Loading email…</p>}
        {msgs.some((m) => m.html) && <button onClick={() => setPlain((x) => !x)} className="float-right -mt-1 text-[11px] font-semibold text-muted hover:text-primary cursor-pointer">{plain ? 'Show formatted' : 'Show plain text'}</button>}
        {th?.error && <p className="text-sm font-bold text-rose-400">{th.error}</p>}
        {msgs.map((m, i) => {
          const isLast = i === msgs.length - 1;
          const open = isLast || expanded[m.id];
          return (
            <div key={m.id} data-last={isLast ? '' : undefined} className={`rounded-2xl border border-card-border p-3 ${m.mine ? 'bg-sky-600/10' : 'bg-surface-alt/50'}`}>
              <button onClick={() => !isLast && setExpanded((e) => ({ ...e, [m.id]: !e[m.id] }))}
                className={`w-full flex items-baseline gap-2 text-left ${isLast ? 'cursor-default' : 'cursor-pointer'}`}>
                <span className="flex-1 min-w-0 text-sm font-black text-primary truncate">{m.mine ? 'You' : m.fromName}</span>
                <span className="shrink-0 text-[11px] text-muted">{stamp(m.at)}</span>
                {!isLast && <ChevronDown size={12} className={`text-muted ${open ? '' : '-rotate-90'}`} />}
              </button>
              {open
                ? (m.html && !plain ? <HtmlEmail html={m.html} /> : <p className="mt-2 text-sm text-primary whitespace-pre-wrap break-words">{m.text ? <Linkify text={m.text} /> : '(no text)'}</p>)
                : <p className="text-xs text-muted truncate">{m.text}</p>}
            </div>
          );
        })}
        {onBack && th?.messages && !replyOpen && !draft?.text && !draft?.loading && (
          <div className="flex gap-2 pt-2 pb-6">
            <button onClick={() => setReplyOpen(true)} className="inline-flex items-center gap-2 rounded-full border border-card-border px-5 py-2 text-sm font-semibold text-primary hover:bg-surface-alt cursor-pointer"><Reply size={16} /> {t.bucket === 'waiting' ? 'Follow up' : 'Reply'}</button>
            <button onClick={() => { setReplyOpen(true); onRedraft(); }} className="inline-flex items-center gap-2 rounded-full border border-card-border px-5 py-2 text-sm font-semibold text-primary hover:bg-surface-alt cursor-pointer">✨ Draft with AI</button>
          </div>
        )}
      </div>

      {th?.messages && (replyOpen || draft?.text || draft?.loading) && (
        <div className="border-t border-card-border px-5 py-3">
          <Composer draft={draft} setText={setText} onRedraft={onRedraft} onSend={onSend}
            placeholder={t.bucket === 'waiting' ? 'Type a follow-up' : 'Type your reply'} />
        </div>
      )}
    </>
  );
}
