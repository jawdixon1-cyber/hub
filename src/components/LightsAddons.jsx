import { useEffect, useRef, useState } from 'react';
import { supabase } from '../lib/supabase';
import { getExtrasMeta, getImages, getQuote, saveExtrasMeta, saveImage } from '../lib/lightsStore';
import { useAppStore } from '../store/AppStoreContext';
import { addonTotals, addonPrice, pricedAddons, PER_STRAND } from '../lib/lightsAddonMath';
import { unHeic } from '../lib/heic';
import { findLitBox } from '../lib/lightsDiff';
import { useAuth } from '../contexts/AuthContext';
import HouseShowcase from './HouseShowcase';
import { SimpleTrace } from './SimpleTrace';
import { tracePhoto } from '../lib/tracePhoto';
import TourEditor from './TourEditor';

// Quoter → "Add-ons for the client": optional extras (trees, doors, garages…) shown on the Present page
// as cards they can take out to lower the price, plus free perks (e.g. gutter cleaning) in the Hey Jude's box.
// When they say yes, the add-ons they kept go on the Jobber quote. Saved to lq-ba:<id> (not the quote
// rows, so the Quoter's autosave can't overwrite them); photos are separate lq-img rows.

// One-tap add-ons. `items` = what it uses from Material ("strands" = follows the Strands box).
const QUICK = [
  { icon: '🎄', label: 'Wreath', sub: '24" lit wreath with a red bow', price: 250, strands: 0, items: [{ id: 'wreath-24', qty: 1 }, { id: 'item-1794520055870', qty: 1 }] },
  { icon: '🌳', label: 'Tree wrap', sub: 'Spiral-wrapped trunk', strands: '', items: [{ id: 'mini-warm', qty: 'strands' }] },
  { icon: '🌿', label: 'Bushes', sub: 'Net-style wrap for full coverage', strands: '', items: [{ id: 'mini-warm', qty: 'strands' }] },
  { icon: '🪟', label: 'Around the windows', sub: 'Outlined in lights', strands: '', items: [{ id: 'mini-warm-white', qty: 'strands' }] },
  { icon: '🚪', label: 'Around the doors', sub: 'Outlined in lights', strands: '', items: [{ id: 'mini-warm-white', qty: 'strands' }] },
  { icon: '🏠', label: 'Around the garage', sub: 'Outlined in lights', strands: '', items: [{ id: 'mini-warm-white', qty: 'strands' }] },
  { icon: '🧊', label: 'Icicles', sub: 'Icicle lights hanging along the gutter', price: '', strands: '', items: [] }, // price it like C9: feet × your C9 $/ft
  { icon: '🕯️', label: 'Walkway lights', sub: 'Lit stakes lining your walkway', price: '', strands: 0, perFt: 7, items: [] }, // priced by the foot
  { icon: '🌲', label: 'Garland', sub: 'Lit garland on the railing or doorway', price: '', strands: 0, items: [{ id: 'garland-9', qty: 1 }] },
];
// Measurements → strands. Bushes: front face height × width, 1 strand (100 minis) per ~8 sq ft
// (2×2 → 1, 4×4 → 2, 6×5 → 4, same as the old small/medium/large rule). Outlines/railings: feet ÷ 24 (one 24 ft strand).
// Trunks: 1 strand per 4 ft of trunk. Garland: 9 ft pieces.
const SQFT_PER_STRAND = 8;
const FT_PER_STRAND = 24; // one mini strand covers 24 ft
const MODES = {
  bushes: { label: 'Bushes (H × W)', hint: 'Height × width of each bush, in feet' },
  feet: { label: 'Outline / railing (ft)', hint: 'Total feet to outline' },
  trunk: { label: 'Tree trunks (ft)', hint: 'Feet of trunk to wrap, all trees added up' },
  garland: { label: 'Garland (ft)', hint: 'Feet of railing or doorway' },
};
const guessMode = (label = '') => (/garland/i.test(label) ? 'garland' : /tree|trunk/i.test(label) ? 'trunk' : /bush|shrub|holly|hedge/i.test(label) ? 'bushes' : 'feet');
function measureResult(m) {
  if (!m) return null;
  const n = (v) => Math.max(0, Number(v) || 0);
  if (m.mode === 'bushes') {
    const rows = (m.rows || []).filter((r) => n(r.h) && n(r.w));
    const per = rows.map((r) => Math.max(1, Math.ceil((n(r.h) * n(r.w)) / SQFT_PER_STRAND)));
    return { strands: per.reduce((t, x) => t + x, 0), per, text: `${rows.length} bush${rows.length === 1 ? '' : 'es'}` };
  }
  if (m.mode === 'garland') { const pieces = Math.ceil(n(m.ft) / 9); return { pieces, strands: 0, text: `${n(m.ft)} ft = ${pieces} × 9 ft garland` }; }
  if (m.mode === 'trunk') { const st = Math.ceil(n(m.ft) / 4); return { strands: st, text: `${n(m.ft)} ft of trunk` }; }
  const st = Math.ceil(n(m.ft) / FT_PER_STRAND); return { strands: st, text: `${n(m.ft)} ft` };
}

