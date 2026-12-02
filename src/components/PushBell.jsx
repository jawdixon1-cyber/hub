import { useEffect, useRef, useState } from 'react';
import { Bell, BellRing } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useNavigate } from 'react-router-dom';

// Bell in the top bar: turns on Hub push notifications on this device (owner only).
// iPhone: works when the Hub is opened from the Home Screen icon (Share → Add to Home Screen).
const b64ToBytes = (b64) => {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
};

export default function PushBell() {
  const { session, isOwner } = useAuth();
  const [open, setOpen] = useState(false);
  const [on, setOn] = useState(false);
  const [msg, setMsg] = useState('');
  const ref = useRef(null);
  const navigate = useNavigate();
  // The log of everything the Hub pinged you about. Unread = newer than the last time you opened the bell (this device).
  const [log, setLog] = useState([]);
  const [seen, setSeen] = useState(() => { try { return localStorage.getItem('hub-notif-seen') || ''; } catch { return ''; } });
  const [all, setAll] = useState(false);
  useEffect(() => {
    if (!session?.access_token || !isOwner) return undefined;
    const load = () => fetch('/api/app-state?key=notif-log', { headers: { Authorization: `Bearer ${session.access_token}` } })
      .then((r) => r.json()).then((d) => { if (Array.isArray(d.list)) setLog(d.list); }).catch(() => {});
    load();
    const t = setInterval(load, 60000);
    const vis = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', vis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', vis); };
  }, [session?.access_token, isOwner]);
  const unread = log.filter((n) => n.at > seen).length;
  const markSeen = () => { const now = log[0]?.at || new Date().toISOString(); setSeen(now); try { localStorage.setItem('hub-notif-seen', now); } catch { /* storage blocked */ } };
  const ago = (iso) => { const m = Math.round((Date.now() - new Date(iso)) / 6e4); return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); };
  const supported = typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const standalone = typeof window !== 'undefined' && (window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone);
  const isIOS = typeof navigator !== 'undefined' && /iPhone|iPad/.test(navigator.userAgent);

  useEffect(() => {
    if (!supported) return;
    navigator.serviceWorker.ready.then((r) => r.pushManager.getSubscription()).then((s) => setOn(!!s && Notification.permission === 'granted')).catch(() => {});
  }, [supported]);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const call = (body) => fetch('/api/app-state?key=push-sub', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` }, body: JSON.stringify(body) }).then((r) => r.json());

  const turnOn = async () => {
    setMsg('');
    try {
      if (Notification.permission === 'denied') { setMsg('Notifications are blocked for the Hub. Turn them on in your phone/browser settings.'); return; }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { setMsg('You need to tap Allow.'); return; }
      const { publicKey } = await fetch('/api/app-state?key=push-key').then((r) => r.json());
      if (!publicKey) { setMsg('Push keys aren’t set up on the server yet.'); return; }
      const reg = await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
      const r = await call({ subscription: sub.toJSON(), test: true });
      if (r.error) throw new Error(r.error);
      setOn(true);
      setMsg(r.sent ? 'On ✅ A test notification is on its way.' : 'Saved, but the test didn’t send. Tell Claude.');
    } catch (e) { setMsg(e.message || 'Could not turn on notifications.'); }
  };

  if (!isOwner) return null;
  // Can't-miss prompt: Home Screen app, notifications not decided yet, not hidden for today.
  const hiddenToday = (() => { try { return localStorage.getItem('hub-push-later') === new Date().toDateString(); } catch { return false; } })();
  const showBar = supported && standalone && !on && typeof Notification !== 'undefined' && Notification.permission === 'default' && !hiddenToday && !open;
  return (
    <div className="relative" ref={ref}>
      {showBar && (
        <div className="fixed left-3 right-3 bottom-4 z-[60] rounded-2xl border border-border-subtle bg-card shadow-2xl p-3 flex items-center gap-3">
          <BellRing size={22} className="shrink-0 text-emerald-500" />
          <p className="flex-1 text-sm text-primary"><b>Turn on notifications</b><br /><span className="text-xs text-muted">Get a ping when a client opens their estimate or answers.</span></p>
          <button onClick={() => { setOpen(true); turnOn(); }} className="shrink-0 rounded-lg bg-brand px-3 py-2 text-sm font-bold text-on-brand cursor-pointer">Turn on</button>
          <button onClick={() => { try { localStorage.setItem('hub-push-later', new Date().toDateString()); } catch { /* storage blocked */ } setMsg(' '); }} className="shrink-0 text-xs text-muted cursor-pointer">Later</button>
        </div>
      )}
      <button onClick={() => { setOpen((o) => { if (o) markSeen(); return !o; }); }} title="Notifications" className="relative p-1.5 rounded-lg text-muted hover:bg-surface-alt hover:text-primary cursor-pointer">
        {on ? <BellRing size={16} className="text-emerald-500" /> : <Bell size={16} />}
        {unread > 0 && <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-red-500 text-[10px] font-bold leading-4 text-white text-center">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-2 w-[22rem] max-w-[calc(100vw-1.5rem)] rounded-xl border border-border-subtle bg-card shadow-xl p-3 z-50 text-sm">
          <div className="flex items-center justify-between"><p className="font-bold text-primary">Notifications</p>{unread > 0 && <button onClick={markSeen} className="text-[11px] text-muted hover:text-primary cursor-pointer">Mark all read</button>}</div>
          <div className={`mt-2 -mx-1 overflow-y-auto ${all ? 'max-h-[70vh]' : 'max-h-80'}`}>
            {!log.length && <p className="px-1 py-3 text-xs text-muted">Nothing yet. Every ping the Hub sends you shows up here.</p>}
            {(all ? log : log.slice(0, 25)).map((n, i) => (
              <button key={`${n.at}-${i}`} onClick={() => { setOpen(false); markSeen(); if (n.url) navigate(n.url); }}
                className={`w-full text-left rounded-lg px-2 py-1.5 hover:bg-surface-alt cursor-pointer flex gap-2 ${n.at > seen ? 'bg-sky-500/10' : ''}`}>
                {n.at > seen && <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-sky-500" />}
                <span className="min-w-0 flex-1"><span className="block text-[13px] font-semibold text-primary">{n.title}</span>{n.body && <span className="block text-xs text-secondary line-clamp-2">{n.body}</span>}</span>
                <span className="shrink-0 text-[10px] text-muted">{ago(n.at)}</span>
              </button>
            ))}
            {log.length > 25 && !all && <button onClick={() => setAll(true)} className="w-full py-1.5 text-xs font-semibold text-sky-500 cursor-pointer">Show all {log.length}</button>}
          </div>
          <p className="text-xs text-muted mt-2 pt-2 border-t border-border-subtle">Phone pings for this device:</p>
          {!supported || (isIOS && !standalone) ? (
            <p className="text-xs text-secondary mt-2">On iPhone: open the Hub from its Home Screen icon (Safari → Share → Add to Home Screen), then tap this bell again.</p>
          ) : (
            <button onClick={on ? () => call({ test: true }).then((r) => setMsg(r.sent ? 'Test sent ✅' : 'Test didn’t send.')) : turnOn} className="mt-2 w-full rounded-lg bg-brand px-3 py-2 text-sm font-bold text-on-brand cursor-pointer">
              {on ? 'Send a test' : 'Turn on for this device'}
            </button>
          )}
          {msg && <p className="text-xs text-secondary mt-2">{msg}</p>}
        </div>
      )}
    </div>
  );
}
