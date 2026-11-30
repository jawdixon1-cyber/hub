import { useEffect, useRef, useState } from 'react';
import { Bell, BellRing } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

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
      <button onClick={() => setOpen((o) => !o)} title="Notifications" className="relative p-1.5 rounded-lg text-muted hover:bg-surface-alt hover:text-primary cursor-pointer">
        {on ? <BellRing size={16} className="text-emerald-500" /> : <Bell size={16} />}
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-2 w-72 rounded-xl border border-border-subtle bg-card shadow-xl p-3 z-50 text-sm">
          <p className="font-bold text-primary">Notifications</p>
          <p className="text-xs text-muted mt-1">Get a ping when a client opens their estimate or taps Yes / No.</p>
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