function MeasureBox({ x, perStrand, box, onChange }) {
  const m = x.measure || { mode: guessMode(x.label), rows: [{ h: '', w: '' }], ft: '', perPiece: 180 };
  const set = (patch) => {
    const next = { ...m, ...patch };
    const r = measureResult(next);
    if (next.mode === 'garland') {
      const price = r.pieces * (Number(next.perPiece) || 0);
      onChange({ measure: next, strands: 0, price, items: [{ id: 'garland-9', qty: r.pieces }] });
    } else onChange({ measure: next, strands: r.strands || '', ...(r.strands && Number(perStrand) > 0 ? { price: r.strands * Number(perStrand) } : {}) });
  };
  const r = measureResult(m);
  const small = `${box} w-16 px-2 py-1`;
  return (
    <div className="rounded-lg border border-dashed border-border-default p-2 space-y-2">
      <div className="flex items-center gap-2 flex-wrap text-sm">
        <span className="font-semibold text-secondary">📏 Measure</span>
        <select value={m.mode} onChange={(e) => set({ mode: e.target.value })} className={`${box} py-1`}>
          {Object.entries(MODES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
        <span className="text-xs text-muted">{MODES[m.mode].hint}</span>
      </div>
      {m.mode === 'bushes' ? (
        <div className="space-y-1.5">
          {(m.rows || []).map((row, i) => (
            <div key={i} className="flex items-center gap-2 text-sm text-secondary">
              <span className="w-14 text-xs text-muted">Bush {i + 1}</span>
              <input type="number" min="0" inputMode="decimal" placeholder="H ft" value={row.h} onChange={(e) => set({ rows: m.rows.map((y, j) => (j === i ? { ...y, h: e.target.value } : y)) })} className={small} />
              ×
              <input type="number" min="0" inputMode="decimal" placeholder="W ft" value={row.w} onChange={(e) => set({ rows: m.rows.map((y, j) => (j === i ? { ...y, w: e.target.value } : y)) })} className={small} />
              {r.per && Number(row.h) > 0 && Number(row.w) > 0 && <span className="text-xs text-muted">= {Math.max(1, Math.ceil((row.h * row.w) / SQFT_PER_STRAND))} strand{Math.ceil((row.h * row.w) / SQFT_PER_STRAND) > 1 ? 's' : ''}</span>}
              {m.rows.length > 1 && <button onClick={() => set({ rows: m.rows.filter((_, j) => j !== i) })} className="text-xs text-red-400 cursor-pointer">✕</button>}
            </div>
          ))}
          <div className="flex gap-2">
            <button onClick={() => set({ rows: [...(m.rows || []), { h: '', w: '' }] })} className="rounded-lg border border-dashed border-border-default px-2 py-1 text-xs text-secondary hover:text-primary cursor-pointer">+ bush</button>
            {(m.rows || []).length > 0 && <button onClick={() => { const last = m.rows[m.rows.length - 1]; set({ rows: [...m.rows, { ...last }] }); }} className="rounded-lg border border-dashed border-border-default px-2 py-1 text-xs text-secondary hover:text-primary cursor-pointer">+ same size again</button>}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2 text-sm text-secondary flex-wrap">
          <input type="number" min="0" inputMode="decimal" placeholder="feet" value={m.ft} onChange={(e) => set({ ft: e.target.value })} className={`${box} w-24 py-1`} /> ft
          {m.mode === 'garland' && (
            <label className="flex items-center gap-1.5">· $ per 9 ft piece
              <input type="number" min="0" inputMode="decimal" value={m.perPiece} onChange={(e) => set({ perPiece: e.target.value })} className={small} />
            </label>
          )}
        </div>
      )}
      <p className="text-xs text-primary">
        {r.text}{m.mode === 'garland'
          ? <> → <b>{money(r.pieces * (Number(m.perPiece) || 0))}</b></>
          : <> → <b>{r.strands || 0} strand{r.strands === 1 ? '' : 's'}</b> × ${Number(perStrand) || 0} = <b>{money((r.strands || 0) * (Number(perStrand) || 0))}</b></>}
      </p>
    </div>
  );
}

const money = (n) => `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
const newId = () => `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

async function toJpeg(f, max = 1300, q = 0.72) {
  const file = await unHeic(f);
  const src = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(file); });
  const img = await new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = src; });
  const k = Math.min(1, max / Math.max(img.width, img.height));
  const cv = document.createElement('canvas');
  cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
  cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
  return cv.toDataURL('image/jpeg', q);
}

