import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import JobberClientPicker from './JobberClientPicker';
import { buildBushChatPrompt } from '../lib/lightsPrompt';
import { drawBushGuides, loadImage } from '../lib/bushGuides';
import { unHeic, isHeic } from '../lib/heic';

// Lights → New quote → "Bushes only". One card per bush: its photo, how tall + all the way
// around, and a wrap mockup of THAT bush at each spacing option (Good / Better / Best).
// Tap once → Jobber DRAFT with each spacing as an optional line item (client picks one).
// Math matches bushQuoteMath() in api/jobber-data.js:
// rows = ceil(tall in ÷ spacing), feet = rows × around (× ½ for a cone-shaped bush), strands = ceil(feet ÷ 24), min 1 per bush.
const COLORS = [['warm', 'Warm white'], ['cool', 'Pure white'], ['multi', 'Multicolor']];
const STRAND_FT = 24;
const DEFAULT_OPTS = [{ name: 'Good', spacing: 12 }, { name: 'Better', spacing: 8 }, { name: 'Best', spacing: 4 }];
const DRAFT_KEY = 'lights-bush-draft';
const money = (n) => `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
const n = (v) => Math.max(0, Number(v) || 0);
const newBush = () => ({ id: `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, label: '', h: '', around: '', cone: false });

function bushStrands(b, spacing) {
  if (!n(b.h) || !n(b.around) || !n(spacing)) return null;
  const rows = Math.max(1, Math.ceil((n(b.h) * 12) / n(spacing)));
  const ft = rows * n(b.around) * (b.cone ? 0.5 : 1); // cone: rows shrink to a point → half the base on average
  return { rows, ft, strands: Math.max(1, Math.ceil(ft / STRAND_FT)) };
}

// Phone photos are huge; shrink before saving / sending to the mockup maker.
async function shrink(file, ...rest) { return shrinkRaw(await unHeic(file), ...rest); }
function shrinkRaw(file, max = 1536) {
  return new Promise((ok, bad) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      ok(c.toDataURL('image/jpeg', 0.88));
    };
    img.onerror = () => bad(new Error('Could not read that photo'));
    img.src = URL.createObjectURL(file);
  });
}

// Photos + mockups are too big for localStorage → keep them in IndexedDB so a reload never loses them.
const idb = () => new Promise((ok, bad) => {
  const r = indexedDB.open('hub-bush-quote', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error);
});
const idbGet = async (k) => { const db = await idb(); return new Promise((ok) => { const t = db.transaction('kv').objectStore('kv').get(k); t.onsuccess = () => ok(t.result); t.onerror = () => ok(undefined); }); };
const idbSet = async (k, v) => { const db = await idb(); db.transaction('kv', 'readwrite').objectStore('kv').put(v, k); };

const loadDraft = () => { try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null') || {}; } catch { return {}; } };

// Drag a box around the bush on its photo → where the wraps get drawn.
function BoxMarker({ photo, value, onSave, onClose }) {
  const [boxv, setBoxv] = useState(value || null);
  const start = useRef(null);
  const at = (e) => { const r = e.currentTarget.getBoundingClientRect(); return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }; };
  return (
    <div className="fixed inset-0 z-50 bg-black/85 flex flex-col items-center justify-center p-4 gap-3" onClick={onClose}>
      <p className="text-white font-bold text-center">Drag a box around the bush — top of the bush to where it meets the ground</p>
      <div className="relative select-none touch-none cursor-crosshair" onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); start.current = at(e); setBoxv({ ...start.current, w: 0, h: 0 }); }}
        onPointerMove={(e) => { if (!start.current) return; const p = at(e); const a = start.current; setBoxv({ x: Math.min(a.x, p.x), y: Math.min(a.y, p.y), w: Math.abs(p.x - a.x), h: Math.abs(p.y - a.y) }); }}
        onPointerUp={() => { start.current = null; }}>
        <img src={photo} alt="bush" draggable={false} className="max-h-[75vh] max-w-[90vw] rounded-lg" />
        {boxv && <div className="absolute border-2 border-fuchsia-500 bg-fuchsia-500/10 pointer-events-none" style={{ left: `${boxv.x * 100}%`, top: `${boxv.y * 100}%`, width: `${boxv.w * 100}%`, height: `${boxv.h * 100}%` }} />}
      </div>
      <div className="flex gap-2" onClick={(e) => e.stopPropagation()}>
        <button onClick={onClose} className="rounded-lg border border-white/30 text-white px-4 py-2 cursor-pointer">Cancel</button>
        <button disabled={!boxv || boxv.w < 0.03 || boxv.h < 0.03} onClick={() => onSave(boxv)} className="rounded-lg bg-brand text-on-brand font-bold px-4 py-2 disabled:opacity-40 cursor-pointer">Save</button>
      </div>
    </div>
  );
}

