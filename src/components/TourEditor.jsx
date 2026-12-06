import { useRef, useState } from 'react';
import { supabase } from '../lib/supabase';

// One Higgsfield clip that flies around the whole house (start frame = everything-on photo, no end frame).
// Present plays it and pauses at each upsell's stop time.
export default function TourEditor({ quoteId, addons = [], startSrc = '', tour, onSave }) {
  const vid = useRef(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [pinFor, setPinFor] = useState(''); // waiting for a tap on the video to place this upsell's pin
  const T = (v) => (v && typeof v === 'object' ? v.t : v);
  const stops = tour?.stops || {};
  const prompt = `Smooth cinematic drone tour of this exact house at night, one continuous shot. The camera ${addons
    .map((x, i) => `${i === 0 ? 'slowly pushes in toward the' : 'then glides over to the'} lit ${String(x.label || 'upsell').toLowerCase()} and holds a moment`)
    .join(', ')}, then pulls back and rises to reveal the whole house. Everything stays exactly as in the photo: same night sky, same exposure and colors, same Christmas lights in the same places, all staying on and glowing warm white. Only the camera moves. No flicker, no new lights, no people, nothing changes.`;

  const dlStart = async () => {
    const b = await fetch(startSrc).then((r) => r.blob()); const u = URL.createObjectURL(b);
    const a = document.createElement('a'); a.href = u; a.download = 'tour-start.jpg'; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 2000);
  };
  const copy = async () => { await navigator.clipboard.writeText(prompt).catch(() => {}); setMsg('Prompt copied'); setTimeout(() => setMsg(''), 1500); };
  const upload = async (file) => {
    if (!file) return;
    setBusy(true); setMsg('');
    try {
      const path = `lights-clips/${quoteId}/tour-${Date.now()}.${(file.name.split('.').pop() || 'mp4').toLowerCase()}`;
      const { error } = await supabase.storage.from('quote-images').upload(path, file, { upsert: false, contentType: file.type || 'video/mp4' });
      if (error) throw error;
      onSave({ ...(tour || {}), src: supabase.storage.from('quote-images').getPublicUrl(path).data.publicUrl, stops });
    } catch (e) { setMsg(`Video didn't upload: ${e.message}`); }
    setBusy(false);
  };
  const setStop = (id) => { vid.current?.pause(); const t = Math.round((vid.current?.currentTime || 0) * 10) / 10; onSave({ ...tour, stops: { ...stops, [id]: { t } } }); setPinFor(id); };
  const placePin = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.round(((e.clientX - r.left) / r.width) * 1000) / 1000; const y = Math.round(((e.clientY - r.top) / r.height) * 1000) / 1000;
    onSave({ ...tour, stops: { ...stops, [pinFor]: { t: T(stops[pinFor]) || 0, x, y } } }); setPinFor('');
  };
  const seek = (t) => { if (vid.current) { vid.current.pause(); vid.current.currentTime = t; } };

  return (
    <div className="rounded-xl border border-border-default bg-surface-alt/30 p-3 space-y-3">
      <p className="text-sm font-bold text-primary">🎬 House tour</p>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-xs font-bold text-secondary">1.</span>
        {startSrc && <img src={startSrc} alt="" className="h-12 rounded border border-border-default" />}
        <button type="button" disabled={!startSrc} onClick={dlStart} className="rounded-lg border border-border-default px-3 py-1.5 text-xs font-bold text-secondary cursor-pointer disabled:opacity-40">⬇ Start photo</button>
        <button type="button" onClick={copy} className="rounded-lg border border-border-default px-3 py-1.5 text-xs font-bold text-secondary cursor-pointer">📋 Copy prompt</button>
        <span className="text-xs text-muted">→ Higgsfield, Start frame only, 10s</span>
        {msg && <span className="text-xs font-bold text-primary">{msg}</span>}
      </div>
      <div className="flex items-center gap-2">
        <span className="text-xs font-bold text-secondary">2.</span>
        <label onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); upload([...(e.dataTransfer.files || [])].find((y) => y.type.startsWith('video/'))); }}
          className="rounded-lg border border-dashed border-border-default px-3 py-1.5 text-xs text-muted cursor-pointer">
          {busy ? 'Uploading…' : tour?.src ? '🎬 Tour ✓ · replace' : '🎬 Drop the tour video'}
          <input type="file" accept="video/*" className="hidden" onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
      </div>
      {tour?.src && (
        <div className="space-y-2">
          <p className="text-xs text-muted"><b className="text-secondary">3.</b> Drag the video to right before it turns away from each upsell → 📍 Stop here → tap the upsell on the video.</p>
          <div className="relative w-full max-w-xl">
            <video ref={vid} src={tour.src} controls={!pinFor} muted playsInline className="w-full rounded-lg border border-border-default" />
            {pinFor && <button type="button" onClick={placePin} className="absolute inset-0 rounded-lg bg-black/30 cursor-crosshair text-white font-bold text-sm">👆 Tap the {(addons.find((y) => y.id === pinFor) || {}).label || 'upsell'}</button>}
            {!pinFor && addons.map((x) => { const p = stops[x.id]; return p && typeof p === 'object' && Number.isFinite(p.x) && Math.abs((vid.current?.currentTime ?? -9) - p.t) < 0.15
              ? <span key={x.id} className="absolute w-4 h-4 -ml-2 -mt-2 rounded-full bg-[#b4ff00] border-2 border-black pointer-events-none" style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }} /> : null; })}
          </div>
          {addons.map((x) => (
            <div key={x.id} className="flex items-center gap-2">
              <span className="w-32 text-sm font-semibold text-primary truncate">{x.label || 'Upsell'}</span>
              <button type="button" onClick={() => setStop(x.id)} className="rounded-lg bg-[#b4ff00] px-3 py-1.5 text-xs font-bold text-black cursor-pointer">📍 Stop here</button>
              {Number.isFinite(T(stops[x.id]))
                ? <button type="button" onClick={() => seek(T(stops[x.id]))} className="text-xs font-bold text-secondary underline cursor-pointer">{T(stops[x.id]).toFixed(1)}s{Number.isFinite(stops[x.id]?.x) ? ' · 📍 pinned' : ' · no pin'}</button>
                : <span className="text-xs text-muted">no stop (skipped)</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