// ChatGPT prompt to turn their photo into a mockup of this one add-on.
// Main photo panel: drop the main photo, pick an add-on, drag a box around where it goes. Preview = what clients see.
function ShowcaseEditor({ made = [], onPick, canMake, onMake, onMakeAll, busyAny, base, hasBase, busy, addons, boxFor, setBoxFor, onBase, onBox, preview, setPreview, allOnSrc = '', onAllOn, allOnBusy = false, onBig, onDraw, note = '' }) {
  const [drag, setDrag] = useState(null); // { x0, y0, x, y } fractions while drawing
  const pt = (e) => { const r = e.currentTarget.getBoundingClientRect(); return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }; };
  const drop = (e) => { e.preventDefault(); const f = [...(e.dataTransfer.files || [])].find((y) => y.type.startsWith('image/') || /\.hei[cf]$/i.test(y.name)); if (f) onBase(f); };
  const cur = drag && { x: Math.min(drag.x0, drag.x), y: Math.min(drag.y0, drag.y), w: Math.abs(drag.x - drag.x0), h: Math.abs(drag.y - drag.y0) };
  return (
    <div className="rounded-xl border border-border-default bg-surface-alt/30 p-3 space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <p className="text-sm font-bold text-primary">🏠 Their house, lit up</p>
      </div>
      {made.length > 1 && (
        <div className="space-y-1">
          <p className="text-xs font-semibold text-secondary">Which lit-up photo?</p>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {made.map((m, i) => (
              <button key={i} type="button" onClick={() => onPick(m)} className={`shrink-0 w-28 rounded-lg overflow-hidden border-2 cursor-pointer text-left ${base && m.src === base ? 'border-brand' : 'border-border-default hover:border-brand'}`}>
                <img src={m.src} alt="" className="w-full aspect-[4/3] object-cover" />
                <span className="block px-1.5 py-0.5 text-[10px] text-muted truncate">{m.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {!preview && !hasBase && canMake && (
        <button type="button" disabled={busy} onClick={onMake} className="w-full rounded-lg bg-brand text-on-brand px-3 py-2.5 text-sm font-bold cursor-pointer disabled:opacity-50">{busy ? '✨ Making… (~1 min)' : '✨ Make their lit-up photo'}</button>
      )}
      {((hasBase && base) || made.length === 1) && addons.some((x) => !x.layer) && (
        <button type="button" disabled={busyAny} onClick={onMakeAll} className="w-full rounded-lg bg-brand text-on-brand px-3 py-2.5 text-sm font-bold cursor-pointer disabled:opacity-50">{busyAny ? '✨ Making… (about 1 min each)' : '✨ Make every upsell on their house'}</button>
      )}
      {!hasBase || !base ? (
        <label onDragOver={(e) => e.preventDefault()} onDrop={drop} className="flex items-center justify-center h-40 rounded-lg border-2 border-dashed border-border-default text-sm text-muted text-center px-4 cursor-pointer">
          {busy ? '✨ Making their photo… (~1 min)' : hasBase ? 'Loading…' : made.length ? 'Tap your lit-up photo above' : 'Make the mockup first (Roofline → Mockup)'}
          <input type="file" accept="image/*" className="hidden" onChange={(e) => { onBase(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
      ) : preview ? (
        <><div className="space-y-2">
          {allOnSrc
            ? <img src={allOnSrc} alt="Everything on" onClick={() => onBig?.(allOnSrc)} className="block w-full rounded-lg border border-border-default cursor-zoom-in" />
            : <img src={base} alt="Roofline only" className="block w-full rounded-lg border border-border-default opacity-80" />}
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-semibold text-secondary">1. Draw each on the house:</span>
            {addons.map((x) => (
              <button key={x.id} type="button" disabled={busyAny} onClick={() => onDraw?.(x.id)} className={`rounded-full px-3 py-1 text-xs font-bold border cursor-pointer disabled:opacity-50 ${(x.trace || []).length ? 'border-transparent bg-[#b4ff00] text-black' : 'border-border-default text-secondary'}`}>
                {(x.trace || []).length ? '✓ ' : '✏️ '}{x.label || 'Upsell'}
              </button>
            ))}
          </div>
          <button type="button" disabled={busyAny || !addons.some((x) => (x.trace || []).length)} onClick={onAllOn} className={`w-full rounded-lg px-3 py-2.5 text-sm font-bold cursor-pointer disabled:opacity-50 ${allOnSrc ? 'border border-border-default text-secondary' : 'bg-brand text-on-brand'}`}>
            {allOnBusy ? (note || '✨ Making… (~1 min per upsell)') : allOnSrc ? '✨ Remake everything-on house' : '✨ Make everything-on house (roofline + every upsell)'}
          </button>
        </div>
        {addons.some((x) => x.layer) && <button type="button" onClick={() => setPreview(false)} className="text-xs text-muted hover:text-primary cursor-pointer">Spot in the wrong place? Fix it</button>}</>
      ) : (
        <>
          <button type="button" onClick={() => { setPreview(true); setBoxFor(''); }} className="rounded-lg bg-brand text-on-brand px-3 py-1.5 text-xs font-bold cursor-pointer">✓ Done fixing</button>
          <details className="text-xs" open><summary className="cursor-pointer text-muted">Fix a spot by hand</summary>
          <div className="flex items-center gap-2 flex-wrap text-xs mt-2">
            <span className="font-semibold text-secondary">Draw box for:</span>
            {addons.map((x) => (
              <button key={x.id} type="button" onClick={() => setBoxFor(boxFor === x.id ? '' : x.id)}
                className={`rounded-full px-3 py-1 font-semibold border cursor-pointer ${boxFor === x.id ? 'bg-brand text-on-brand border-transparent' : 'border-border-default text-secondary'}`}>
                {x.box ? '✓ ' : ''}{x.label || 'Add-on'}{x.layer ? '' : ' (no mockup yet)'}
              </button>
            ))}
            <label className="ml-auto cursor-pointer text-muted hover:text-primary">Change photo<input type="file" accept="image/*" className="hidden" onChange={(e) => { onBase(e.target.files?.[0]); e.target.value = ''; }} /></label>
          </div>
          </details>
          <div className={`relative rounded-lg overflow-hidden select-none ${boxFor ? 'cursor-crosshair' : ''}`} onDragOver={(e) => e.preventDefault()} onDrop={drop}
            onPointerDown={(e) => { if (!boxFor) return; e.currentTarget.setPointerCapture(e.pointerId); const p = pt(e); setDrag({ x0: p.x, y0: p.y, x: p.x, y: p.y }); }}
            onPointerMove={(e) => { if (drag) { const p = pt(e); setDrag((d) => ({ ...d, ...p })); } }}
            onPointerUp={() => { if (drag && cur.w > 0.02 && cur.h > 0.02) onBox(boxFor, cur); setDrag(null); }}>
            <img src={base} alt="" className="block w-full" draggable={false} />
            {addons.filter((x) => x.box).map((x) => (
              <div key={x.id} className="absolute pointer-events-none rounded" style={{ left: `${x.box.x * 100}%`, top: `${x.box.y * 100}%`, width: `${x.box.w * 100}%`, height: `${x.box.h * 100}%`, border: `2px ${boxFor === x.id ? 'solid' : 'dashed'} ${boxFor === x.id ? '#b4ff00' : 'rgba(255,255,255,.8)'}` }}>
                <span className="absolute -top-5 left-0 whitespace-nowrap rounded bg-black/70 px-1.5 text-[10px] font-semibold text-white">{x.label}</span>
              </div>
            ))}
            {cur && <div className="absolute pointer-events-none rounded border-2 border-[#b4ff00] bg-[#b4ff00]/10" style={{ left: `${cur.x * 100}%`, top: `${cur.y * 100}%`, width: `${cur.w * 100}%`, height: `${cur.h * 100}%` }} />}
            {!boxFor && <span className="absolute bottom-2 left-2 rounded bg-black/70 px-2 py-1 text-[11px] text-white">Pick an add-on above, then drag a box around it</span>}
          </div>
        </>
      )}
    </div>
  );
}

export default function LightsAddons({ quoteId, onMaterials = null }) {
  const supplies = useAppStore((st) => st.lightsSupplies) || [];
  const [addons, setAddons] = useState(null); // null = loading
  const [perStrand, setPerStrandState] = useState(PER_STRAND);
  const [imgs, setImgs] = useState({}); // lq-img key → data URL (for thumbnails)
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState('');
  const [bad, setBad] = useState(''); // add-on whose photo failed
  const [showcase, setShowcaseState] = useState(''); // lq-img key: main photo all add-on layers are made from
  const scRef = useRef('');
  const [allOn, setAllOnState] = useState(''); // lq-img key: their house with roofline + every upsell lit (animation middle frame)
  const allRef = useRef('');
  const [tour, setTour] = useState(null); // { src, stops: { [addonId]: seconds } }
  const [boxFor, setBoxFor] = useState(''); // add-on whose box is being drawn
  const [preview, setPreview] = useState(true); // show the client view by default
  const { session } = useAuth();
  const [nightSrc, setNightSrc] = useState(''); // their house at night (no lights)
  const [showPlain, setShowPlain] = useState(''); // their plain Show photo (to light up if there's no roofline mockup)
  const [spend, setSpend] = useState(null); // 💸 { q: $ this quote, n, today, month }
  useEffect(() => {
    if (busy) return;
    supabase.from('app_state').select('value').eq('key', 'ai-image-log').maybeSingle().then(({ data }) => {
      const l = Array.isArray(data?.value) ? data.value : [];
      const d0 = new Date(); d0.setHours(0, 0, 0, 0); const m0 = new Date(d0.getFullYear(), d0.getMonth(), 1).getTime();
      const sum = (f) => l.filter(f).reduce((t, x) => t + (Number(x.cost) || 0), 0);
      setSpend({ q: sum((x) => x.q === quoteId), n: l.filter((x) => x.q === quoteId).length, today: sum((x) => x.t >= d0.getTime()), month: sum((x) => x.t >= m0) });
    });
  }, [busy, quoteId]);
  const [adding, setAdding] = useState(false); // + Add upsell → pick what
  const [big, setBig] = useState(null); // full-screen viewer: { list: [{src,label}], i }
  const [drawClose, setDrawClose] = useState(''); // upsell id: drawing on its night close-up
  const [drawFor, setDrawFor] = useState(''); // upsell id being drawn on the main photo
  const [made, setMade] = useState([]); // this quote's roofline mockups (C9 after photos) to use as the main photo
  const loadedFor = useRef('');
  const timer = useRef(null);

  // Loads once per quote (the parent remounts this with key={quoteId}).
  const aRef = useRef([]); const sRef = useRef(PER_STRAND);
  useEffect(() => {
    if (!quoteId) return undefined;
    let off = false;
    getExtrasMeta(quoteId).then(async (v) => {
      if (off) return;
      sRef.current = Number(v.perStrand) > 0 ? Number(v.perStrand) : PER_STRAND;
      const a = pricedAddons(Array.isArray(v.addons) ? v.addons : [], sRef.current);
      aRef.current = a;
      setAddons(a); setPerStrandState(sRef.current);
      scRef.current = v.showcase || ''; setShowcaseState(scRef.current);
      allRef.current = v.allOn || ''; setAllOnState(allRef.current); setTour(v.tour || null);
      loadedFor.current = quoteId;
      getQuote(quoteId).then(async (q) => {
        const pairKeys = (v.pairs || []).map((x) => x.after).filter((k) => typeof k === 'string' && k.startsWith('lq-img:'));
        const pi = pairKeys.length ? await getImages(pairKeys).catch(() => ({})) : {};
        const list = [
          ...(q?.previews || []).map((p, i) => ({ src: p.image, label: `Mockup ${i + 1}` })),
          ...(q?.angles || []).map((a, i) => ({ src: a.ai?.image, label: `Side ${i + 1} mockup` })),
          ...pairKeys.map((k, i) => ({ src: pi[k], key: k, label: `After ${i + 1}` })),
        ].filter((x) => x.src);
        if (!off) { setMade(list); const sh = (q?.angles || []).find((a) => a.show && a.plain) || (q?.angles || []).find((a) => a.plain); setShowPlain(sh?.plain || ''); setNightSrc(q?.nightPhoto || ''); }
      }).catch(() => {});
      const m = await getImages([v.showcase, v.allOn, ...a.flatMap((x) => [x.photo, x.orig, x.layer, x.night, x.example, x.zoomImg])].filter(Boolean)).catch(() => ({}));
      if (!off) setImgs(m);
    }).catch(() => { if (!off) { setAddons([]); setStatus('Could not load add-ons'); } });
    return () => { off = true; };
  }, [quoteId]);

  // Every edit saves (debounced) — never on the initial load.
  const queueSave = () => {
    if (loadedFor.current !== quoteId) return;
    setStatus('Saving…');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      saveExtrasMeta(quoteId, { addons: aRef.current, perStrand: sRef.current, showcase: scRef.current, allOn: allRef.current })
        .then(() => setStatus('Saved'))
        .catch(() => setStatus('Not saved — check connection'));
    }, 700);
  };
  const setA = (fn) => { aRef.current = fn(aRef.current); setAddons(aRef.current); queueSave(); onMaterials?.(addonTotals(aRef.current)); };
  // Changing $/strand re-prices every add-on that has strands (price = strands × $/strand).
  const setPerStrand = (n) => {
    sRef.current = Number(n) || 0; setPerStrandState(n);
    if (sRef.current > 0) setA((list) => list.map((x) => (Number(x.strands) > 0 ? { ...x, price: Number(x.strands) * sRef.current } : x)));
    else queueSave();
  };
  const saveTour = (t) => { setTour(t); saveExtrasMeta(quoteId, { tour: t }).then(() => setStatus('Saved')).catch(() => setStatus('Not saved — check connection')); };
  const edit = (id, patch) => setA((list) => list.map((x) => (x.id === id ? { ...x, ...patch } : x)));

  // x.photo = what the client sees. With a mockup: x.photo = mockup, x.orig = their real photo.
  const upload = async (id, file, slot = 'photo') => {
    if (!file) return;
    const tag = `${id}:${slot}`;
    setBusy(tag); setBad('');
    try {
      const src = await toJpeg(file);
      const key = await saveImage(quoteId, `addon-${id}-${newId()}`, src);
      setImgs((m) => ({ ...m, [key]: src }));
      const x = aRef.current.find((y) => y.id === id) || {};
      if (slot === 'base') { scRef.current = key; setShowcaseState(key); setA((list) => list.map((y) => ({ ...y, layer: undefined, box: undefined }))); }
      else if (slot === 'layer') edit(id, { layer: key });
      else if (slot === 'example') edit(id, { example: key });
      else if (slot === 'mock') edit(id, x.orig ? { photo: key } : { orig: x.photo || '', photo: key });
      else edit(id, x.orig ? { orig: key } : { photo: key });
    } catch { setStatus('Photo did not upload — try again'); setBad(tag); }
    setBusy('');
  };
  // Close-up at night: their day photo → night (no lights). Then drawn lines → night with the upsell lit.
  const makeNight = async (x) => {
    const day = imgs[x.orig || x.photo]; if (!day) return;
    setBusy(`${x.id}:night`); setBad('');
    try {
      const src = await aiMake({ mode: 'nightshow' }, day);
      const key = await saveImage(quoteId, `addon-${x.id}-night-${newId()}`, src);
      setImgs((m) => ({ ...m, [key]: src }));
      edit(x.id, { night: key });
    } catch (e) { setBad(`${x.id}:night`); setStatus(`Didn't work: ${e.message}`); }
    setBusy('');
  };
  const lightClose = async (x, lines) => {
    const night = imgs[x.night]; if (!night || !lines.length) return;
    setBusy(`${x.id}:lit`); setBad('');
    try {
      const example = x.example && imgs[x.example] ? await toJpeg(await fetch(imgs[x.example]).then((r) => r.blob()), 1200) : undefined;
      const ft = Number(x.measure?.ft || x.ft) || 0;
      const own = lines.filter((l) => l.kind !== 'roof');
      const len = own.map((l) => Math.hypot(l.x2 - l.x1, l.y2 - l.y1)); const tot = len.reduce((a, b) => a + b, 0) || 1;
      const counts = ft > 0 ? len.map((v) => Math.max(1, Math.round((ft * v) / tot))) : [];
      const src = await aiMake({ mode: 'addonlines', label: x.label, lines: await tracePhoto(night, lines), example, ft, counts, roof: lines.some((l) => l.kind === 'roof') }, night); // only this upsell's lines (no master house: it copied the roofline in)
      const key = await saveImage(quoteId, `addon-${x.id}-lit-${newId()}`, src);
      setImgs((m) => ({ ...m, [key]: src }));
      edit(x.id, { orig: x.orig || x.photo, photo: key, closeTrace: lines }); // photo = what the client sees
    } catch (e) { setBad(`${x.id}:lit`); setStatus(`Didn't work: ${e.message}`); }
    setBusy('');
  };
  // Fly-in video (e.g. from Higgsfield): stored as a public file, plays when the client zooms to this upsell.
  // ✨ Everything on: ONE high-quality AI pass on their lit house. Each upsell's lines get their own color,
  // and the prompt says which color is which (and how many bulbs), so nothing gets re-compressed or drifts.
  const RUN = [['#FF2020', 'RED'], ['#1E6BFF', 'BLUE'], ['#FFE600', 'YELLOW'], ['#FF00FF', 'MAGENTA'], ['#00E5FF', 'CYAN'], ['#FF8C00', 'ORANGE']];
  const makeAllOn = async () => {
    const base = imgs[scRef.current]; if (!base) return;
    const todo = aRef.current.filter((x) => (x.trace || []).length).slice(0, RUN.length);
    if (!todo.length) { setStatus('Draw each upsell on the house first.'); return; }
    setBusy('allon'); setStatus('✨ Lighting every upsell on the house… (~1–2 min)');
    try {
      const load = (src) => new Promise((res, rej) => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = rej; i.src = src; });
      const img = await load(base);
      const cv = document.createElement('canvas'); cv.width = img.naturalWidth; cv.height = img.naturalHeight;
      const ctx = cv.getContext('2d'); ctx.drawImage(img, 0, 0); ctx.lineCap = 'round';
      const sw = Math.max(4, Math.round(cv.width / 200));
      const runs = todo.map((x, k) => {
        const [col, name] = RUN[k];
        x.trace.forEach((l) => {
          const go = () => { ctx.beginPath(); ctx.moveTo(l.x1 * cv.width, l.y1 * cv.height); ctx.lineTo(l.x2 * cv.width, l.y2 * cv.height); };
          go(); ctx.strokeStyle = '#000'; ctx.lineWidth = sw * 2; ctx.stroke();
          go(); ctx.strokeStyle = col; ctx.lineWidth = sw; ctx.stroke();
        });
        return { color: name, label: x.label || 'Upsell', ft: Number(x.measure?.ft || x.ft) || 0 };
      });
      const lines = cv.toDataURL('image/jpeg', 0.92);
      const baseHi = await toJpeg(await fetch(base).then((r) => r.blob()), 2048, 0.95);
      const src = await aiMake({ mode: 'allon', runs, lines, quality: 'high' }, baseHi);
      const key = await saveImage(quoteId, `allon-${newId()}`, src);
      setImgs((m) => ({ ...m, [key]: src }));
      allRef.current = key; setAllOnState(key); queueSave(); setStatus('');
    } catch (e) { setStatus(`Didn't work: ${e.message}`); }
    setBusy('');
  };
  // 🔍 Zoom end: when an upsell's photo IS the house photo, its end frame = a close crop of the
  // everything-on house around its drawn lines (same shape as the photo, so Higgsfield can push in).
  // Use one of this quote's roofline mockups as the main photo (copied to its own picture row).
  const pickBase = async (m) => {
    setBusy('base:base');
    try {
      let key = m.key;
      if (!key) { const src = /^data:/.test(m.src) ? m.src : await toJpeg(await fetch(m.src).then((r) => r.blob()), 1600); key = await saveImage(quoteId, `showcase-${newId()}`, src); setImgs((x) => ({ ...x, [key]: src })); }
      else setImgs((x) => ({ ...x, [key]: m.src }));
      if (key !== scRef.current) { scRef.current = key; setShowcaseState(key); setA((list) => list.map((y) => ({ ...y, layer: undefined, box: undefined }))); } // new base: old pictures don't line up
    } catch { setStatus('Could not use that photo'); }
    setBusy('');
  };
  // ✨ One tap: the Hub's image tool makes the picture, then we save it (and for add-ons, find where the lights went).
  const aiMake = async (body, src) => {
    const r = await fetch('/api/lights-mockup', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` }, body: JSON.stringify({ ...body, quoteId, image: /^data:image\/(png|jpeg|webp)/.test(src) ? src : await toJpeg(await fetch(src).then((x) => x.blob()), 1600) }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.image) throw new Error(d.error || `Error ${r.status}`);
    return body.quality === 'high' ? toJpeg(await fetch(d.image).then((x) => x.blob()), 2048, 0.93) : toJpeg(await fetch(d.image).then((x) => x.blob()), 1600);
  };
  const makeLayer = async (x, baseSrc) => {
    const base = baseSrc || imgs[scRef.current]; if (!base) return;
    const tag = `${x.id}:layer`; setBusy(tag); setBad('');
    try {
      // Drawn? The AI follows the green lines and the spot box comes straight from the drawing.
      if (x.trace?.length) {
        const lines = await tracePhoto(base, x.trace);
        const src = await aiMake({ mode: 'addonlines', label: x.label, sub: x.sub, lines }, base);
        const key = await saveImage(quoteId, `addon-${x.id}-${newId()}`, src);
        setImgs((m) => ({ ...m, [key]: src }));
        const xs = x.trace.flatMap((l) => [l.x1, l.x2]); const ys = x.trace.flatMap((l) => [l.y1, l.y2]);
        const pad = 0.05; const bx = Math.max(0, Math.min(...xs) - pad); const by = Math.max(0, Math.min(...ys) - pad);
        edit(x.id, { layer: key, box: { x: bx, y: by, w: Math.min(1, Math.max(...xs) + pad) - bx, h: Math.min(1, Math.max(...ys) + pad) - by } });
        setBusy(''); return;
      }
      const src = await aiMake({ mode: 'addon', label: x.label, sub: x.sub }, base);
      const key = await saveImage(quoteId, `addon-${x.id}-${newId()}`, src);
      setImgs((m) => ({ ...m, [key]: src }));
      let box = await findLitBox(base, src).catch(() => null);
      if (box && box.w * box.h > 0.35) box = null; // AI changed the whole photo, not just this spot
      edit(x.id, { layer: key, ...(box ? { box } : {}) });
      if (!box) setStatus(`Couldn't find the ${x.label || 'add-on'} lights — draw its box`);
    } catch (e) { setStatus(`Didn't work: ${e.message}`); setBad(tag); }
    setBusy('');
  };
  const makeMain = async () => {
    if (!showPlain) return;
    setBusy('base:base');
    try { const src = await aiMake({ mode: 'roofdusk' }, showPlain); const key = await saveImage(quoteId, `showcase-${newId()}`, src); setImgs((m) => ({ ...m, [key]: src })); scRef.current = key; setShowcaseState(key); queueSave(); } catch (e) { setStatus(`Didn't work: ${e.message}`); }
    setBusy('');
  };
  const makeAll = async () => {
    let src = imgs[scRef.current];
    if (!src && made.length === 1) { await pickBase(made[0]); src = made[0].src; } // only one lit-up photo: just use it
    for (const x of aRef.current.filter((y) => !y.layer)) await makeLayer(x, src);
  };

  if (!quoteId) return <p className="text-sm text-muted">Pick the client first so the quote saves — then you can add add-ons.</p>;
  if (addons === null) return <p className="text-sm text-muted">Loading add-ons…</p>;

  const total = addons.reduce((t, x) => t + addonPrice(x, perStrand), 0);
  const box = 'rounded-lg border border-border-strong bg-card px-3 py-2 text-sm text-primary outline-none focus:border-brand';
  const input = `w-full ${box}`;

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between gap-3">
        {spend && <span className="text-xs text-muted shrink-0" title="Estimated from OpenAI's token counts">💸 AI pics: {spend.n} here · ${spend.q.toFixed(2)} · today ${spend.today.toFixed(2)} · month ${spend.month.toFixed(2)}</span>}
        {status && <span className={`text-xs shrink-0 ${/Not|did not|Could not/.test(status) ? 'text-red-400' : 'text-muted'}`}>{status}</span>}
      </div>



      <label className="flex items-center gap-2 text-sm text-secondary">
        Price per strand $
        <input type="number" min="0" inputMode="decimal" value={perStrand} onChange={(e) => setPerStrand(e.target.value)} className={`${box} w-20 font-semibold`} />
      </label>

      {addons.map((x) => {
        const suggested = (Number(x.strands) || 0) * (Number(perStrand) || 0);
        return (
          <div key={x.id} className="rounded-xl border border-border-default bg-surface-alt/30 p-3 flex flex-col gap-3">
            {/* Photos, 3 steps: their day photo → 🌙 night (no lights) → ✨ lit (you draw; this is what the client sees) */}
            <div className="w-full grid grid-cols-3 gap-2">
              {(() => {
                const day = x.orig || x.photo; const lit = x.orig ? x.photo : '';
                const box = (n, label, img, body, onDropFile, working = '', onDel = null) => (
                  <label onDragOver={(e) => e.preventDefault()} onDrop={(e) => { if (!onDropFile) return; e.preventDefault(); const f = [...(e.dataTransfer.files || [])].find((y) => y.type.startsWith('image/') || /\.hei[cf]$/i.test(y.name)); if (f) onDropFile(f); }}
                    className={`relative block aspect-[4/3] rounded-lg overflow-hidden border border-border-default bg-card ${onDropFile ? 'cursor-pointer' : ''}`}>
                    {img ? <img src={img} alt="" className="absolute inset-0 w-full h-full object-cover" /> : <span className="absolute inset-0 flex flex-col items-center justify-center gap-1 px-1.5 text-center text-[11px] text-muted">{body}</span>}
                    {img && working && <span className="absolute inset-0 flex items-center justify-center bg-black/60 text-xs font-bold text-white text-center px-2 animate-pulse">{working}</span>}
                    {bad === `${x.id}:${['photo', 'night', 'lit'][n - 1]}` && <span className="absolute inset-x-0 bottom-0 bg-red-600/90 px-1.5 py-0.5 text-[10px] font-semibold text-white">Didn’t work — try again</span>}
                    <span className="absolute top-1 left-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-semibold text-white">{n} · {label}</span>
                    {img && !working && (
                      <span className="absolute top-1 right-1 flex gap-1">
                        <button type="button" aria-label="See full photo" onClick={(e) => { e.preventDefault(); e.stopPropagation(); const list = addons.flatMap((y) => [[imgs[y.orig || y.photo], `${y.label} · Day`], [imgs[y.night], `${y.label} · Night`], [imgs[y.orig ? y.photo : ''], `${y.label} · Lit`]]).filter(([src]) => src).map(([src, l]) => ({ src, label: l })); setBig({ list, i: Math.max(0, list.findIndex((y) => y.src === img)) }); }} className="w-7 h-7 rounded-full bg-black/70 text-white text-sm font-bold cursor-pointer hover:bg-black">⤢</button>
                        {onDel && <button type="button" aria-label="Delete photo" onClick={(e) => { e.preventDefault(); e.stopPropagation(); if (window.confirm(n === 1 ? 'Delete their photo? This also clears the night + lit photos.' : `Delete the ${label.split(' ·')[0].toLowerCase()} photo?`)) onDel(); }} className="w-7 h-7 rounded-full bg-black/70 text-red-400 text-sm font-bold cursor-pointer hover:bg-black">✕</button>}
                      </span>
                    )}
                    {onDropFile && <input type="file" accept="image/*" className="hidden" onChange={(e) => { onDropFile(e.target.files?.[0]); e.target.value = ''; }} />}
                  </label>
                );
                return (
                  <>
                    {box(1, 'Their photo', imgs[day], busy === `${x.id}:photo` ? 'Adding…' : '📷 Drag or tap', (f) => upload(x.id, f, 'photo'), '', () => edit(x.id, { photo: undefined, orig: undefined, night: undefined, closeTrace: undefined }))}
                    <div className="space-y-1">
                      {box(2, 'Night', imgs[x.night], busy === `${x.id}:night` ? '🌙 Making… (~1 min)' : day ? '' : 'Add their photo first', null, busy === `${x.id}:night` ? '🌙 Making… (~1 min)' : '', () => edit(x.id, { night: undefined }))}
                      {day && <button type="button" disabled={!!busy} onClick={() => makeNight(x)} className={`w-full rounded-md px-1.5 py-1 text-[11px] font-bold cursor-pointer disabled:opacity-50 ${x.night ? 'border border-border-default text-secondary' : 'bg-brand text-on-brand'}`}>{x.night ? '🌙 Redo' : '🌙 Make night'}</button>}
                    </div>
                    <div className="space-y-1">
                      {box(3, 'Lit · client sees', imgs[lit], busy === `${x.id}:lit` ? '✨ Lighting… (~1 min)' : x.night ? '' : 'Make night first', null, busy === `${x.id}:lit` ? '✨ Lighting… (~1 min)' : '', () => edit(x.id, { photo: x.orig, orig: undefined }))}
                      {x.night && <button type="button" disabled={!!busy} onClick={() => setDrawClose(x.id)} className={`w-full rounded-md px-1.5 py-1 text-[11px] font-bold cursor-pointer disabled:opacity-50 ${lit ? 'border border-border-default text-secondary' : 'bg-brand text-on-brand'}`}>{lit ? '✏️ Redraw' : '✏️ Draw the lights'}</button>}
                    </div>
                  </>
                );
              })()}
              <label onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); const f = [...(e.dataTransfer.files || [])].find((y) => y.type.startsWith('image/')); if (f) upload(x.id, f, 'example'); }}
                className="col-span-3 flex items-center gap-2 rounded-lg border border-dashed border-border-default px-2 py-1.5 text-xs text-muted cursor-pointer">
                {x.example && imgs[x.example] ? <img src={imgs[x.example]} alt="" className="h-10 rounded" /> : null}
                <span>{x.example ? '💡 Example of how the lights should look · tap to change' : '💡 Example photo of these lights (optional) — drag it here'}</span>
                {x.example && <button type="button" onClick={(e) => { e.preventDefault(); e.stopPropagation(); if (window.confirm('Remove the example photo?')) edit(x.id, { example: undefined }); }} className="ml-auto text-red-400 font-bold cursor-pointer">✕</button>}
                <input type="file" accept="image/*" className="hidden" onChange={(e) => { upload(x.id, e.target.files?.[0], 'example'); e.target.value = ''; }} />
              </label>
            </div>
            {/* Details */}
            <div className="flex-1 min-w-0 space-y-2">
              <div className="flex gap-2">
                <input value={x.label || ''} onChange={(e) => edit(x.id, { label: e.target.value })} placeholder="Name — e.g. 2 right trees" className={`${input} font-semibold`} />
                <button onClick={() => setA((list) => list.filter((y) => y.id !== x.id))} title="Remove" className="shrink-0 rounded-lg px-3 text-sm text-red-400 hover:bg-red-500/10 cursor-pointer">✕</button>
              </div>
              {x.perFt != null ? (
              <div className="flex items-center gap-2 flex-wrap text-sm text-secondary">
                <label className="flex items-center gap-1.5">Feet
                  <input type="number" min="0" inputMode="numeric" value={x.ft ?? ''} placeholder="40" onChange={(e) => { const ft = e.target.value; edit(x.id, { ft, price: Math.round((Number(ft) || 0) * (Number(x.perFt) || 0)) || '' }); }} className={`${box} w-20`} />
                </label>
                <label className="flex items-center gap-1.5">× $
                  <input type="number" min="0" inputMode="decimal" value={x.perFt ?? ''} onChange={(e) => { const pf = e.target.value; edit(x.id, { perFt: pf, price: Math.round((Number(x.ft) || 0) * (Number(pf) || 0)) || '' }); }} className={`${box} w-16`} />/ft
                </label>
                <span className="whitespace-nowrap">= <b className="text-primary">{money(Number(x.price) || 0)}</b></span>
                <label className="ml-auto flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={x.on !== false} onChange={(e) => edit(x.id, { on: e.target.checked })} />
                  Starts added
                </label>
              </div>
              ) : (
              <div className="flex items-center gap-2 flex-wrap">
                {(
                  <label className="flex items-center gap-1.5 text-sm text-secondary">
                    Feet
                    <input type="number" min="0" inputMode="numeric" value={x.measure?.ft ?? ''} placeholder="36" onChange={(e) => { const ft = e.target.value; const st = Math.ceil((Number(ft) || 0) / FT_PER_STRAND); edit(x.id, { measure: { ...(x.measure || {}), mode: 'feet', ft }, strands: st || '', ...(st && Number(perStrand) > 0 ? { price: st * Number(perStrand) } : {}) }); }} className={`${box} w-20`} />
                    <span className="text-xs text-muted">→</span>
                  </label>
                )}
                <span className="text-sm text-secondary whitespace-nowrap"><b className="text-primary">{Number(x.strands) || 0}</b> strand{Number(x.strands) === 1 ? '' : 's'}</span>
                <label className="flex items-center gap-1.5 text-sm text-secondary whitespace-nowrap">
                  Charge $
                  <input type="number" min="0" inputMode="decimal" value={x.charge ?? ''} placeholder={suggested > 0 ? String(suggested) : '0'} onChange={(e) => edit(x.id, { charge: e.target.value === '' ? undefined : Number(e.target.value) })} className={`${box} w-24`} />
                </label>
                <label className="ml-auto flex items-center gap-1.5 text-sm text-secondary cursor-pointer">
                  <input type="checkbox" checked={x.on !== false} onChange={(e) => edit(x.id, { on: e.target.checked })} />
                  Starts added
                </label>
              </div>
              )}
              {/* What it uses from Material → goes into the job's Materials */}
              <div className="flex items-center gap-2 flex-wrap text-sm">
                <span className="text-secondary">Uses</span>
                {(x.items || []).map((it, k) => (
                  <span key={k} className="inline-flex items-center gap-1 rounded-lg border border-border-default bg-card pl-1 pr-1.5 py-0.5">
                    <select value={it.id} onChange={(e) => edit(x.id, { items: x.items.map((y, j) => (j === k ? { ...y, id: e.target.value } : y)) })} className="bg-transparent text-sm text-primary outline-none max-w-[200px]">
                      {!supplies.some((sp) => sp.id === it.id) && <option value={it.id}>{it.id}</option>}
                      {supplies.map((sp) => <option key={sp.id} value={sp.id}>{sp.name}</option>)}
                    </select>
                    {it.qty === 'strands'
                      ? <span className="text-xs text-muted">× strands ({Number(x.strands) || 0})</span>
                      : <input type="number" min="0" value={it.qty} onChange={(e) => edit(x.id, { items: x.items.map((y, j) => (j === k ? { ...y, qty: Number(e.target.value) || 0 } : y)) })} className="w-12 bg-transparent text-sm text-primary outline-none text-right" />}
                    <button onClick={() => edit(x.id, { items: x.items.filter((_, j) => j !== k) })} className="text-xs text-red-400 cursor-pointer" title="Remove">✕</button>
                  </span>
                ))}
                <button onClick={() => edit(x.id, { items: [...(x.items || []), { id: supplies.find((sp) => /mini/i.test(sp.name))?.id || supplies[0]?.id || '', qty: (x.items || []).length ? 1 : 'strands' }] })}
                  className="rounded-lg border border-dashed border-border-default px-2 py-1 text-xs text-secondary hover:text-primary cursor-pointer">+ material</button>
              </div>
              {!(addonPrice(x, perStrand) > 0) && <p className="text-xs text-red-400">Needs a price to show on the Present page.</p>}
            </div>
          </div>
        );
      })}

      {!adding ? (
        <button type="button" onClick={() => setAdding(true)} className="rounded-xl bg-brand text-on-brand px-4 py-2.5 text-sm font-bold hover:bg-brand-hover cursor-pointer">+ Add upsell</button>
      ) : (
      <div className="flex items-center gap-3 flex-wrap" onClickCapture={(e) => { if (e.target.closest('button') && !e.target.closest('[data-keep]')) setTimeout(() => setAdding(false), 0); }}>
        <span className="text-sm font-semibold text-secondary">What are you adding?</span>
        {QUICK.map((qk) => (
          <button key={qk.label} onClick={() => setA((list) => [...list, { id: newId(), label: qk.label, sub: qk.sub, photo: '', price: qk.price ?? '', strands: qk.strands, ...(qk.perFt ? { perFt: qk.perFt } : {}), on: true, items: qk.items.map((it) => ({ ...it })) }])}
            className="rounded-xl border border-border-default bg-card px-3 py-2 text-sm font-semibold text-primary hover:border-brand cursor-pointer">{qk.icon} {qk.label}</button>
        ))}
        <button onClick={() => setA((list) => [...list, { id: newId(), label: '', sub: '', photo: '', price: '', strands: '', on: true, items: [] }])}
          className="rounded-xl bg-brand text-on-brand px-3 py-2 text-sm font-bold hover:bg-brand-hover cursor-pointer">✏️ Something else</button>
        <button type="button" onClick={() => setAdding(false)} className="text-sm text-muted cursor-pointer">Cancel</button>
      </div>
      )}

      {big && big.list[big.i] && (
        <div className="fixed inset-0 z-[200] bg-black/95 flex items-center justify-center p-4" tabIndex={-1} ref={(el) => el?.focus()}
          onKeyDown={(e) => { if (e.key === 'ArrowRight') setBig((b) => ({ ...b, i: Math.min(b.list.length - 1, b.i + 1) })); if (e.key === 'ArrowLeft') setBig((b) => ({ ...b, i: Math.max(0, b.i - 1) })); if (e.key === 'Escape') setBig(null); }}>
          <img src={big.list[big.i].src} alt="" className="max-w-full max-h-full object-contain" />
          <p className="absolute top-4 left-1/2 -translate-x-1/2 rounded-full bg-black/70 px-4 py-1.5 text-sm font-bold text-white">{big.list[big.i].label} · {big.i + 1} of {big.list.length}</p>
          {big.i > 0 && <button type="button" onClick={() => setBig((b) => ({ ...b, i: b.i - 1 }))} className="absolute left-4 top-1/2 -translate-y-1/2 w-14 h-14 rounded-full bg-white/15 text-white text-4xl font-bold cursor-pointer hover:bg-white/25">‹</button>}
          {big.i < big.list.length - 1 && <button type="button" onClick={() => setBig((b) => ({ ...b, i: b.i + 1 }))} className="absolute right-4 top-1/2 -translate-y-1/2 w-14 h-14 rounded-full bg-white/15 text-white text-4xl font-bold cursor-pointer hover:bg-white/25">›</button>}
          <button type="button" onClick={() => setBig(null)} className="absolute top-4 right-4 w-10 h-10 rounded-full bg-white/15 text-white text-xl cursor-pointer">✕</button>
        </div>
      )}
      {drawClose && (() => { const x = addons.find((y) => y.id === drawClose); return x && imgs[x.night] ? (
        <SimpleTrace pens photo={imgs[x.night]} initial={x.closeTrace || []} onClose={() => setDrawClose('')}
          onDone={(lines) => { setDrawClose(''); lightClose(x, lines); }} />
      ) : null; })()}
      {drawFor && imgs[showcase] && (
        <SimpleTrace photo={imgs[showcase]} initial={(addons.find((y) => y.id === drawFor) || {}).trace || []}
          onClose={() => setDrawFor('')}
          onDone={(lines) => { edit(drawFor, { trace: lines }); setDrawFor(''); }} />
      )}
      {/* Last: the pictures. Add the add-ons above first, then make them on their house. */}
      <ShowcaseEditor made={made} onPick={pickBase} canMake={!!showPlain} onMake={makeMain} onMakeAll={makeAll} busyAny={!!busy} base={imgs[showcase] || ''} hasBase={!!showcase} busy={busy === 'base:base'} addons={addons} imgs={imgs} boxFor={boxFor} setBoxFor={setBoxFor}
        onBase={(f) => upload('base', f, 'base')} onBox={(id, box) => edit(id, { box })} preview={preview} setPreview={setPreview} allOnSrc={imgs[allOn] || ''} onAllOn={makeAllOn} allOnBusy={busy === 'allon'} onDraw={(id) => setDrawFor(id)} note={status} onBig={(src) => { const list = [[showPlain, 'Real photo'], [nightSrc, 'Night'], [imgs[showcase], 'Roofline lit'], [src, 'Everything on']].filter(([x]) => x).map(([x, label]) => ({ src: x, label })); setBig({ list, i: list.length - 1 }); }} />
      <div>
        {addons.length > 0 && <span className="text-sm text-muted">All add-ons: <b className="text-primary">{money(total)}</b>/season · {addons.reduce((t, x) => t + (Number(x.strands) || 0), 0)} strands</span>}
      </div>
      {/* 🎬 House tour: one Higgsfield clip around the whole house; Present pauses at each upsell */}
      {showcase && addons.length > 0 && <TourEditor quoteId={quoteId} addons={addons} startSrc={imgs[allOn] || imgs[showcase] || ''} tour={tour} onSave={saveTour} />}

    </div>
  );
}