export default function LightsBushQuote({ onBack = null }) {
  const { session } = useAuth();
  const d0 = useMemo(loadDraft, []);
  const [q, setQ] = useState(d0.q || '');
  const [client, setClient] = useState(d0.client || null);
  const [bushes, setBushes] = useState(() => (d0.bushes?.length && d0.bushes[0].id ? d0.bushes : [newBush()]));
  const [opts, setOpts] = useState(d0.opts || DEFAULT_OPTS);
  const [garlandFt, setGarlandFt] = useState(d0.garlandFt || '');
  const [garlandWhere, setGarlandWhere] = useState(d0.garlandWhere || 'Wrapped on the porch railing');
  const [perStrand, setPerStrand] = useState(d0.perStrand ?? 40);
  const [perPiece, setPerPiece] = useState(d0.perPiece ?? 180);
  const [color, setColor] = useState(d0.color || 'warm');
  const [photos, setPhotos] = useState({}); // bush id → data URL
  const [mocks, setMocks] = useState({}); // `${bushId}:${spacing}:${color}` → { img } | { busy } | { err }
  const [dragOver, setDragOver] = useState(null); // bush card a photo is being dragged over
  const [copied, setCopied] = useState(null);
  const [big, setBig] = useState(null); // mockup shown full size
  const [presentId, setPresentId] = useState(d0.presentId || null); // same link every time you re-present
  const [pres, setPres] = useState({}); // { busy, url, err, step }
  const [marking, setMarking] = useState(null); // bush id whose box is being drawn
  const [guides, setGuides] = useState({}); // `${id}:${spacing}` → photo with the wraps drawn on
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [made, setMade] = useState(null);
  const pics = useRef({ loaded: false });

  // Unsaved-work backup: a reload never loses the measurements, photos or mockups.
  useEffect(() => {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ q, client, bushes, opts, garlandFt, garlandWhere, perStrand, perPiece, color, presentId }));
  }, [q, client, bushes, opts, garlandFt, garlandWhere, perStrand, perPiece, color, presentId]);
  useEffect(() => {
    idbGet(DRAFT_KEY).then((v) => {
      if (v) { setPhotos(v.photos || {}); setMocks(Object.fromEntries(Object.entries(v.mocks || {}).filter(([, x]) => x?.img))); }
      pics.current.loaded = true;
    }).catch(() => { pics.current.loaded = true; });
  }, []);
  useEffect(() => {
    if (!pics.current.loaded) return;
    const done = Object.fromEntries(Object.entries(mocks).filter(([, x]) => x?.img));
    idbSet(DRAFT_KEY, { photos, mocks: done }).catch(() => {});
  }, [photos, mocks]);

  const spacings = opts.filter((o) => n(o.spacing));
  const guideSig = JSON.stringify(bushes.map((b) => [b.id, b.box, b.h, b.cone, !!photos[b.id]]).concat(spacings.map((o) => o.spacing)));
  useEffect(() => { // preview of exactly where each wrap goes (shown until a mockup is made)
    let dead = false;
    (async () => {
      const next = {};
      for (const b of bushes) {
        if (!b.box || !photos[b.id] || !n(b.h)) continue;
        for (const o of spacings) next[`${b.id}:${n(o.spacing)}`] = await drawBushGuides(photos[b.id], b.box, bushStrands({ ...b, around: b.around || 1 }, o.spacing).rows, b.cone, { quality: 0.7 });
      }
      if (!dead) setGuides(next);
    })().catch(() => {});
    return () => { dead = true; };
  }, [guideSig]); // eslint-disable-line react-hooks/exhaustive-deps
  const m = useMemo(() => {
    const measured = bushes.filter((b) => n(b.h) && n(b.around));
    const options = spacings.map((o) => {
      const strands = measured.reduce((t, b) => t + bushStrands(b, o.spacing).strands, 0);
      return { ...o, strands, price: strands * n(perStrand) };
    });
    const pieces = Math.ceil(n(garlandFt) / 9);
    return { measured, options, pieces, garlandPrice: pieces * n(perPiece) };
  }, [bushes, spacings, perStrand, garlandFt, perPiece]);

  const setBush = (id, patch) => setBushes((l) => l.map((b) => (b.id === id ? { ...b, ...patch } : b)));
  const setOpt = (i, patch) => setOpts((l) => l.map((o, j) => (j === i ? { ...o, ...patch } : o)));
  const mk = (bushId, spacing) => `${bushId}:${n(spacing)}:${color}`;

  const pickPhoto = async (id, file) => {
    if (!file) return;
    try { const url = await shrink(file); setPhotos((p) => ({ ...p, [id]: url })); setMocks((x) => Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith(`${id}:`)))); } catch (e) { setErr(e.message); }
  };

  const mockOne = async (b, spacing) => {
    const key = mk(b.id, spacing);
    setMocks((x) => ({ ...x, [key]: { busy: true } }));
    try {
      const rows = bushStrands({ ...b, around: b.around || 1 }, spacing)?.rows || 0;
      const guided = b.box && rows ? await drawBushGuides(photos[b.id], b.box, rows, b.cone) : null;
      const r = await fetch('/api/lights-mockup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` },
        body: JSON.stringify(guided ? { image: guided, mode: 'bushes-guided', design: color, rows } : { image: photos[b.id], mode: 'bushes', single: true, design: color, spacing: n(spacing), rows: bushStrands(b, spacing)?.rows || 0, which: /^bush\s*#?\d+$/i.test(b.label || '') ? '' : b.label || '' }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.image) throw new Error(d.error || `Error ${r.status}`);
      setMocks((x) => ({ ...x, [key]: { img: d.image } }));
    } catch (e) { setMocks((x) => ({ ...x, [key]: { err: e.message } })); }
  };
  const mockBush = (b) => spacings.forEach((o) => { if (!mocks[mk(b.id, o.spacing)]?.img) mockOne(b, o.spacing); });

  // Present → client link /bushes/<token>: their bush pictures per option + prices; they tap one (lib/bushPresent.js).
  const present = async () => {
    const id = presentId || `bq${Date.now().toString(36)}`;
    const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` };
    const post = async (body) => { const r = await fetch('/api/app-state?key=bush-present', { method: 'POST', headers: auth, body: JSON.stringify({ id, ...body }) }); const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `Error ${r.status}`); return d; };
    const small = async (src) => { const im = await loadImage(src); const k = Math.min(1, 1400 / Math.max(im.naturalWidth, im.naturalHeight)); const c = document.createElement('canvas'); c.width = Math.round(im.naturalWidth * k); c.height = Math.round(im.naturalHeight * k); c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); return c.toDataURL('image/jpeg', 0.85); };
    setPres({ busy: true, step: 'Saving…' });
    try {
      const imgs = [];
      bushes.forEach((b, bi) => spacings.forEach((o) => { if (mocks[mk(b.id, o.spacing)]?.img) imgs.push([`${bi}:${n(o.spacing)}`, mocks[mk(b.id, o.spacing)].img]); }));
      if (m.pieces && mocks.garland?.img) imgs.push(['g', mocks.garland.img]);
      const meta = {
        client: client?.name || q || '', color,
        options: m.options.map((o) => ({ name: o.name, spacing: n(o.spacing), price: o.price })),
        bushes: bushes.map((b, bi) => ({ label: /^bush\s*#?\d+$/i.test(b.label || '') || !b.label ? `Bush ${bi + 1}` : b.label, rows: Object.fromEntries(spacings.map((o) => [n(o.spacing), bushStrands({ ...b, around: b.around || 1 }, o.spacing)?.rows || 0])), price: Object.fromEntries(spacings.map((o) => [n(o.spacing), (bushStrands(b, o.spacing)?.strands || 0) * n(perStrand)])) })),
        garland: m.pieces ? { ft: n(garlandFt), price: m.garlandPrice, where: garlandWhere } : null,
        imgs: imgs.map(([k]) => k),
      };
      const d = await post({ meta });
      setPresentId(id);
      for (const [i, [k, src]] of imgs.entries()) { setPres({ busy: true, step: `Uploading pictures ${i + 1}/${imgs.length}…` }); await post({ img: k, src: await small(src) }); }
      const url = import.meta.env.DEV ? `${location.origin}/bushes/${d.token}` : d.url;
      setPres({ url, live: d.url });
    } catch (e) { setPres({ err: e.message }); }
  };

  const create = async () => {
    setBusy(true); setErr('');
    try {
      const r = await fetch('/api/jobber-data?action=bush-quote-create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` },
        body: JSON.stringify({ clientId: client.id, color, bushes: m.measured.map((b) => ({ h: b.h, around: b.around, cone: !!b.cone })), options: opts, perStrand, garlandFt, garlandWhere, perPiece }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
      setMade(d);
    } catch (e) { setErr(e.message); }
    setBusy(false);
  };

  const startOver = () => {
    localStorage.removeItem(DRAFT_KEY); idbSet(DRAFT_KEY, { photos: {}, mocks: {} }).catch(() => {});
    setMade(null); setClient(null); setQ(''); setBushes([newBush()]); setOpts(DEFAULT_OPTS);
    setGarlandFt(''); setPhotos({}); setMocks({}); setErr('');
  };

  const box = 'rounded-lg border border-border-strong bg-card px-3 py-2 text-sm text-primary outline-none focus:border-brand';
  const small = `${box} w-20`;
  const btn2 = 'rounded-lg border border-dashed border-border-default px-3 py-1.5 text-xs font-semibold text-secondary hover:text-primary cursor-pointer';
  const bushName = (b, i) => b.label || `Bush ${i + 1}`;
  const allMocks = bushes.flatMap((b, i) => spacings.map((o) => ({ b, i, o, img: mocks[mk(b.id, o.spacing)]?.img })).filter((x) => x.img));

  const lightbox = big && (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 cursor-pointer" onClick={() => setBig(null)}>
      <img src={big} alt="mockup" className="max-w-full max-h-full rounded-xl" />
    </div>
  );

  if (made) {
    return (
      <div className="rounded-2xl border border-emerald-500/40 bg-card p-5 space-y-3">
        <p className="text-lg font-black text-primary">✅ Quote #{made.quoteNumber} is in Jobber as a draft</p>
        <p className="text-sm text-secondary">{client?.name} · {made.options.map((o) => `${o.name} ${money(o.price + made.garlandPrice)}`).join(' · ')}</p>
        <p className="text-sm text-muted">Each spacing is an optional line — they pick one. Save the mockups and attach them when you send it from Jobber.</p>
        <div className="flex gap-2 flex-wrap">
          <a href={made.url} target="_blank" rel="noreferrer" className="rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold px-4 py-2">Open in Jobber</a>
          <button onClick={startOver} className="rounded-lg border border-border-subtle px-4 py-2 text-sm text-primary cursor-pointer">New bushes quote</button>
        </div>
        {allMocks.length > 0 && (
          <div className="flex gap-2 flex-wrap pt-1">
            {allMocks.map(({ b, i, o, img }) => (
              <a key={`${b.id}${o.spacing}`} href={img} download={`${client?.name || 'bushes'} - ${bushName(b, i)} - ${o.name} ${o.spacing}in.png`} className="rounded-lg border border-border-subtle px-3 py-1.5 text-xs text-primary">⬇ {bushName(b, i)} · {o.name}</a>
            ))}
          </div>
        )}
        {lightbox}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3 flex-wrap">
        {onBack && <button onClick={onBack} className="text-sm text-secondary hover:text-primary cursor-pointer">← Quotes</button>}
        <p className="text-lg font-black text-primary">🌿 Bushes quote</p>
        <button onClick={startOver} className="ml-auto text-xs text-muted hover:text-primary cursor-pointer">Clear & start over</button>
      </div>

      <section className="space-y-2">
        <p className="font-bold text-primary">1 · Client</p>
        <JobberClientPicker value={q} picked={client} onType={setQ} onPick={(c) => setClient(c)} />
      </section>

      <section className="space-y-2">
        <p className="font-bold text-primary">2 · Spacing options <span className="text-xs font-normal text-muted">inches between rows of lights · tighter = fuller = more strands</span></p>
        <div className="flex items-center gap-3 flex-wrap text-sm text-secondary">
          {opts.map((o, i) => (
            <div key={i} className="flex items-center gap-1.5 rounded-xl border border-border-subtle bg-card px-2 py-1.5">
              <input value={o.name} onChange={(e) => setOpt(i, { name: e.target.value })} className={`${box} w-20 font-bold py-1`} />
              <input type="number" min="1" value={o.spacing} onChange={(e) => setOpt(i, { spacing: e.target.value })} className={`${box} w-14 py-1`} />
              <span className="text-xs text-muted">in</span>
              {opts.length > 1 && <button onClick={() => setOpts((l) => l.filter((_, j) => j !== i))} className="text-xs text-red-400 cursor-pointer">✕</button>}
            </div>
          ))}
          {opts.length < 4 && <button onClick={() => setOpts((l) => [...l, { name: 'Custom', spacing: 6 }])} className={btn2}>+ option</button>}
        </div>
        <div className="flex items-center gap-4 flex-wrap text-sm text-secondary">
          <label className="flex items-center gap-1.5">Color
            <select value={color} onChange={(e) => setColor(e.target.value)} className={box}>{COLORS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          </label>
          <label className="flex items-center gap-1.5">$ per strand ({STRAND_FT} ft) <input type="number" min="0" value={perStrand} onChange={(e) => setPerStrand(e.target.value)} className={small} /></label>
        </div>
      </section>

      <section className="space-y-3">
        <p className="font-bold text-primary">3 · Each bush <span className="text-xs font-normal text-muted">photo · how tall · tape all the way around (feet) · mockup at each spacing</span></p>
        {bushes.map((b, i) => (
          <div key={b.id} className={`rounded-2xl border bg-card p-3 space-y-3 ${dragOver === b.id ? 'border-brand ring-2 ring-brand' : 'border-border-subtle'}`}
            onDragOver={(e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); setDragOver(b.id); } }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(null); }}
            onDrop={(e) => { e.preventDefault(); setDragOver(null); const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith('image/') || isHeic(x)); if (f) pickPhoto(b.id, f); }}>
            <div className="flex items-start gap-3 flex-wrap">
              <label className="w-28 h-28 shrink-0 rounded-xl bg-surface-alt border border-dashed border-border-default overflow-hidden flex items-center justify-center text-xs text-muted text-center cursor-pointer hover:text-primary">
                {photos[b.id] ? <img src={photos[b.id]} alt={bushName(b, i)} className="w-full h-full object-contain" /> : <span>📷<br />Drop or tap<br />to add photo</span>}
                <input type="file" accept="image/*" className="hidden" onChange={(e) => pickPhoto(b.id, e.target.files?.[0])} />
              </label>
              <div className="flex-1 min-w-[220px] space-y-2">
                <div className="flex items-center gap-2">
                  <input value={b.label} onChange={(e) => setBush(b.id, { label: e.target.value })} placeholder={`Bush ${i + 1} (e.g. left of porch)`} className={`${box} flex-1 py-1 font-semibold`} />
                  {bushes.length > 1 && <button onClick={() => setBushes((l) => l.filter((x) => x.id !== b.id))} className="text-xs text-red-400 cursor-pointer">✕ remove</button>}
                </div>
                <div className="flex items-center gap-2 text-sm text-secondary flex-wrap">
                  <input type="number" min="0" inputMode="decimal" placeholder="ft" value={b.h} onChange={(e) => setBush(b.id, { h: e.target.value })} className={small} /> <span className="text-xs">tall</span>
                  <input type="number" min="0" inputMode="decimal" placeholder="ft" value={b.around} onChange={(e) => setBush(b.id, { around: e.target.value })} className={small} /> <span className="text-xs">around the base</span>
                  <label className="flex items-center gap-1 text-xs cursor-pointer"><input type="checkbox" checked={!!b.cone} onChange={(e) => setBush(b.id, { cone: e.target.checked })} /> 🌲 cone shape (comes to a point)</label>
                </div>
                <div className="flex gap-2 flex-wrap">
                  {photos[b.id] && (
                    <button onClick={() => { navigator.clipboard.writeText(buildBushChatPrompt(color, spacings, [{ n: i + 1, label: b.label, h: b.h, around: b.around, cone: b.cone }])); const a = document.createElement('a'); a.href = photos[b.id]; a.download = `bush${i + 1}.jpg`; document.body.appendChild(a); a.click(); a.remove(); setCopied(b.id); setTimeout(() => setCopied(null), 3000); }}
                      className="rounded-lg bg-brand text-on-brand text-xs font-bold px-3 py-1.5 cursor-pointer">{copied === b.id ? '✓ Photo downloaded + prompt copied — new ChatGPT chat' : '📋 ChatGPT mockups for this bush (free)'}</button>
                  )}
                  {photos[b.id] && <a href={photos[b.id]} download={`bush${i + 1}.jpg`} className="rounded-lg border border-border-strong text-xs font-semibold text-secondary hover:text-primary px-3 py-1.5">⬇ Photo</a>}
                </div>
                {photos[b.id] && (
                  <button onClick={() => setMarking(b.id)} className={`rounded-lg text-xs font-bold px-3 py-1.5 cursor-pointer ${b.box ? 'border border-border-strong text-secondary hover:text-primary' : 'bg-fuchsia-600 text-white'}`}>{b.box ? '✏️ Re-mark the bush' : '✏️ Mark the bush (so the wraps are exact)'}</button>
                )}
                {photos[b.id] && spacings.length > 0 && (
                  <button onClick={() => mockBush(b)} className="rounded-lg bg-brand text-on-brand text-xs font-bold px-3 py-1.5 cursor-pointer">✨ Make this bush's mockups</button>
                )}
              </div>
            </div>
            <div className="grid gap-2 grid-cols-2 sm:grid-cols-4">
              {spacings.map((o) => {
                const s = bushStrands(b, o.spacing);
                const x = mocks[mk(b.id, o.spacing)] || {};
                return (
                  <div key={o.spacing + o.name} className="space-y-1">
                    <div className="aspect-square rounded-lg bg-surface-alt overflow-hidden flex items-center justify-center text-[11px] text-muted text-center p-1"
                      onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
                      onDrop={async (e) => { e.preventDefault(); e.stopPropagation(); setDragOver(null); const f = [...(e.dataTransfer?.files || [])].find((y) => y.type.startsWith('image/') || isHeic(y)); if (f) { const url = await shrink(f, 2048); setMocks((z) => ({ ...z, [mk(b.id, o.spacing)]: { img: url } })); } }}>
                      {x.img ? <img src={x.img} alt={`${o.name} mockup`} onClick={() => setBig(x.img)} className="w-full h-full object-cover cursor-zoom-in" />
                        : x.busy ? 'Making… (~1 min)'
                        : x.err ? <span className="text-red-400">{x.err}</span>
                        : guides[`${b.id}:${n(o.spacing)}`] ? <button onClick={() => mockOne(b, o.spacing)} className="relative w-full h-full cursor-pointer"><img src={guides[`${b.id}:${n(o.spacing)}`]} alt="wraps" className="w-full h-full object-cover" /><span className="absolute bottom-1 left-1 right-1 rounded bg-black/70 text-white text-[11px] py-0.5">{s?.rows} wraps · tap to make mockup</span></button>
                        : photos[b.id] ? <span><button onClick={() => mockOne(b, o.spacing)} className="underline cursor-pointer">Make mockup</button><br />or drop a ChatGPT one here</span>
                        : 'Add a photo — or drop a ChatGPT mockup here'}
                    </div>
                    <p className="text-xs text-secondary"><b className="text-primary">{o.name}</b> · {o.spacing}" {s ? `· ${s.rows} rows · ${s.strands} str · ${money(s.strands * n(perStrand))}` : ''}</p>
                    {x.img && (
                      <div className="flex gap-3">
                        <a href={x.img} download={`${client?.name || q || 'bushes'} - ${bushName(b, i)} - ${o.name} ${o.spacing}in.png`} className="text-[11px] font-semibold text-brand-text hover:text-primary">⬇ Download</a>
                        <button onClick={() => mockOne(b, o.spacing)} className="text-[11px] text-muted hover:text-primary cursor-pointer">↻ Redo</button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        <div className="flex gap-2">
          <button onClick={() => setBushes((l) => [...l, newBush()])} className={btn2}>+ bush</button>
          <button onClick={() => setBushes((l) => { const last = l[l.length - 1]; return [...l, { ...newBush(), h: last.h, around: last.around, cone: !!last.cone }]; })} className={btn2}>+ same size again</button>
        </div>
      </section>

      <section className="space-y-2">
        <p className="font-bold text-primary">4 · Garland <span className="text-xs font-normal text-muted">skip if none · they can add it or not</span></p>
        <div className="flex items-center gap-2 flex-wrap text-sm text-secondary">
          <input type="number" min="0" inputMode="decimal" placeholder="feet" value={garlandFt} onChange={(e) => setGarlandFt(e.target.value)} className={small} /> ft
          {m.pieces > 0 && <span className="text-xs text-muted">= {m.pieces} × 9 ft · {money(m.garlandPrice)}</span>}
          <label className="flex items-center gap-1.5">$ per 9 ft <input type="number" min="0" value={perPiece} onChange={(e) => setPerPiece(e.target.value)} className={small} /></label>
          <input value={garlandWhere} onChange={(e) => setGarlandWhere(e.target.value)} className={`${box} flex-1 min-w-[200px]`} />
        </div>
        {m.pieces > 0 && (
          <div onDragOver={(e) => { e.preventDefault(); setDragOver('garland'); }} onDragLeave={() => setDragOver(null)}
            onDrop={async (e) => { e.preventDefault(); setDragOver(null); const f = [...(e.dataTransfer?.files || [])].find((y) => y.type.startsWith('image/') || isHeic(y)); if (f) { const url = await shrink(f, 2048); setMocks((x) => ({ ...x, garland: { img: url } })); } }}
            className={`rounded-xl border-2 border-dashed ${dragOver === 'garland' ? 'border-green-500 bg-green-500/10' : 'border-border-subtle'} p-2 max-w-md`}>
            {mocks.garland?.img
              ? <div className="space-y-1"><img src={mocks.garland.img} alt="Garland mockup" className="w-full rounded-lg" />
                  <div className="flex gap-3 text-xs"><a href={mocks.garland.img} download="garland-mockup.jpg" className="text-muted underline">⬇ Download</a><button type="button" onClick={() => setMocks((x) => { const y = { ...x }; delete y.garland; return y; })} className="text-muted underline">Remove</button></div></div>
              : <label className="block text-center text-sm text-muted py-6 cursor-pointer">Drop the garland mockup here (they see it on their link)
                  <input type="file" accept="image/*" className="hidden" onChange={async (e) => { const f = e.target.files?.[0]; if (f) { const url = await shrink(f, 2048); setMocks((x) => ({ ...x, garland: { img: url } })); } }} /></label>}
          </div>
        )}
      </section>

      <div className="rounded-2xl border border-border-subtle bg-card p-4 space-y-3">
        <p className="font-bold text-primary">5 · Their options</p>
        <div className="grid gap-2 sm:grid-cols-3">
          {m.options.map((o) => (
            <div key={o.name + o.spacing} className="rounded-xl bg-surface-alt p-3">
              <p className="text-sm text-secondary"><b className="text-primary">{o.name}</b> · {o.spacing}" · {m.measured.length} bush{m.measured.length === 1 ? '' : 'es'} · {o.strands} strands</p>
              <p className="text-2xl font-black text-primary">{money(o.price + m.garlandPrice)}</p>
            </div>
          ))}
        </div>
        {err && <p className="text-sm text-red-400">{err}</p>}
        <div className="rounded-xl border border-border-subtle p-3 space-y-2">
          <button onClick={present} disabled={pres.busy || !m.options.length}
            className="rounded-xl bg-[#B3121F] hover:bg-red-700 text-white font-bold px-5 py-2.5 disabled:opacity-40 cursor-pointer">{pres.busy ? pres.step : presentId ? '📤 Update their link' : '📤 Present to client'}</button>
          {pres.err && <p className="text-sm text-red-400">{pres.err}</p>}
          {pres.url && (
            <div className="flex items-center gap-2 flex-wrap text-sm">
              <a href={`${pres.url}?me=1`} target="_blank" rel="noreferrer" className="font-semibold text-brand-text underline break-all">{pres.live}</a>
              <button onClick={() => navigator.clipboard.writeText(pres.live)} className="rounded-lg border border-border-strong px-3 py-1 text-xs font-semibold text-secondary hover:text-primary cursor-pointer">Copy link</button>
              <span className="text-xs text-muted">They see their bush pictures for each option and tap one — you get a notification.</span>
            </div>
          )}
        </div>
        <button onClick={create} disabled={busy || !client?.id || !(m.measured.length || m.pieces)}
          className="rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold px-5 py-2.5 disabled:opacity-40 cursor-pointer">
          {busy ? 'Making it in Jobber…' : !client?.id ? 'Pick the client first' : !(m.measured.length || m.pieces) ? 'Measure a bush first' : `Make the Jobber quote (draft) · ${m.options.length} options`}
        </button>
        <p className="text-xs text-muted">Each option goes in as an optional line, so the client picks one. 50% deposit.</p>
      </div>
      {lightbox}
      {marking && photos[marking] && (
        <BoxMarker photo={photos[marking]} value={bushes.find((x) => x.id === marking)?.box}
          onClose={() => setMarking(null)}
          onSave={(bx) => { setBush(marking, { box: bx }); setMocks((x) => Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith(`${marking}:`)))); setMarking(null); }} />
      )}
    </div>
  );
}
