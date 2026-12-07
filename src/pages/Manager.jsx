import { Children, useCallback, useEffect, useMemo, useState } from 'react';
import { PhoneCall, RefreshCw, Send, Check, X, Wrench, GraduationCap, ChevronDown, MoreHorizontal } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

// Manager: reads every Quo thread + work email, sorts done vs needs you, drafts each next step.
// Nothing happens until Jude taps. What he sends, edits or skips is fed back so it learns.

const URG = { now: 0, today: 1, this_week: 2, later: 3 };
const TYPE_EMOJI = { text: '💬', email: '✉️', call: '📞', schedule: '📅', reschedule: '📅', estimate: '💲', archive: '🗄️', quote: '📝', money: '💵', order: '📦', jobber: '🟢', note: '📌' };

export default function Manager() {
  const { session } = useAuth();
  const token = session?.access_token || '';
  const [data, setData] = useState(null);
  const [tomorrow, setTomorrow] = useState(null);
  const [busy, setBusy] = useState('');
  const [syncing, setSyncing] = useState(false); // background re-read: doesn't lock the buttons
  const [err, setErr] = useState('');
  const [open, setOpen] = useState({ follow: false, more: false });
  const [start, setStart] = useState(null); // how many were on the list when the page opened
  const [filter, setFilterRaw] = useState(() => { try { return localStorage.getItem('mgr-filter') || 'all'; } catch { return 'all'; } });
  const [focusMode, setFocusRaw] = useState(() => { try { return localStorage.getItem('mgr-focus') === '1'; } catch { return false; } });
  const [passed, setPassed] = useState([]); // cards passed on in focus mode (this visit only)
  const setFilter = (v) => { setFilterRaw(v); try { localStorage.setItem('mgr-filter', v); } catch { /* private mode */ } };
  const setFocus = (v) => { setFocusRaw(v); try { localStorage.setItem('mgr-focus', v ? '1' : '0'); } catch { /* private mode */ } };

  const api = useCallback(async (action, body, method) => {
    const r = await fetch(`/api/quo?action=${action}`, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
    return d;
  }, [token]);

  useEffect(() => {
    if (!token) return;
    // Show the saved list right away, then re-read anything new (and nudges that came due) in the background.
    api('manager').then((d) => {
      setData(d);
      setSyncing(true);
      api('manager', {}).then(setData).catch(() => {}).finally(() => setSyncing(false));
    }).catch((e) => setErr(e.message));
    api('manager-tomorrow').then(setTomorrow).catch(() => setTomorrow({ list: [] }));
  }, [token, api]);

  const runAll = async (force) => {
    setBusy(force ? 'force' : 'run'); setErr('');
    try {
      const [d, t] = await Promise.all([api('manager', { force: !!force }), api('manager-tomorrow').catch(() => null)]);
      setData(d); if (t) setTomorrow(t);
    } catch (e) { setErr(e.message); }
    setBusy('');
  };

  const afterCall = async () => {
    setBusy('call'); setErr('');
    try {
      const r = await api('manager-after-call', {});
      setData((d) => ({ ...(d || { items: [] }), items: [r.item, ...((d?.items || []).filter((x) => x.srcId !== r.item.srcId))], focus: r.item.srcId }));
      setTimeout(() => document.getElementById(`m-${r.item.srcId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
    } catch (e) { setErr(e.message); }
    setBusy('');
  };

  const patchItem = (srcId, fn) => setData((d) => ({ ...d, items: d.items.map((x) => (x.srcId === srcId ? fn(x) : x)) }));
  const dropItem = (srcId) => setData((d) => ({ ...d, items: d.items.filter((x) => x.srcId !== srcId) }));

  const markAction = async (it, idx, outcome, extra = {}) => {
    const a = it.actions[idx];
    patchItem(it.srcId, (x) => ({ ...x, doneIdx: [...(x.doneIdx || []), idx] }));
    if ((it.doneIdx || []).length + 1 >= it.actions.length) setTimeout(() => dropItem(it.srcId), 900);
    api('manager-feedback', { srcId: it.srcId, key: it.key, idx, label: a.label, type: a.type, outcome, who: it.src?.who, ...extra }).catch(() => {});
  };

  const sendText = async (it, idx, text) => {
    const a = it.actions[idx];
    setBusy(`send-${it.srcId}-${idx}`);
    try {
      await api('send', { phoneNumberId: it.src.phoneNumberId, to: it.src.phone, content: text, markDone: true }); // Done in Quo: their reply reopens it
      await markAction(it, idx, text.trim() === a.draft.trim() ? 'did' : 'edited', { before: a.draft, after: text });
      // Texted them = their move now. Off the list; their reply (or a 2-day nudge) brings it back with the next step.
      setTimeout(() => clearItem(it, false), 700);
    } catch (e) { setErr(`Didn't send: ${e.message}`); }
    setBusy('');
  };

  const sendConfirm = async (c, text) => {
    setBusy(`confirm-${c.id}`); setErr('');
    try {
      await api('send', { phoneNumberId: c.phoneNumberId, to: c.phone, content: text, markDone: true });
      api('manager-tomorrow', { id: c.id }).catch(() => {});
      setTomorrow((t) => ({ ...t, list: t.list.map((x) => (x.id === c.id ? { ...x, sent: true } : x)) }));
    } catch (e) { setErr(`Didn't send: ${e.message}`); }
    setBusy('');
  };
  const completeToday = async (t) => {
    setTomorrow((x) => ({ ...x, today: x.today.filter((y) => y.id !== t.id) }));
    try { await api('manager-complete', { id: t.id, kind: t.kind }); } catch (e) { setErr(`Couldn't mark it done in Jobber: ${e.message}`); }
  };
  const editTask = async (t, { title, date }) => {
    const moved = date && date > ymdIn(0);
    setTomorrow((x) => ({ ...x, today: moved ? x.today.filter((y) => y.id !== t.id) : x.today.map((y) => (y.id === t.id && title ? { ...y, who: title } : y)) }));
    try { await api('manager-task', { id: t.id, title, date }); } catch (e) { setErr(`Couldn't change it in Jobber: ${e.message}`); }
  };
  const later = async (it, until) => {
    try { const d = await api('manager-later', { srcId: it.srcId, key: it.key, until }); setData((x) => ({ ...x, items: d.items, later: d.later })); } catch (e) { setErr(e.message); }
  };
  const skipConfirm = (c) => {
    api('manager-tomorrow', { id: c.id }).catch(() => {});
    setTomorrow((t) => ({ ...t, list: t.list.map((x) => (x.id === c.id ? { ...x, sent: true, skipped: true } : x)) }));
  };

  const clearItem = async (it, quoDone) => {
    dropItem(it.srcId);
    api('manager-handled', { srcId: it.srcId, key: it.key }).catch(() => {});
    if (quoDone && (it.src?.conversationId || it.src?.phone)) api('done', it.src.conversationId ? { conversationId: it.src.conversationId } : { phone: it.src.phone }).catch(() => {});
  };

  const teach = async (text) => {
    if (!text.trim()) return;
    const r = await api('manager-rule', { text });
    setData((d) => ({ ...d, rules: r.rules }));
  };
  const unteach = async (i) => {
    const r = await api('manager-rule', { remove: i });
    setData((d) => ({ ...d, rules: r.rules }));
  };

  const groups = useMemo(() => {
    const items = data?.items || [];
    const confirmPhones = new Set((tomorrow?.list || []).map((c) => last10(c.phone)));
    const needs = items.filter((x) => x.status === 'needs_you')
      // Tomorrow's confirmations have their own section: drop the AI's copy of the same thing.
      .filter((x) => !(sectionOf(x) === 'confirm' && confirmPhones.has(last10(x.src?.phone))))
      .sort((a, b) => (URG[a.urgency] ?? 9) - (URG[b.urgency] ?? 9) || new Date(b.src?.lastAt || 0) - new Date(a.src?.lastAt || 0));
    const by = (k) => needs.filter((x) => (sectionOf(x) === 'confirm' ? 'owe' : sectionOf(x)) === k);
    return { newLeads: by('new_lead'), owe: by('owe'), followUp: by('follow_up'), needs };
  }, [data, tomorrow]);

  // One list in order of importance. Lower score = do it sooner.
  const queue = useMemo(() => {
    const out = [];
    (tomorrow?.today || []).forEach((t) => out.push({ k: `t-${t.id}`, kind: 'today', t, cat: 'tasks', who: t.who, score: t.kind === 'look' ? 15 : /Overdue/.test(t.line) ? 40 : 32 }));
    (tomorrow?.list || []).filter((c) => !c.sent).forEach((c) => out.push({ k: `c-${c.id}`, kind: 'confirm', c, cat: 'clients', who: c.who, score: 26 }));
    groups.needs.forEach((it) => {
      const sec = sectionOf(it);
      const types = (it.actions || []).map((a) => a.type);
      const money = types.includes('money');
      const cat = money ? 'money' : !it.src?.isClient && (sec === 'new_lead' || sec === 'follow_up' || it.src?.requestId || types.some((t) => ['estimate', 'quote', 'schedule'].includes(t))) ? 'leads' : 'clients';
      const base = { new_lead: 10, owe: 20, follow_up: 36 }[sec] ?? 30;
      out.push({ k: `i-${it.srcId}`, kind: 'item', it, cat, who: it.src?.who, score: (URG[it.urgency] ?? 3) * 12 + base - (money ? 6 : 0) });
    });
    return out.sort((a, b) => a.score - b.score);
  }, [groups, tomorrow]);
  const shown = queue.filter((e) => filter === 'all' || e.cat === filter);
  const ahead = shown.filter((e) => !passed.includes(e.k));
  const passFor = (e) => {
    setPassed((p) => [...p, e.k]);
    if (e.kind === 'item') api('manager-feedback', { srcId: e.it.srcId, key: e.it.key, idx: -1, label: e.it.actions?.[0]?.label || e.it.headline, type: 'card', outcome: 'passed on it for now', who: e.who }).catch(() => {});
  };

  const left = groups.needs.length + (tomorrow?.list || []).filter((c) => !c.sent).length + (tomorrow?.today || []).length;
  if (data && tomorrow && start === null) setStart(left); // first full load sets the day's total
  const total = Math.max(start || 0, left);


  // Coming up: people you're waiting on (nudge 2 days after the last message) + anything set for later.
  const upcoming = useMemo(() => {
    if (!data) return [];
    const waiting = (data.items || []).filter((x) => x.status === 'waiting_on_them').map((x) => {
      const due = new Date(new Date(x.src?.lastAt || 0).getTime() + 2 * 864e5).toLocaleDateString('en-CA');
      return { srcId: x.srcId, who: x.src?.who, headline: x.headline, until: due, label: `Nudge ${niceDay(due)}` };
    });
    const later = (data.later || []).map((l) => ({ ...l, label: `${l.waiting ? 'Nudge ' : ''}${niceDay(l.until)}` }));
    return [...waiting, ...later].sort((a, b) => (a.until > b.until ? 1 : -1));
  }, [data]);

  const renderEntry = (e, big) => {
    if (e.kind === 'today') return <TodayRow key={e.k} t={e.t} onDone={completeToday} onEdit={editTask} />;
    if (e.kind === 'confirm') return <ConfirmRow key={e.k} c={e.c} busy={busy} onSend={sendConfirm} onSkip={skipConfirm} startOpen={big} />;
    return <ItemCard key={e.k} api={api} onLater={later} it={e.it} focus={big || data.focus === e.it.srcId} busy={busy} onSend={sendText} onMark={markAction} onClear={clearItem} onTeach={teach} />;
  };

  return (
    <div className="w-full px-4 md:px-8 py-6">
      <div className="max-w-2xl">
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-black text-primary">To do</h1>
          <div className="flex-1" />
          <button onClick={afterCall} disabled={!!busy} title="Reads the call you just finished and lists every follow-up"
            className="flex items-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 px-3 py-2 text-sm font-bold text-white disabled:opacity-50">
            <PhoneCall size={15} /> {busy === 'call' ? 'Reading the call…' : 'Just got off the phone'}
          </button>
          <button onClick={() => runAll(false)} disabled={!!busy} title="Check everything again"
            className="flex items-center gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2 text-sm font-semibold text-primary disabled:opacity-50">
            <RefreshCw size={15} className={busy === 'run' || busy === 'force' || syncing ? 'animate-spin' : ''} /> {busy === 'run' || syncing ? 'Checking…' : 'Refresh'}
          </button>
          <button onClick={() => setOpen((o) => ({ ...o, more: !o.more }))} title="More" className="rounded-xl border border-border-subtle bg-card p-2 text-primary"><MoreHorizontal size={18} /></button>
        </div>

        {data && tomorrow && (
          <div className="mt-3">
            <div className="flex items-baseline justify-between text-sm">
              <span className="font-semibold text-primary">{left === 0 ? 'All done 🎉' : `${left} left`}</span>
              {total > 0 && <span className="text-muted">{total - left} of {total} done</span>}
            </div>
            <div className="mt-1.5 h-2 rounded-full bg-primary/10 overflow-hidden">
              <div className="h-full bg-emerald-500 transition-all" style={{ width: `${total ? ((total - left) / total) * 100 : 100}%` }} />
            </div>
          </div>
        )}

        {open.more && (
          <div className="mt-3 space-y-3">
            <div className="rounded-xl border border-border-subtle bg-card px-4 py-3 text-sm text-tertiary">
              Reads your Quo texts and calls, work Gmail, open Jobber requests and quotes, and tomorrow's Jobber schedule. Nothing sends until you tap Send.
            </div>
            {data && (
              <>
                <Panel icon={<Wrench size={16} />} title="Tools I keep wishing I had" open={open.tools} toggle={() => setOpen((o) => ({ ...o, tools: !o.tools }))}>
                  {(data.tools || []).length === 0 && <p className="text-sm text-muted">Nothing yet.</p>}
                  {(data.tools || []).map((t) => (
                    <div key={t.idea} className="flex items-start gap-2 py-1.5 border-b border-border-subtle last:border-0">
                      <span className="text-xs font-bold rounded-md bg-amber-500/15 text-amber-400 px-1.5 py-0.5">{t.n}×</span>
                      <div className="min-w-0"><p className="text-sm text-primary">{t.idea}</p><p className="text-xs text-muted truncate">{(t.who || []).join(', ')}</p></div>
                    </div>
                  ))}
                </Panel>
                <Panel icon={<GraduationCap size={16} />} title={`Rules you taught me · ${(data.rules || []).length}`} open={open.rules} toggle={() => setOpen((o) => ({ ...o, rules: !o.rules }))}>
                  <RuleBox onTeach={teach} />
                  {(data.rules || []).map((r, i) => (
                    <div key={i} className="flex items-start gap-2 py-1.5 text-sm text-primary">
                      <span className="flex-1">{r.text}</span>
                      <button onClick={() => unteach(i)} className="text-muted hover:text-red-400"><X size={14} /></button>
                    </div>
                  ))}
                </Panel>
              </>
            )}
          </div>
        )}

        {err && <p className="mt-3 text-sm text-red-400">{err}</p>}
        {!data && !err && <p className="mt-6 text-sm text-muted">Loading…</p>}
        {data && (
          <div className="mt-5 space-y-5">
            <DoneForYou data={data} upcoming={upcoming} />
            {tomorrow && left === 0 && <AllClear />}

            {queue.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {[['all', 'All'], ['leads', 'Leads'], ['clients', 'Clients'], ['money', 'Money'], ['tasks', 'Tasks']].map(([v, label]) => {
                  const n = v === 'all' ? queue.length : queue.filter((e) => e.cat === v).length;
                  if (v !== 'all' && !n && filter !== v) return null;
                  return (
                    <button key={v} onClick={() => setFilter(v)}
                      className={`rounded-full border px-3 py-1.5 text-sm font-semibold ${filter === v ? 'border-emerald-500 bg-emerald-500/15 text-primary' : 'border-border-subtle text-tertiary hover:text-primary'}`}>
                      {label} <span className="text-muted font-normal">{n}</span>
                    </button>
                  );
                })}
                <span className="flex-1" />
                <div className="flex rounded-full border border-border-subtle p-0.5 text-sm font-semibold">
                  <button onClick={() => setFocus(false)} className={`rounded-full px-3 py-1 ${!focusMode ? 'bg-primary/10 text-primary' : 'text-muted'}`}>List</button>
                  <button onClick={() => setFocus(true)} className={`rounded-full px-3 py-1 ${focusMode ? 'bg-primary/10 text-primary' : 'text-muted'}`}>Focus</button>
                </div>
              </div>
            )}

            {focusMode ? (
              ahead.length > 0 ? (
                <div className="space-y-3">
                  <p className="text-xs font-bold uppercase tracking-wide text-muted">Next up · {catLabel(ahead[0].cat)}</p>
                  {renderEntry(ahead[0], true)}
                  <div className="flex items-center gap-3 text-sm">
                    <button onClick={() => passFor(ahead[0])} className="rounded-lg border border-border-subtle px-3 py-1.5 font-semibold text-tertiary hover:text-primary">Not now, next one</button>
                    {ahead.length > 1 && <span className="min-w-0 truncate text-muted">Then: {ahead.slice(1, 3).map((e) => e.who).join(' · ')}{ahead.length > 3 ? ` · ${ahead.length - 3} more` : ''}</span>}
                  </div>
                </div>
              ) : shown.length > 0 ? (
                <div className="rounded-2xl border border-border-subtle bg-card px-5 py-6 text-center">
                  <p className="font-bold text-primary">You went through them all.</p>
                  <button onClick={() => setPassed([])} className="mt-3 rounded-lg bg-primary/10 px-4 py-2 text-sm font-semibold text-primary">Show the {shown.length} you passed on</button>
                </div>
              ) : null
            ) : (
              <div className="space-y-2">{shown.map((e) => renderEntry(e, false))}</div>
            )}

            {upcoming.length > 0 && (
              <div className="border-t border-border-subtle pt-3">
                <Section title={`Coming up · ${upcoming.length}`} open={open.follow} toggle={() => setOpen((o) => ({ ...o, follow: !o.follow }))}>
                  {upcoming.map((l) => (
                    <div key={l.srcId} className="flex items-center gap-3 rounded-xl border border-border-subtle bg-card px-3 py-2 text-sm">
                      <span className="min-w-0 flex-1 truncate text-primary"><b>{l.who}</b> · {l.headline}</span>
                      <span className="shrink-0 text-xs text-muted">{l.label}</span>
                    </div>
                  ))}
                </Section>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// Old cached items have no section yet: guess from the headline until the next read.
function sectionOf(it) {
  if (it.section) return it.section;
  const h = `${it.headline} ${(it.actions || []).map((a) => a.label).join(' ')}`;
  if (/never contacted|no contact|nobody has|no one has|hasn't heard|no reply yet/i.test(h) && /request|lead/i.test(h)) return 'new_lead';
  if (/follow.?up|check.?in|nudge|no answer|no reply/i.test(h)) return 'follow_up';
  return 'owe';
}
const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const catLabel = (c) => ({ leads: 'Lead', clients: 'Client', money: 'Money', tasks: 'Task' }[c] || '');

// What the office manager already handled on its own, so Jude sees the work without doing it.
function DoneForYou({ data, upcoming }) {
  const [open, setOpen] = useState(false);
  const items = data?.items || [];
  const sorted = items.filter((x) => x.status === 'done');
  const waiting = upcoming.filter((u) => u.label.startsWith('Nudge'));
  const later = upcoming.length - waiting.length;
  const drafted = items.filter((x) => x.status === 'needs_you' && (x.actions || []).some((a) => a.draft)).length;
  const lines = [
    sorted.length > 0 && [`Read ${sorted.length} conversation${sorted.length === 1 ? '' : 's'} that need nothing from you`, sorted.map((x) => x.src?.who).filter(Boolean)],
    drafted > 0 && [`Wrote ${drafted} text${drafted === 1 ? '' : 's'} for you to send`, []],
    waiting.length > 0 && [`Watching ${waiting.length} ${waiting.length === 1 ? 'person' : 'people'} who owe you an answer. Nudges them every 2 days`, waiting.map((w) => w.who).filter(Boolean)],
    later > 0 && [`Holding ${later} for later. They come back on their day`, []],
  ].filter(Boolean);
  if (!lines.length) return null;
  return (
    <section className="rounded-2xl border border-border-subtle bg-card px-4 py-3">
      <button onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2 text-sm font-bold text-primary">
        🤖 Done for you <span className="font-normal text-muted">· {lines.length}</span><span className="flex-1" /><ChevronDown size={16} className={open ? '' : '-rotate-90'} />
      </button>
      <div className="mt-1.5 space-y-1">
        {lines.map(([text, who]) => (
          <div key={text} className="text-sm text-tertiary">
            <span className="text-emerald-500">✓</span> {text}
            {open && who.length > 0 && <p className="ml-4 text-xs text-muted">{who.slice(0, 12).join(', ')}{who.length > 12 ? ` +${who.length - 12}` : ''}</p>}
          </div>
        ))}
      </div>
    </section>
  );
}

const VERSES = [
  ['Come to me, all you who are weary and burdened, and I will give you rest.', 'Matthew 11:28'],
  ['Be still, and know that I am God.', 'Psalm 46:10'],
  ['The Lord is my shepherd, I lack nothing. He makes me lie down in green pastures.', 'Psalm 23:1-2'],
  ['Do not be anxious about anything, but in every situation, by prayer and petition, with thanksgiving, present your requests to God.', 'Philippians 4:6'],
  ['Commit to the Lord whatever you do, and he will establish your plans.', 'Proverbs 16:3'],
  ['This is the day that the Lord has made; let us rejoice and be glad in it.', 'Psalm 118:24'],
  ['Whatever you do, work at it with all your heart, as working for the Lord.', 'Colossians 3:23'],
  ['Peace I leave with you; my peace I give you.', 'John 14:27'],
  ['The Lord will fight for you; you need only to be still.', 'Exodus 14:14'],
  ['Trust in the Lord with all your heart and lean not on your own understanding.', 'Proverbs 3:5'],
];
const verseOfDay = () => VERSES[Math.floor((Date.now() - new Date().getTimezoneOffset() * 6e4) / 864e5) % VERSES.length];
function AllClear() {
  const [[text, ref]] = useState(verseOfDay);
  return (
    <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 px-6 py-10 text-center">
      <p className="text-3xl">🌿</p>
      <p className="mt-2 text-xl font-black text-primary">Everything's clear. Enjoy the peace.</p>
      <p className="mt-4 text-base italic text-secondary">"{text}"</p>
      <p className="mt-1 text-sm text-muted">{ref}</p>
    </div>
  );
}
const niceDay = (ymd) => new Date(`${ymd}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const ymdIn = (days) => { const d = new Date(Date.now() + days * 864e5); return d.toLocaleDateString('en-CA'); };

function TodayRow({ t, onDone, onEdit }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(t.who);
  const [date, setDate] = useState('');
  const task = t.kind === 'task';
  const save = () => { onEdit(t, { title: title.trim() !== t.who ? title.trim() : undefined, date: date || undefined }); setOpen(false); setDate(''); };
  return (
    <div className="rounded-2xl border border-border-subtle bg-card">
      <div className="flex items-center gap-3 px-4 py-3">
        <button onClick={() => onDone(t)} title={t.kind === 'look' ? 'Mark the assessment complete in Jobber' : 'Done (take it off this list)'}
          className="h-6 w-6 shrink-0 rounded-full border-2 border-border-subtle hover:border-emerald-500 hover:bg-emerald-500/20" />
        <button onClick={() => task && setOpen((v) => !v)} className={`min-w-0 flex-1 text-left ${task ? '' : 'cursor-default'}`}>
          <p className="font-bold text-primary truncate">{t.who}</p>
          <p className={`text-sm truncate ${/Overdue/.test(t.line) ? 'text-amber-500' : 'text-tertiary'}`}>{t.line}</p>
        </button>
        {t.url && <a href={t.url} target="_blank" rel="noreferrer" className="text-xs text-muted hover:text-primary">Jobber</a>}
      </div>
      {open && task && (
        <div className="space-y-2 px-4 pb-4">
          <input value={title} onChange={(e) => setTitle(e.target.value)} className="w-full rounded-lg border border-border-subtle bg-transparent px-3 py-2 text-sm text-primary" />
          <div className="flex flex-wrap items-center gap-2">
            {[['Tomorrow', 1], ['In 3 days', 3], ['Next week', 7]].map(([l, n]) => (
              <button key={n} onClick={() => setDate(ymdIn(n))} className={`rounded-lg border px-3 py-1.5 text-sm ${date === ymdIn(n) ? 'border-emerald-500 bg-emerald-500/15 text-primary' : 'border-border-subtle text-tertiary'}`}>{l}</button>
            ))}
            <input type="date" value={date} min={ymdIn(0)} onChange={(e) => setDate(e.target.value)} className="rounded-lg border border-border-subtle bg-transparent px-2 py-1.5 text-sm text-primary" />
          </div>
          <div className="flex items-center gap-2">
            <button onClick={save} disabled={!title.trim() || (title.trim() === t.who && !date)} className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-4 py-2 text-sm font-bold text-white disabled:opacity-40">Save to Jobber</button>
            <button onClick={() => { setOpen(false); setTitle(t.who); setDate(''); }} className="px-3 py-2 text-sm text-muted">Cancel</button>
            {date && <span className="text-xs text-muted">Moves to {niceDay(date)}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

function LaterMenu({ onPick }) {
  const [custom, setCustom] = useState('');
  const opts = [['Tomorrow', 1], ['In 3 days', 3], ['Next week', 7], ['In 2 weeks', 14]];
  return (
    <div className="p-1">
      {opts.map(([label, n]) => (
        <button key={n} onClick={() => onPick(ymdIn(n))} className="flex w-full justify-between rounded-lg px-3 py-2 text-left hover:bg-primary/10">
          <span>{label}</span><span className="text-xs text-muted">{niceDay(ymdIn(n))}</span>
        </button>
      ))}
      <div className="flex gap-1 px-2 py-1.5">
        <input type="date" value={custom} min={ymdIn(1)} onChange={(e) => setCustom(e.target.value)} className="min-w-0 flex-1 rounded-lg border border-border-subtle bg-transparent px-2 py-1 text-sm text-primary" />
        <button disabled={!custom} onClick={() => onPick(custom)} className="rounded-lg bg-primary/10 px-2 text-sm font-semibold disabled:opacity-40">Set</button>
      </div>
    </div>
  );
}

function Group({ title, hint, count, show = true, children }) {
  if (!show || (!count && !Children.count(children))) return null;
  return (
    <section>
      <div className="mb-2 flex items-baseline gap-2">
        <h2 className="text-lg font-black text-primary">{title}</h2>
        {count > 0 && <span className="rounded-full bg-primary/10 px-2 text-xs font-bold text-primary">{count}</span>}
        <span className="text-xs text-muted truncate">{hint}</span>
      </div>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function ConfirmRow({ c, busy, onSend, onSkip, startOpen = false }) {
  const [open, setOpen] = useState(startOpen);
  const [text, setText] = useState(c.draft);
  const sending = busy === `confirm-${c.id}`;
  return (
    <div className={`rounded-2xl border border-border-subtle bg-card ${c.sent ? 'opacity-60' : ''}`}>
      <div className="flex items-center gap-3 px-4 py-3">
        <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 ${c.sent ? 'border-emerald-500 bg-emerald-500 text-white' : 'border-border-subtle'}`}>{c.sent && <Check size={14} />}</span>
        <button onClick={() => setOpen((v) => !v)} className="min-w-0 flex-1 text-left">
          <p className={`font-bold text-primary truncate ${c.sent ? 'line-through' : ''}`}>{c.who}</p>
          <p className="text-sm text-tertiary truncate">{c.when} · {c.kind === 'look' ? 'Look' : 'Job'}{c.street ? ` · ${c.street}` : ''}</p>
        </button>
        {c.sent ? <span className="text-xs text-muted">{c.skipped ? 'Skipped' : 'Confirmed'}</span>
          : <button onClick={() => setOpen((v) => !v)} className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-sm font-bold text-white">Confirm</button>}
      </div>
      {open && !c.sent && (
        <div className="px-4 pb-4">
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} className="w-full rounded-lg border border-border-subtle bg-transparent px-3 py-2 text-sm text-primary" />
          <div className="mt-2 flex items-center gap-2">
            <button onClick={() => onSend(c, text)} disabled={!!busy || !text.trim() || !c.phone}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold px-4 py-2 disabled:opacity-40">
              <Send size={14} /> {sending ? 'Sending…' : 'Send'}
            </button>
            <button onClick={() => onSkip(c)} className="rounded-lg px-3 py-2 text-sm text-muted hover:text-primary">Already did it</button>
            <span className="flex-1" />
            {c.url && <a href={c.url} target="_blank" rel="noreferrer" className="text-xs text-muted hover:text-primary">Jobber</a>}
          </div>
          {!c.phone && <p className="mt-1 text-xs text-amber-500">No phone number in Jobber.</p>}
        </div>
      )}
    </div>
  );
}

function Section({ title, open, toggle, extra, children }) {
  return (
    <div className="pt-3">
      <div className="flex items-center gap-2">
        <button onClick={toggle} className="flex items-center gap-1 text-sm font-bold uppercase tracking-wide text-tertiary">
          <ChevronDown size={16} className={open ? '' : '-rotate-90'} /> {title}
        </button>
        <div className="flex-1" />{extra}
      </div>
      {open && <div className="mt-2 space-y-1.5">{children}</div>}
    </div>
  );
}

function Panel({ icon, title, open, toggle, children }) {
  return (
    <section className="rounded-2xl border border-border-subtle bg-card p-4">
      <button onClick={toggle} className="flex w-full items-center gap-2 text-sm font-bold text-primary">{icon}{title}<span className="flex-1" /><ChevronDown size={16} className={open ? '' : '-rotate-90'} /></button>
      {open && <div className="mt-3">{children}</div>}
    </section>
  );
}

function RuleBox({ onTeach, placeholder = 'Teach me a rule, e.g. "Never follow up with Josh until spring"' }) {
  const [v, setV] = useState('');
  return (
    <form onSubmit={(e) => { e.preventDefault(); onTeach(v); setV(''); }} className="flex gap-2">
      <input value={v} onChange={(e) => setV(e.target.value)} placeholder={placeholder} className="flex-1 min-w-0 rounded-lg border border-border-subtle bg-transparent px-3 py-1.5 text-sm text-primary" />
      <button className="rounded-lg bg-primary/10 px-3 text-sm font-semibold text-primary">Save</button>
    </form>
  );
}

function History({ api, it }) {
  const [items, setItems] = useState(null);
  const [err, setErr] = useState('');
  const [all, setAll] = useState(false);
  useEffect(() => {
    if (it.src?.source !== 'text' || !it.src?.phone) return;
    api('thread', { phone: it.src.phone }).then((d) => setItems(d.items || [])).catch((e) => setErr(e.message));
  }, [api, it.src?.phone, it.src?.source, it.key]);
  if (it.src?.source !== 'text') return null;
  if (err) return <p className="text-xs text-red-400 mb-2">{err}</p>;
  if (!items) return <p className="text-xs text-muted mb-2">Loading chat…</p>;
  const shown = all ? items : items.slice(-8);
  const when = (iso) => new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return (
    <div className="mb-3 rounded-xl border border-border-subtle p-3 max-h-80 overflow-y-auto space-y-2">
      {!all && items.length > 8 && <button onClick={() => setAll(true)} className="text-xs text-muted underline">Show older</button>}
      {shown.map((m) => {
        const me = m.dir === 'outgoing';
        if (m.type === 'call') {
          const mins = Math.round((m.duration || 0) / 60);
          return <p key={m.id} className="text-center text-xs text-muted">📞 {me ? 'You called' : 'They called'} · {m.duration ? `${mins || '<1'} min` : 'no answer'} · {when(m.at)}</p>;
        }
        return (
          <div key={m.id} className={`flex ${me ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[85%] rounded-2xl px-3 py-1.5 text-sm ${me ? 'bg-emerald-600 text-white' : 'bg-primary/10 text-primary'}`}>
              {m.text || '📷 Photo'}
              {(m.media || []).length > 0 && m.text && <span className="opacity-70"> · 📷</span>}
              <div className={`text-[10px] mt-0.5 ${me ? 'text-white/70' : 'text-muted'}`}>{when(m.at)}</div>
              {/undeliver|fail/i.test(m.status || '') && <div className="text-[11px] font-bold text-red-200 mt-0.5">⚠️ Not delivered</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function ItemCard({ api, onLater, it, focus, busy, onSend, onMark, onClear, onTeach }) {
  const [laterOpen, setLaterOpen] = useState(false);
  const [open, setOpen] = useState(focus);
  const [teachOpen, setTeachOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const left = it.actions.map((a, idx) => ({ a, idx })).filter((x) => !(it.doneIdx || []).includes(x.idx));
  const next = left[0];
  const failed = /undeliver/i.test(`${it.headline} ${(it.actions || []).map((x) => x.why).join(' ')}`);
  return (
    <section id={`m-${it.srcId}`} className={`rounded-2xl border bg-card ${focus ? 'border-emerald-500 ring-2 ring-emerald-500/40' : 'border-border-subtle'}`}>
      <div className="flex items-center gap-3 px-4 py-3">
        <button onClick={() => onClear(it, true)} title="Done: take it off the list"
          className="h-6 w-6 shrink-0 rounded-full border-2 border-border-subtle hover:border-emerald-500 hover:bg-emerald-500/20" />
        <button onClick={() => setOpen((v) => !v)} className="min-w-0 flex-1 text-left">
          <p className="font-bold text-primary truncate">{it.src?.who}</p>
          <p className="text-sm text-tertiary truncate">{next ? next.a.label : it.headline}</p>
        </button>
        {it.src?.jobberUrl && <a href={it.src.jobberUrl} target="_blank" rel="noreferrer" className="shrink-0 rounded-lg px-2 py-1 text-xs font-semibold text-muted hover:bg-primary/10 hover:text-primary">{/quotes/.test(it.src.jobberUrl) ? 'Quote' : 'Request'}</a>}
        <div className="relative shrink-0">
          <button onClick={() => setLaterOpen((v) => !v)} className="rounded-lg px-2 py-1 text-xs font-semibold text-muted hover:bg-primary/10 hover:text-primary">Later</button>
          {laterOpen && <div className="absolute right-0 top-8 z-20 w-60 rounded-xl border border-border-subtle bg-card shadow-xl text-sm text-primary"><LaterMenu onPick={(d) => { setLaterOpen(false); onLater(it, d); }} /></div>}
        </div>
        {failed && <span className="text-xs font-bold rounded-md bg-red-500/15 text-red-400 px-1.5 py-0.5 shrink-0">Text failed</span>}
        <ChevronDown size={18} onClick={() => setOpen((v) => !v)} className={`cursor-pointer text-muted shrink-0 ${open ? '' : '-rotate-90'}`} />
      </div>
      {open && (
        <div className="px-4 pb-4 -mt-1">
          <p className="text-sm text-secondary mb-3">{it.headline}</p>
          <History api={api} it={it} />
          <div className="space-y-2">
            {left.map(({ a, idx }) => <ActionRow key={idx} it={it} a={a} idx={idx} busy={busy} onSend={onSend} onMark={onMark} api={api} />)}
          </div>
          <div className="mt-3 flex items-center gap-4 text-xs text-muted">
            {it.src?.conversationId && <a href={`https://my.quo.com/inbox/${it.src.phoneNumberId}/c/${it.src.conversationId}`} target="_blank" rel="noreferrer" className="hover:text-primary">Quo</a>}
            {it.src?.source === 'email' && <a href="/mail" className="hover:text-primary">Mail</a>}
            <span className="flex-1" />
            <div className="relative">
              <button onClick={() => setMenu((v) => !v)} className="rounded-lg border border-border-subtle p-1.5 text-primary"><MoreHorizontal size={16} /></button>
              {menu && (
                <div className="absolute right-0 bottom-9 z-10 w-52 rounded-xl border border-border-subtle bg-card p-1 shadow-xl text-sm text-primary">
                  <button onClick={() => { setMenu(false); setTeachOpen(true); }} className="block w-full rounded-lg px-3 py-2 text-left hover:bg-primary/10">Teach me about them</button>
                  <button onClick={() => { setMenu(false); onTeach(`${it.src?.who}${it.src?.phone ? ` ${it.src.phone}` : ''}: forget them. Mark done, no follow-ups, unless they reach out again.`); onClear(it, false); }} className="block w-full rounded-lg px-3 py-2 text-left text-red-400 hover:bg-red-500/10">Forget them</button>
                </div>
              )}
            </div>
          </div>
          {teachOpen && <div className="mt-2"><RuleBox onTeach={(t) => { onTeach(`${it.src?.who}: ${t}`); setTeachOpen(false); }} placeholder={`Something to always know about ${it.src?.who}…`} /></div>}
        </div>
      )}
    </section>
  );
}

function ActionRow({ it, a, idx, busy, onSend, onMark, api }) {
  const [text, setText] = useState(a.draft || '');
  const [redo, setRedo] = useState('');
  const [redoing, setRedoing] = useState(false);
  const [redoErr, setRedoErr] = useState('');
  const redraft = async (e) => {
    e.preventDefault();
    if (!redo.trim()) return;
    setRedoing(true); setRedoErr('');
    try { const d = await api('manager-redraft', { srcId: it.srcId, key: it.key, idx, current: text, instruction: redo }); setText(d.draft); setRedo(''); } catch (er) { setRedoErr(er.message); }
    setRedoing(false);
  };
  const canText = a.type === 'text' && it.src?.source === 'text' && it.src?.phone && it.src?.phoneNumberId;
  const { session } = useAuth();
  const [archiving, setArchiving] = useState(false);
  const archive = async () => {
    setArchiving(true); setRedoErr('');
    try {
      const r = await fetch('/api/jobber-data?action=lead-archive', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` }, body: JSON.stringify({ requestId: it.src.requestId }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Error ${r.status}`);
      onMark(it, idx, 'did');
    } catch (e) { setRedoErr(`Couldn't archive in Jobber: ${e.message}`); }
    setArchiving(false);
  };
  const [moveTo, setMoveTo] = useState(a.move_to || '');
  const [moving, setMoving] = useState(false);
  const move = async () => {
    setMoving(true); setRedoErr('');
    try {
      const r = await fetch('/api/quo?action=manager-move', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` }, body: JSON.stringify({ requestId: it.src.requestId, when: moveTo }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Error ${r.status}`);
      onMark(it, idx, 'did');
    } catch (e) { setRedoErr(`Couldn't move it in Jobber: ${e.message}`); }
    setMoving(false);
  };
  // Book a new assessment visit on their Jobber request (30 min, Eastern time).
  const [booking, setBooking] = useState(false);
  const book = async () => {
    const [date, time] = moveTo.split('T');
    setBooking(true); setRedoErr('');
    try {
      const r = await fetch('/api/jobber-data?action=request-action', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` }, body: JSON.stringify({ id: it.src.requestId, op: 'assessment', date, time: (time || '').slice(0, 5), minutes: 30 }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Error ${r.status}`);
      onMark(it, idx, 'did');
    } catch (e) { setRedoErr(`Couldn't book it in Jobber: ${e.message}`); }
    setBooking(false);
  };
  const link = a.type === 'estimate' ? { href: '/work-leads', label: 'Open Work leads' } : a.type === 'quote' ? { href: '/quotes?new=1', label: 'Make the quote' } : null;
  const sending = busy === `send-${it.srcId}-${idx}`;
  const blanks = /\[[^\]]+\]/.test(text);
  return (
    <div className="rounded-xl bg-primary/5 p-3">
      <p className="text-sm font-semibold text-primary">{TYPE_EMOJI[a.type] || '•'} {a.label}</p>
      {a.draft && (
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={Math.min(6, Math.max(2, Math.ceil(text.length / 70)))}
          className="mt-2 w-full rounded-lg border border-border-subtle bg-transparent px-3 py-2 text-sm text-primary" />
      )}
      {a.draft && (
        <form onSubmit={redraft} className="mt-2 flex gap-2">
          <input value={redo} onChange={(e) => setRedo(e.target.value)} disabled={redoing}
            placeholder="Redo it… e.g. reassure her, mention we can do the 11th"
            className="flex-1 min-w-0 rounded-lg border border-border-subtle bg-transparent px-3 py-1.5 text-sm text-primary" />
          <button disabled={redoing || !redo.trim()} className="rounded-lg border border-border-subtle px-3 text-sm font-semibold text-primary disabled:opacity-40">{redoing ? 'Writing…' : '✨ Redo'}</button>
        </form>
      )}
      {redoErr && <p className="text-xs text-red-400 mt-1">{redoErr}</p>}
      {blanks && <p className="text-xs text-amber-500 mt-1">Fill in the [brackets] first.</p>}
      <div className="mt-2 flex items-center gap-2">
        {a.type === 'reschedule' && it.src?.requestId ? (
          <>
            <input type="datetime-local" value={moveTo} onChange={(e) => setMoveTo(e.target.value)} className="rounded-lg border border-border-subtle bg-transparent px-2 py-1.5 text-sm text-primary" />
            <button onClick={move} disabled={moving || !moveTo} className="flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold px-4 py-2 disabled:opacity-40">
              📅 {moving ? 'Moving…' : 'Move in Jobber'}
            </button>
          </>
        ) : a.type === 'schedule' && it.src?.requestId ? (
          <>
            <input type="datetime-local" value={moveTo} onChange={(e) => setMoveTo(e.target.value)} className="rounded-lg border border-border-subtle bg-transparent px-2 py-1.5 text-sm text-primary" />
            <button onClick={book} disabled={booking || !moveTo} className="flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold px-4 py-2 disabled:opacity-40">
              📅 {booking ? 'Booking…' : 'Book in Jobber'}
            </button>
          </>
        ) : a.type === 'archive' && it.src?.requestId ? (
          <button onClick={archive} disabled={archiving} className="flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold px-4 py-2 disabled:opacity-40">
            🗄️ {archiving ? 'Archiving…' : 'Archive in Jobber'}
          </button>
        ) : link ? (
          <>
            <a href={link.href} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold px-4 py-2">{link.label}</a>
            <button onClick={() => onMark(it, idx, 'did')} className="rounded-lg border border-border-subtle px-3 py-2 text-sm font-semibold text-primary"><Check size={14} className="inline" /> Done</button>
          </>
        ) : canText ? (
          <button onClick={() => onSend(it, idx, text)} disabled={!!busy || !text.trim() || blanks}
            className="flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold px-4 py-2 disabled:opacity-40">
            <Send size={14} /> {sending ? 'Sending…' : 'Send'}
          </button>
        ) : (
          <button onClick={() => { if (a.draft) navigator.clipboard?.writeText(text); onMark(it, idx, 'did'); }}
            className="flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold px-4 py-2">
            <Check size={14} /> {a.draft ? 'Copy + done' : 'Done'}
          </button>
        )}
        <button onClick={() => onMark(it, idx, 'skipped')} className="rounded-lg px-3 py-2 text-sm text-muted hover:text-primary">Skip</button>
      </div>
    </div>
  );
}
