import { useEffect, useRef, useState } from 'react';

// One photo of their house. Each add-on has a mockup made from that same photo ("layer") and a box
// (fractions of the photo). An add-on that's on fades its mockup in, inside its box, with soft edges.
// Hover = preview it + price tag. Tap = zoom into it with a spotlight, Add/Remove right there.
const GREEN = '#b4ff00';
const FEATHER = 'linear-gradient(to right, transparent, #000 10%, #000 90%, transparent), linear-gradient(to bottom, transparent, #000 10%, #000 90%, transparent)';
const money = (n) => `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;

export default function HouseShowcase({ base, items = [], on = {}, onToggle, editing = false, startFocus = '', dark = '', roofOn = true, sideToggles = false, roof = null, onRoof, tour = null }) {
  // Tour mode: one video flies around the house; each upsell is a stop time where it pauses.
  const tourOn = !!tour?.src;
  const vref = useRef(null);
  const stopOf = (id) => { const v = tour?.stops?.[id]; return v && typeof v === 'object' ? v : { t: Number(v) }; }; // { t, x?, y? }
  const [, setArrived] = useState(''); // which stop the video is paused on (shows the pin)
  // Tour mode starts at night; the Roofline switch is the light switch. On → lights fade on → roofline price. Off → night again.
  const [focus, setFocus] = useState(startFocus);
  const list = tourOn
    ? items.filter((x) => Number.isFinite(stopOf(x.id).t)).sort((a, b) => stopOf(a.id).t - stopOf(b.id).t)
    : items.filter((x) => x.layer && x.box && x.box.w > 0.01 && x.box.h > 0.01 && (editing || x.box.w * x.box.h <= 0.35));
  // Roofline: its own zoom spot (box = where the roofline lights are), price = the main quote.
  const roofItem = roof && !tourOn ? { id: '__roof', label: 'Roofline', sub: 'Your main lights', price: roof.price, box: { x: 0.05, y: 0.12, w: 0.9, h: 0.5 } } : null; // upper part of the photo = the roof
  const f = focus === '__roof' ? roofItem : list.find((x) => x.id === focus);
  const clip = !tourOn && f && f.id !== '__roof' ? f.clip : ''; // fly-in video (plays instead of the zoom)
  // Go thing → thing: roofline first, then each upsell.
  const stops = [...(roofItem ? [roofItem] : []), ...list];
  const at = f ? stops.findIndex((x) => x.id === f.id) : -1;
  // After the zoom lands, fade to the sharp close-up photo of that upsell (if it has one).
  const [closeFor, setCloseFor] = useState('');
  const close = !tourOn && f && f.id !== '__roof' && !clip ? f.photo : '';
  const closeOn = !!close && closeFor === focus;
  useEffect(() => { if (!close) return undefined; const t = setTimeout(() => setCloseFor(focus), 900); return () => clearTimeout(t); }, [focus, close]);
  const go = (d) => { const n = at + d; setFocus(n < 0 || n >= stops.length ? '' : stops[n].id); };
  // Zoom so the focused box fills ~70% of the frame (max 2.6×), centered.
  const s = f && !clip && !tourOn ? Math.min(2.6, Math.max(1.2, 0.7 / Math.max(f.box.w, f.box.h))) : 1;
  const cx = f ? f.box.x + f.box.w / 2 : 0.5; const cy = f ? f.box.y + f.box.h / 2 : 0.5;
  const tx = f ? Math.max(-(s - 1) / s / 2, Math.min((s - 1) / s / 2, 0.5 - cx)) * 100 : 0;
  const ty = f ? Math.max(-(s - 1) / s / 2, Math.min((s - 1) / s / 2, 0.5 - cy)) * 100 : 0;
  // Like the photocell: when the house scrolls into view, day fades to dusk and the lights come on by themselves.
  const boxRef = useRef(null);
  const [lit, setLit] = useState(false);
  useEffect(() => {
    if (!tourOn) return undefined;
    const t = setTimeout(() => setFocus(lit && stops.length ? stops[0].id : ''), lit ? 1600 : 0);
    return () => clearTimeout(t);
  }, [lit, tourOn]); // eslint-disable-line react-hooks/exhaustive-deps
  // Fly to the focused stop: play forward and pause there (going back = restart from the wide shot).
  useEffect(() => {
    const v = vref.current;
    if (!tourOn || !v) return undefined;
    if (!f || f.id === '__roof') { v.pause(); v.currentTime = 0; return undefined; }
    const t = stopOf(f.id).t || 0;
    if (v.currentTime > t + 0.05) v.currentTime = 0;
    let raf = 0;
    const tick = () => { if (v.currentTime >= t - 0.03 || v.ended) { v.pause(); setArrived(f.id); return; } raf = requestAnimationFrame(tick); };
    v.play().then(() => { raf = requestAnimationFrame(tick); }).catch(() => {});
    return () => cancelAnimationFrame(raf);
  }, [focus, tourOn]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!base && !tour?.poster) return null;
  return (
    <div className="space-y-3 select-none">
      <div className={tourOn ? 'flex flex-col md:flex-row items-center gap-5' : ''}>
      <div ref={boxRef} className="relative overflow-hidden rounded-3xl border border-white/10 bg-black w-full">
        <div className="relative transition-transform duration-700 ease-[cubic-bezier(.2,.8,.2,1)]" style={{ transform: `scale(${s}) translate(${tx}%, ${ty}%)` }}>
          <img src={(tourOn && tour.poster) || base} alt="Your house" className="block w-full" draggable={false} />
          {/* Roofline off: the same house at night with no lights fades over it */}
          {dark && <img src={dark} alt="" draggable={false} className="absolute inset-0 w-full h-full object-cover pointer-events-none transition-opacity duration-700" style={{ opacity: (tourOn ? lit : roofOn) ? 0 : 1 }} />}
          {!tourOn && list.map((x) => {
            const b = x.box; const lit = !!on[x.id]; const peek = focus === x.id;
            return (
              <div key={x.id} className="absolute overflow-hidden pointer-events-none transition-opacity duration-500"
                style={{ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%`, opacity: lit ? 1 : peek ? 0.9 : 0, WebkitMaskImage: FEATHER, maskImage: FEATHER, WebkitMaskComposite: 'source-in', maskComposite: 'intersect' }}>
                <img src={x.layer} alt="" draggable={false} className="absolute max-w-none"
                  style={{ width: `${100 / b.w}%`, height: `${100 / b.h}%`, left: `${(-b.x / b.w) * 100}%`, top: `${(-b.y / b.h) * 100}%` }} />
              </div>
            );
          })}
          {/* Spotlight: darken everything but the focused add-on */}
          {f && !tourOn && <div className="absolute pointer-events-none rounded-xl transition-all duration-700" style={{ left: `${f.box.x * 100}%`, top: `${f.box.y * 100}%`, width: `${f.box.w * 100}%`, height: `${f.box.h * 100}%`, boxShadow: '0 0 0 9999px rgba(0,0,0,.5)' }} />}
          {/* Hotspots */}
          {roofItem && (
            <button type="button" onClick={() => setFocus(focus === '__roof' ? '' : '__roof')}
              className="absolute rounded-xl cursor-pointer" aria-label="Roofline"
              style={{ left: `${roofItem.box.x * 100}%`, top: `${roofItem.box.y * 100}%`, width: `${roofItem.box.w * 100}%`, height: `${roofItem.box.h * 100}%` }}>
            </button>
          )}
          {!tourOn && list.map((x) => {
            const b = x.box; const lit = !!on[x.id]; const active = focus === x.id;
            return (
              <button key={x.id} type="button" onClick={() => setFocus(focus === x.id ? '' : x.id)}
                className="absolute rounded-xl cursor-pointer transition-all duration-300"
                style={{ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%`, outline: editing ? `2px ${lit ? 'solid' : 'dashed'} ${lit ? GREEN : 'rgba(255,255,255,.7)'}` : 'none' }}
                aria-label={x.label}>
                {(active || editing) && !f && (
                  <span className="absolute left-1/2 -translate-x-1/2 -top-2 -translate-y-full whitespace-nowrap rounded-full bg-black/80 backdrop-blur px-3 py-1 text-xs font-bold text-white">
                    {x.label}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {tourOn && <video ref={vref} src={tour.src} muted playsInline preload="auto" className="absolute inset-0 w-full h-full object-cover pointer-events-none transition-opacity duration-300" style={{ opacity: f && f.id !== '__roof' ? 1 : 0 }} />}
        {clip && <video key={clip} src={clip} autoPlay muted playsInline onClick={() => setFocus('')} className="absolute inset-0 w-full h-full object-cover cursor-zoom-out" />}
        {close && <img src={close} alt="" draggable={false} onClick={() => setFocus('')} className="absolute inset-0 w-full h-full object-cover cursor-zoom-out transition-opacity duration-700" style={{ opacity: closeOn ? 1 : 0, pointerEvents: closeOn ? 'auto' : 'none' }} />}
        {/* Zoomed-in card (tour mode uses the popup by the pin instead) */}
        {f && !tourOn && (
          <div className="absolute inset-x-3 bottom-3 sm:left-auto sm:right-4 sm:bottom-4 sm:w-80 rounded-2xl bg-black/80 backdrop-blur-md border border-white/15 p-4 flex items-center gap-3 animate-[fadeIn_.4s_ease]">
            <div className="flex-1 min-w-0">
              <p className="text-lg font-extrabold text-white leading-tight">{f.label}</p>
              {f.sub && <p className="text-xs text-white/60">{f.sub}</p>}
              <p className="text-base font-bold" style={{ color: GREEN }}>{f.id === '__roof' ? '' : '+'}{money(f.price)}</p>
            </div>
            {f.id === '__roof'
              ? <button type="button" onClick={() => onRoof?.()} className={`shrink-0 rounded-xl px-4 py-2.5 text-sm font-extrabold cursor-pointer ${roofOn ? 'bg-white/15 text-white/80' : 'text-black'}`} style={roofOn ? undefined : { background: GREEN }}>{roofOn ? 'Remove' : '+ Add'}</button>
              : <button type="button" onClick={() => onToggle?.(f.id)} className={`shrink-0 rounded-xl px-4 py-2.5 text-sm font-extrabold cursor-pointer ${on[f.id] ? 'bg-white/15 text-white/80' : 'text-black'}`} style={on[f.id] ? undefined : { background: GREEN }}>{on[f.id] ? 'Remove' : '+ Add'}</button>}
            {tourOn
              ? <button type="button" onClick={() => go(1)} className="shrink-0 rounded-xl px-3 py-2.5 text-sm font-extrabold text-white bg-white/15 cursor-pointer hover:bg-white/25">{stops[at + 1] ? `Next: ${stops[at + 1].label} ›` : 'Done ✓'}</button>
              : <button type="button" onClick={() => setFocus('')} className="shrink-0 rounded-full w-8 h-8 bg-white/10 text-white cursor-pointer" aria-label="Zoom out">✕</button>}
          </div>
        )}
        {f && (
          <>
            <button type="button" onClick={() => go(-1)} aria-label="Back" className="absolute left-3 top-1/2 -translate-y-1/2 w-12 h-12 rounded-full bg-black/60 backdrop-blur text-white text-3xl font-bold cursor-pointer hover:bg-black/80">‹</button>
            <button type="button" onClick={() => go(1)} aria-label="Next" className="absolute right-3 top-1/2 -translate-y-1/2 w-12 h-12 rounded-full bg-black/60 backdrop-blur text-white text-3xl font-bold cursor-pointer hover:bg-black/80">›</button>
            <p className="absolute top-3 left-1/2 -translate-x-1/2 rounded-full bg-black/60 backdrop-blur px-3 py-1 text-xs font-bold text-white/80">{at + 1} of {stops.length}</p>
          </>
        )}
        {!f && stops.length > 0 && !tourOn && (
          <button type="button" onClick={() => setFocus(stops[0].id)} className={`absolute rounded-full backdrop-blur font-bold cursor-pointer ${tourOn ? "inset-0 m-auto h-14 w-fit px-8 text-lg text-black animate-[fadeIn_.6s_ease]" : "left-3 bottom-3 bg-black/70 px-4 py-2 text-sm text-white hover:bg-black/90"}`} style={tourOn ? { background: GREEN } : undefined}>{tourOn ? '▶ Take the tour' : '▶ Take the tour · or tap a spot'}</button>
        )}
      </div>
      {/* Light switch: flip it → roofline on → Take the tour */}
      {tourOn && (
        <button type="button" onClick={() => setLit((v) => !v)} aria-label={lit ? 'Turn the lights off' : 'Turn the lights on'} className="shrink-0 flex flex-col items-center gap-2 cursor-pointer">
          <span className={`relative w-24 h-40 rounded-2xl bg-gradient-to-b from-[#f4f2ec] to-[#dcd8cf] shadow-[0_10px_30px_rgba(0,0,0,.6),inset_0_1px_0_#fff] grid place-items-center ${lit ? '' : 'ring-4 ring-[#b4ff00]/70 animate-pulse'}`}>
            <span className="absolute top-2.5 left-1/2 -translate-x-1/2 w-2.5 h-2.5 rounded-full bg-[#b9b4a8] shadow-inner" />
            <span className="absolute bottom-2.5 left-1/2 -translate-x-1/2 w-2.5 h-2.5 rounded-full bg-[#b9b4a8] shadow-inner" />
            <span className="relative w-10 h-24 rounded-lg bg-[#cfcac0] shadow-[inset_0_2px_6px_rgba(0,0,0,.35)] overflow-hidden">
              <span className="absolute left-0.5 right-0.5 h-[52%] rounded-md bg-gradient-to-b from-white to-[#e9e5dc] shadow-[0_3px_6px_rgba(0,0,0,.35)] transition-all duration-200 ease-out" style={{ top: lit ? '3%' : '45%' }} />
            </span>
          </span>
        </button>
      )}
      </div>
      {/* Quick toggles */}
      <div className={`flex flex-wrap gap-2 justify-center ${sideToggles ? 'md:hidden' : ''} ${tourOn ? 'hidden' : ''}`}>
        {list.map((x) => (
          <button key={x.id} type="button" onClick={() => onToggle?.(x.id)}
            className={`rounded-full px-4 py-2 text-sm font-bold cursor-pointer border transition-colors ${on[x.id] ? 'text-black border-transparent' : 'text-white border-white/20 bg-white/5 hover:bg-white/10'}`} style={on[x.id] ? { background: GREEN } : undefined}>
            {on[x.id] ? '✓ ' : '+ '}{x.label}
          </button>
        ))}
      </div>
    </div>
  );
}
