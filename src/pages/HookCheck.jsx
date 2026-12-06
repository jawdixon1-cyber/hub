import { useState } from 'react';
import { useAuth } from '../contexts/AuthContext';

// Hook check: drop a video ad before posting. We grab frames from the first 3 seconds in the browser
// (the video itself never uploads) and Claude grades the hook against what worked in Jude's ads.

const TIMES = [0, 0.5, 1, 1.5, 2, 3];
const COLOR = { 'post it': 'bg-green-500/15 text-green-600', 'fix first': 'bg-amber-500/15 text-amber-600', reshoot: 'bg-red-500/15 text-red-500' };

async function grabFrames(file) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
  await new Promise((ok, bad) => { v.onloadeddata = ok; v.onerror = () => bad(new Error("Couldn't read that video.")); });
  const d = v.duration || 0;
  const times = [...TIMES.filter((t) => t < d), ...(d > 6 ? [d * 0.5, d - 1] : [])];
  const c = document.createElement('canvas');
  const w = 480; c.width = w; c.height = Math.round((v.videoHeight / v.videoWidth) * w) || 854;
  const out = [];
  for (const t of times) {
    await new Promise((ok) => { v.onseeked = ok; v.currentTime = Math.max(0.05, t); });
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    out.push({ t, src: c.toDataURL('image/jpeg', 0.7) });
  }
  URL.revokeObjectURL(url);
  return out;
}

export default function HookCheck() {
  const { session } = useAuth();
  const [frames, setFrames] = useState([]);
  const [form, setForm] = useState({ said: '', onScreen: '', caption: '', offer: '' });
  const [busy, setBusy] = useState('');
  const [out, setOut] = useState(null);
  const [err, setErr] = useState('');

  const pick = async (file) => {
    if (!file) return;
    setErr(''); setOut(null); setBusy('Reading the video…');
    try { setFrames(await grabFrames(file)); } catch (e) { setErr(e.message); }
    setBusy('');
  };
  const check = async () => {
    setBusy('Grading the hook…'); setErr('');
    try {
      const r = await fetch('/api/quo?action=hookcheck', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` }, body: JSON.stringify({ frames, ...form }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
      setOut(d);
    } catch (e) { setErr(e.message); }
    setBusy('');
  };
  const field = (k, ph) => <input value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} placeholder={ph} className="w-full rounded-lg border border-border-default bg-transparent px-3 py-2 text-sm text-primary" />;

  return (
    <div className="p-4 space-y-4">
      <p className="text-lg font-bold text-primary">🎣 Hook check</p>
      <label onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); pick([...(e.dataTransfer.files || [])].find((f) => f.type.startsWith('video/'))); }}
        className={`block rounded-xl border-2 border-dashed border-border-default ${frames.length ? 'py-3 text-sm' : 'py-16 text-base'} text-center text-muted cursor-pointer hover:border-[#b4ff00]`}>
        {busy === 'Reading the video…' ? busy : frames.length ? '✓ Video loaded · drop another to replace' : '🎬 Drop the video ad here (or tap to pick)'}
        <input type="file" accept="video/*" className="hidden" onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />
      </label>
      {frames.length > 0 && (
        <>
          <div className="flex gap-2 overflow-x-auto">{frames.map((f) => <div key={f.t} className="shrink-0 text-center"><img src={f.src} alt="" className="h-36 rounded border border-border-default" /><p className="text-xs text-muted">{f.t.toFixed(1)}s</p></div>)}</div>
          {field('said', 'What you say in the first 3 seconds (if anything)')}
          {field('caption', 'Ad caption (optional)')}
          {field('offer', 'Offer (e.g. $150 off next 5 installs)')}
          <button type="button" onClick={check} disabled={!!busy} className="rounded-lg bg-[#b4ff00] px-4 py-2 font-bold text-black cursor-pointer disabled:opacity-40">{busy === 'Grading the hook…' ? busy : 'Grade the hook'}</button>
        </>
      )}
      {err && <p className="text-sm text-red-500">{err}</p>}
      {out && (
        <div className="rounded-xl border border-border-default p-4 space-y-3 text-sm">
          <div className="flex items-center gap-3"><span className="text-3xl font-bold text-primary">{out.score}/10</span><span className={`rounded-full px-3 py-1 font-bold ${COLOR[out.verdict] || ''}`}>{out.verdict}</span></div>
          <p className="text-secondary"><b>First second:</b> {out.firstSecond}</p>
          <div><p className="font-bold text-primary">What's wrong</p><ul className="list-disc pl-5 text-secondary">{out.problems.map((p) => <li key={p}>{p}</li>)}</ul></div>
          <div><p className="font-bold text-primary">Fix it</p><ul className="list-disc pl-5 text-secondary">{out.fixes.map((p) => <li key={p}>{p}</li>)}</ul></div>
          <div><p className="font-bold text-primary">Better hooks</p>{out.hooks.map((h) => <p key={h.onScreen} className="text-secondary">“<b>{h.onScreen}</b>” · {h.firstFrame}</p>)}</div>
        </div>
      )}
    </div>
  );
}
