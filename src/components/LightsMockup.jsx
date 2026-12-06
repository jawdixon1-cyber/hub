import { useEffect, useState } from 'react';
import { Download, Sparkles, Maximize2, X, Copy, Check, Upload, FolderDown, Trash2, ChevronLeft, ChevronRight, Star } from 'lucide-react';
import { buildShowImagePrompt } from '../lib/lightsPrompt';
import { supabase } from '../lib/supabase';
import { getPrepFolder, setPrepFolder } from '../lib/lightsStore';
import { DESIGNS } from '../lib/lightsDesigns';
import { extrasPromptLines } from '../lib/lightsExtras';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlanOverlay, OutletMarks } from './LightsMarkup';
import { unHeic, isHeic } from '../lib/heic';
import { SimpleTrace } from './SimpleTrace';
import { tracePhoto } from '../lib/tracePhoto';

// One-line heads-up while the folder picker is open (window.alert would block the picker flow less than a toast).
const alertOnce = (msg) => { try { window.alert(msg); } catch { console.warn(msg); } };

// Two things for the client:
//  - Lines: every side's photo with Jude's lines in one bright color — "here's
//    where the lights go". Exact, drawn by Hub.
//  - Show photos: the sides Jude picks get turned into night mockups in his own
//    ChatGPT (his original prompt + the color he picks). Just for the wow — they
//    don't have to match the lines exactly.


const LINE_COLOR = '#FFD23F'; // client-facing line color

const ptsOf = (l) => l.pts || [{ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }];
const canvasOf = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

// Shrink an image to a JPEG so saved quotes stay small.
async function toJpeg(src, max = 1600) {
  const img = await loadImage(src);
  const k = Math.min(1, max / Math.max(img.width, img.height));
  const cv = canvasOf(Math.round(img.width * k), Math.round(img.height * k));
  cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
  return cv.toDataURL('image/jpeg', 0.72);
}

// Photo + Jude's lines in one bright color, no labels.
// Run colors for the ChatGPT bulb map — each run its own color so it knows where one ends and the next starts.
const RUN_NAMES = ['red', 'blue', 'yellow', 'green', 'orange', 'purple', 'pink', 'light blue', 'white', 'brown'];
const RUN_COLORS = ['#FF2D55', '#00C2FF', '#FFD60A', '#34C759', '#FF9500', '#BF5AF2', '#FF6BD5', '#64D2FF', '#FFFFFF', '#A2845E'];

// n bulb spots along a run: one on every corner/peak (each bend you drew) and on both ends,
// the rest spread evenly along each side, split by length. Same total as your measured feet.
function pointsAlong(pts, n) {
  const segs = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) { const len = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y); segs.push(len); total += len; }
  if (!segs.length || !total) return [];
  // Too few bulbs to cover every corner: just space them evenly.
  if (n < pts.length) {
    const out = [];
    for (let k = 0; k < n; k++) {
      let d = n === 1 ? total / 2 : (k / (n - 1)) * total;
      let i = 0;
      while (i < segs.length - 1 && d > segs[i]) { d -= segs[i]; i += 1; }
      const t = segs[i] ? Math.min(1, d / segs[i]) : 0;
      out.push({ x: pts[i].x + (pts[i + 1].x - pts[i].x) * t, y: pts[i].y + (pts[i + 1].y - pts[i].y) * t });
    }
    return out;
  }
  // Split the rest across the sides by length (largest remainder so it adds up exactly).
  const rest = n - pts.length;
  const ideal = segs.map((l) => (rest * l) / total);
  const counts = ideal.map(Math.floor);
  let left = rest - counts.reduce((a, b) => a + b, 0);
  ideal.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { counts[i] += 1; left -= 1; } });
  const out = [{ ...pts[0] }];
  segs.forEach((_, i) => {
    const a = pts[i];
    const b = pts[i + 1];
    for (let j = 1; j <= counts[i]; j++) { const t = j / (counts[i] + 1); out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }); }
    out.push({ ...b });
  });
  return out;
}

// Lines photo. With bulbMap: each run in its own color, one dot per bulb (12" spacing = 1 per measured foot),
// a bar at each end, and "N bulbs" on it — the exact bulb count + placement for ChatGPT.
// extrasHere: [{ n, x, y, label }] — numbered circles for the extras on this photo (x/y = 0–1).
async function linesPhoto(side, bulbMap = false, extrasHere = []) {
  const img = await loadImage(side.plain);
  const cv = canvasOf(img.width, img.height);
  const ctx = cv.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const kx = img.width / (side.w || img.width);
  const ky = img.height / (side.h || img.height);
  const sw = Math.max(3, Math.round(img.width / 260));
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (!bulbMap) {
    side.lines.forEach((l) => {
      const pts = ptsOf(l).map((p) => ({ x: p.x * kx, y: p.y * ky }));
      const trace = () => { ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); };
      trace(); ctx.strokeStyle = 'rgba(0,0,0,0.55)'; ctx.lineWidth = sw * 2.2; ctx.stroke();
      trace(); ctx.strokeStyle = LINE_COLOR; ctx.lineWidth = sw; ctx.stroke();
    });
    return cv.toDataURL('image/jpeg', 0.9);
  }
  const fs = Math.max(16, Math.round(img.width / 55));
  const runs = side.lines.map((l, li) => ({
    color: RUN_COLORS[li % RUN_COLORS.length],
    pts: ptsOf(l).map((p) => ({ x: p.x * kx, y: p.y * ky })),
    n: Math.round(Number(l.feet) || 0),
  }));
  // Pass 1: every run — line, end bars, one dot per bulb.
  runs.forEach(({ color, pts, n }) => {
    const trace = () => { ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); };
    trace(); ctx.strokeStyle = 'rgba(0,0,0,0.6)'; ctx.lineWidth = sw * 1.6; ctx.stroke();
    trace(); ctx.strokeStyle = color; ctx.lineWidth = sw * 0.7; ctx.stroke();
    [[pts[0], pts[1]], [pts[pts.length - 1], pts[pts.length - 2]]].forEach(([p, q]) => {
      if (!q) return;
      const len = Math.hypot(q.x - p.x, q.y - p.y) || 1;
      const nx = -(q.y - p.y) / len;
      const ny = (q.x - p.x) / len;
      const r = sw * 3;
      ctx.beginPath(); ctx.moveTo(p.x - nx * r, p.y - ny * r); ctx.lineTo(p.x + nx * r, p.y + ny * r);
      ctx.strokeStyle = '#000'; ctx.lineWidth = sw * 1.8; ctx.stroke();
      ctx.strokeStyle = color; ctx.lineWidth = sw * 0.9; ctx.stroke();
    });
    if (!n) return;
    const dr = Math.max(3, sw * 0.95);
    pointsAlong(pts, n).forEach((p) => {
      ctx.beginPath(); ctx.arc(p.x, p.y, dr, 0, Math.PI * 2);
      ctx.fillStyle = color; ctx.fill(); ctx.strokeStyle = '#000'; ctx.lineWidth = Math.max(1.5, dr * 0.4); ctx.stroke();
    });
  });
  // Pass 2: labels — never on top of a run, a dot, or another label.
  const samples = [];
  runs.forEach(({ pts }) => {
    for (let i = 1; i < pts.length; i++) {
      const len = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      const k = Math.max(1, Math.ceil(len / (fs * 0.35)));
      for (let t = 0; t <= k; t++) samples.push({ x: pts[i - 1].x + ((pts[i].x - pts[i - 1].x) * t) / k, y: pts[i - 1].y + ((pts[i].y - pts[i - 1].y) * t) / k });
    }
  });
  const pad = Math.max(sw * 3, fs * 0.35);
  const placed = [];
  const onLabel = (x, y, w, h) => placed.some((r) => Math.abs(r.x - x) < (r.w + w) / 2 + fs * 0.3 && Math.abs(r.y - y) < (r.h + h) / 2 + fs * 0.3);
  const onRun = (x, y, w, h) => samples.some((p) => Math.abs(p.x - x) < w / 2 + pad && Math.abs(p.y - y) < h / 2 + pad);
  ctx.font = `bold ${fs}px Arial, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  runs.forEach(({ color, pts, n }) => {
    if (!n) return;
    let m = { len: -1, x: pts[0].x, y: pts[0].y };
    for (let i = 1; i < pts.length; i++) {
      const len = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      if (len > m.len) m = { len, x: (pts[i].x + pts[i - 1].x) / 2, y: (pts[i].y + pts[i - 1].y) / 2 };
    }
    const text = `${n} bulbs`;
    const w = ctx.measureText(text).width + fs;
    const h = fs * 1.5;
    const clamp = ([x, y]) => [Math.min(img.width - w / 2, Math.max(w / 2, x)), Math.min(img.height - h / 2, Math.max(h / 2, y))];
    const spots = [];
    for (const k of [1.8, 2.8, 3.8, 5, 6.5, 8, 10]) for (const dx of [0, -0.5, 0.5, -1, 1, -1.6, 1.6]) for (const dir of [-1, 1]) spots.push(clamp([m.x + dx * w, m.y + dir * k * fs]));
    const [x, y] = spots.find(([sx, sy]) => !onLabel(sx, sy, w, h) && !onRun(sx, sy, w, h))
      || spots.find(([sx, sy]) => !onLabel(sx, sy, w, h)) || spots[0];
    placed.push({ x, y, w, h });
    // leader from the label's nearest edge to its run
    const ex = Math.min(x + w / 2, Math.max(x - w / 2, m.x));
    const ey = Math.abs(m.y - y) > h / 2 ? (m.y > y ? y + h / 2 : y - h / 2) : m.y;
    ctx.strokeStyle = '#000'; ctx.lineWidth = Math.max(3, sw * 0.9); ctx.beginPath(); ctx.moveTo(ex, ey); ctx.lineTo(m.x, m.y); ctx.stroke();
    ctx.strokeStyle = color; ctx.lineWidth = Math.max(2, sw / 2); ctx.stroke();
    ctx.fillStyle = '#000'; ctx.strokeStyle = color; ctx.lineWidth = Math.max(3, sw * 0.8);
    ctx.beginPath(); ctx.roundRect(x - w / 2, y - h / 2, w, h, fs * 0.35); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.fillText(text, x, y + fs * 0.05);
  });
  // Extras: numbered green circles ("light this too") — the prompt lists what each number is.
  extrasHere.forEach(({ n, x, y }) => {
    const cx = x * img.width;
    const cy = y * img.height;
    const r = Math.max(14, fs * 0.9);
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = '#00DF00'; ctx.fill(); ctx.strokeStyle = '#000'; ctx.lineWidth = Math.max(3, sw * 0.8); ctx.stroke();
    ctx.fillStyle = '#000'; ctx.font = `bold ${Math.round(r * 1.1)}px Arial, sans-serif`; ctx.fillText(String(n), cx, cy + r * 0.05);
  });
  return cv.toDataURL('image/jpeg', 0.92);
}

// Full plan photo: what the Plan step shows (lights runs, jump lines, 🔌 power — no feet tags,
// ⚡ inline power), drawn onto the photo at full size. For the Present step's downloads.
async function planPhoto(side) {
  const img = await loadImage(side.plain);
  const w = side.w || img.width, h = side.h || img.height;
  const svg = renderToStaticMarkup(
    <svg xmlns="http://www.w3.org/2000/svg" viewBox={`0 0 ${w} ${h}`} width={img.width} height={img.height} preserveAspectRatio="none">
      <PlanOverlay lines={side.lines || []} jumps={side.jumps || []} w={w} h={h} plan />{/* no feet tags — these go to the client */}
      <OutletMarks outlets={side.outlets || []} w={w} h={h} />
      <OutletMarks inline outlets={side.inlines || []} w={w} h={h} />
    </svg>,
  );
  const overlay = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  const cv = canvasOf(img.width, img.height);
  const ctx = cv.getContext('2d');
  ctx.drawImage(img, 0, 0);
  ctx.drawImage(overlay, 0, 0, img.width, img.height);
  return cv.toDataURL('image/jpeg', 0.92);
}
const hasPlan = (a) => a.plain && ((a.lines || []).length || (a.jumps || []).length || (a.outlets || []).length || (a.inlines || []).length);

function downloadUrl(url, name) {
  const a = document.createElement('a');
  a.download = name;
  a.href = url;
  a.click();
}

const slug = (client) => (client || 'lights').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'lights';


function FullScreen({ src, onClose, onDownload }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[300] bg-black/95 flex flex-col">
      <div className="flex items-center justify-end gap-2 p-3">
        {onDownload && <button onClick={onDownload} className="inline-flex items-center gap-1.5 rounded-lg bg-brand text-on-brand text-sm font-semibold px-4 py-2 cursor-pointer"><Download size={15} /> Download</button>}
        <button onClick={onClose} className="p-2 rounded-full bg-white/10 text-white hover:bg-white/20 cursor-pointer" title="Close (Esc)"><X size={20} /></button>
      </div>
      <div className="flex-1 min-h-0 overflow-auto flex items-start justify-center p-4 pt-0 cursor-zoom-out" onClick={onClose}>
        <img src={src} alt="Full screen" className="max-w-full max-h-full object-contain" />
      </div>
    </div>
  );
}

const iconBtn = 'p-1 text-muted hover:text-primary cursor-pointer';

// Full-screen slideshow: ← → keys or the on-screen arrows, Esc to close.
function Gallery({ items, start, onClose }) {
  const [i, setI] = useState(start);
  const n = items.length;
  const go = (d) => setI((x) => (x + d + n) % n);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight') setI((x) => (x + 1) % n);
      if (e.key === 'ArrowLeft') setI((x) => (x - 1 + n) % n);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [n, onClose]);
  const cur = items[i];
  const arrow = 'absolute top-1/2 -translate-y-1/2 p-3 rounded-full bg-white/10 text-white hover:bg-white/25 cursor-pointer';
  return (
    <div className="fixed inset-0 z-[300] bg-black/95 flex flex-col">
      <div className="flex items-center justify-between gap-2 p-3">
        <span className="text-sm text-white/80 pl-2">{cur.label} · {i + 1} of {n}</span>
        <div className="flex items-center gap-2">
          <button onClick={() => downloadUrl(cur.url, cur.name)} className="inline-flex items-center gap-1.5 rounded-lg bg-brand text-on-brand text-sm font-semibold px-4 py-2 cursor-pointer"><Download size={15} /> Download</button>
          <button onClick={onClose} className="p-2 rounded-full bg-white/10 text-white hover:bg-white/20 cursor-pointer" title="Close (Esc)"><X size={20} /></button>
        </div>
      </div>
      <div className="relative flex-1 min-h-0 flex items-center justify-center p-4 pt-0">
        <img src={cur.url} alt={cur.label} className="max-w-full max-h-full object-contain" />
        {n > 1 && (
          <>
            <button onClick={() => go(-1)} className={`${arrow} left-4`} title="Previous (←)"><ChevronLeft size={28} /></button>
            <button onClick={() => go(1)} className={`${arrow} right-4`} title="Next (→)"><ChevronRight size={28} /></button>
          </>
        )}
      </div>
    </div>
  );
}

function LinesCard({ url, index, onOpen, name }) {
  return (
    <div className="space-y-1.5">
      {url ? <img src={url} alt={`Side ${index + 1} lines`} onClick={onOpen} className="w-full rounded-lg border border-border-default cursor-zoom-in" /> : <div className="aspect-[4/3] rounded-lg bg-surface-alt" />}
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted">Side {index + 1}</span>
        <div className="flex items-center gap-1">
          <button onClick={onOpen} className={iconBtn} title="Full screen"><Maximize2 size={15} /></button>
          <button onClick={() => downloadUrl(url, name)} className={iconBtn} title="Download"><Download size={15} /></button>
        </div>
      </div>
    </div>
  );
}

// Full screen: tap to zoom in where you tap (move to look around), ← → for the next photo.
function LookBox({ photos, at, onAt, onPick, pickedAt, onClose }) {
  const [zoom, setZoom] = useState(false);
  const [o, setO] = useState('50% 50%');
  useEffect(() => {
    const k = (e) => { if (e.key === 'Escape') onClose(); if (e.key === 'ArrowRight') { setZoom(false); onAt((at + 1) % photos.length); } if (e.key === 'ArrowLeft') { setZoom(false); onAt((at - 1 + photos.length) % photos.length); } };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, [at, photos.length, onAt, onClose]);
  const p = photos[at];
  const move = (e) => { const r = e.currentTarget.getBoundingClientRect(); setO(`${((e.clientX - r.left) / r.width) * 100}% ${((e.clientY - r.top) / r.height) * 100}%`); };
  return (
    <div className="fixed inset-0 z-[100] bg-black/95 flex flex-col" onClick={onClose}>
      <div className="flex items-center gap-3 p-3 text-white" onClick={(e) => e.stopPropagation()}>
        <span className="font-bold">Side {p.i + 1}</span>
        <button onClick={() => { onPick(p.i); onClose(); }} className={`rounded-lg px-3 py-1.5 text-sm font-bold cursor-pointer ${pickedAt === p.i ? 'bg-brand text-on-brand' : 'bg-white/15 hover:bg-white/25'}`}>{pickedAt === p.i ? '★ Show photo' : '★ Use as show photo'}</button>
        <span className="text-xs text-white/50 hidden sm:inline">Tap the photo to zoom</span>
        <button onClick={onClose} className="ml-auto p-2 rounded-full bg-white/10 hover:bg-white/20 cursor-pointer" title="Close (Esc)"><X size={20} /></button>
      </div>
      <div className="relative flex-1 overflow-hidden flex items-center justify-center" onClick={(e) => e.stopPropagation()}>
        <img src={p.a.plain} alt="" onClick={() => setZoom(!zoom)} onMouseMove={zoom ? move : undefined}
          className={`max-w-full max-h-full transition-transform duration-200 ${zoom ? 'cursor-zoom-out' : 'cursor-zoom-in'}`} style={{ transform: zoom ? 'scale(2.5)' : 'none', transformOrigin: o }} />
        {photos.length > 1 && <>
          <button onClick={() => { setZoom(false); onAt((at - 1 + photos.length) % photos.length); }} className="absolute left-3 top-1/2 -translate-y-1/2 p-2 rounded-full bg-white/10 text-white hover:bg-white/20 cursor-pointer"><ChevronLeft size={28} /></button>
          <button onClick={() => { setZoom(false); onAt((at + 1) % photos.length); }} className="absolute right-3 top-1/2 -translate-y-1/2 p-2 rounded-full bg-white/10 text-white hover:bg-white/20 cursor-pointer"><ChevronRight size={28} /></button>
        </>}
      </div>
    </div>
  );
}

function ShowCard({ side, index, picked, onPick, onLook }) {
  return (
    <button
      onClick={onPick}
      title={`Side ${index + 1}`}
      className={`relative w-28 shrink-0 rounded-lg overflow-hidden border-2 cursor-pointer transition ${picked ? 'border-border-brand' : 'border-transparent opacity-50 hover:opacity-80'}`}
    >
      <img src={side.plain} alt={`Side ${index + 1}`} className="w-full h-20 object-cover" />
      <span className="absolute bottom-1 left-1 text-[10px] font-semibold text-white bg-black/60 rounded px-1">Side {index + 1}</span>
      {picked && <span className="absolute top-1 right-1 rounded-full bg-brand text-on-brand text-[10px] font-black px-1.5 py-0.5 flex items-center gap-0.5"><Star size={10} fill="currentColor" /> Show</span>}
      {onLook && <span role="button" tabIndex={0} onClick={(e) => { e.stopPropagation(); onLook(); }} title="See it big" className="absolute top-1 left-1 rounded-full bg-black/60 text-white w-6 h-6 flex items-center justify-center hover:bg-black/80"><Maximize2 size={12} /></span>}
    </button>
  );
}

// part 'lines' = Where the lights go (confirm the plan photos) · part 'mockup' = make the ChatGPT mockup, step by step.
export default function LightsMockup({ angles, setAngles, client, previews = [], setPreviews, designId: designProp, part = 'mockup', nightPhoto = '', setNightPhoto, extras = [], customColor = null, title, sub }) {
  // Extras on each photo, numbered the same as the Extras step.
  const extrasOn = (i) => extras.map((e, k) => ({ ...e, n: k + 1 })).filter((e) => e.side === i);
  const [designLocal] = useState(() => localStorage.getItem('lights-mockup-design') || 'warm');
  // The quote owns its color when the page passes it in.
  const designId = designProp || designLocal;
  const [customLocal, setCustom] = useState(() => localStorage.getItem('lights-mockup-custom') || '');
  const custom = customColor ?? customLocal; // the quote's custom colors (typed in Discovery)
  const [status, setStatus] = useState('');
  const design = DESIGNS.find((d) => d.id === designId) || DESIGNS[0];
  const [lineUrls, setLineUrls] = useState({}); // side index -> lines photo
  const [galleryAt, setGalleryAt] = useState(-1);
  const [openGuide, setOpenGuide] = useState(null); // which guide preview is shown big
  const [guideUrls, setGuideUrls] = useState({}); // side index -> lines photo with "ft · bulbs" labels (what ChatGPT gets)
  useEffect(() => {
    if (part !== 'mockup') return undefined;
    let alive = true;
    Promise.all(angles.map((a, i) => (a.plain && (a.lines.length || extrasOn(i).length) ? linesPhoto(a, true, extrasOn(i)) : null)))
      .then((urls) => { if (alive) setGuideUrls(Object.fromEntries(urls.map((u, i) => [i, u]).filter(([, u]) => u))); });
    return () => { alive = false; };
  }, [angles, part, extras]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { localStorage.setItem('lights-mockup-design', designId); }, [designId]);
  useEffect(() => { localStorage.setItem('lights-mockup-custom', custom); }, [custom]);

  const withLines = angles.map((a, i) => ({ a, i })).filter(({ a }) => a.plain && a.lines.length);
  useEffect(() => {
    let alive = true;
    Promise.all(angles.map((a) => (a.plain && a.lines.length ? linesPhoto(a) : null)))
      .then((urls) => { if (alive) setLineUrls(Object.fromEntries(urls.map((u, i) => [i, u]).filter(([, u]) => u))); });
    return () => { alive = false; };
  }, [angles]);
  // Present step (title set): full plan photos instead of the clean presentation lines.
  const [planUrls, setPlanUrls] = useState({});
  useEffect(() => {
    if (part !== 'lines' || !title) return undefined;
    let alive = true;
    Promise.all(angles.map((a) => (hasPlan(a) ? planPhoto(a).catch(() => null) : null)))
      .then((urls) => { if (alive) setPlanUrls(Object.fromEntries(urls.map((u, i) => [i, u]).filter(([, u]) => u))); });
    return () => { alive = false; };
  }, [angles, part, title]);
  const lineName = (i) => `${slug(client)}-side${i + 1}-${title ? 'plan' : 'lines'}.jpg`;
  const shownLines = title ? angles.map((a, i) => ({ a, i })).filter(({ a }) => hasPlan(a)) : withLines;
  const urlFor = (i) => (title ? planUrls[i] : lineUrls[i]);
  const galleryItems = shownLines.filter(({ i }) => urlFor(i)).map(({ i }) => ({ url: urlFor(i), label: `Side ${i + 1}`, name: lineName(i) }));
  const withPhoto = angles.map((a, i) => ({ a, i })).filter(({ a }) => a.plain);
  // ONE show photo (the one ChatGPT edits): the ticked one, else the first photo.
  // ChatGPT also gets EVERY side's lines photo so it knows where bulbs go all around the house.
  const showSide = withPhoto.find(({ a }) => a.show) || withPhoto[0];
  const [lookAt, setLookAt] = useState(-1); // full-screen look at a photo
  const picked = showSide ? [showSide] : [];
  const guideSides = withPhoto.filter(({ a, i }) => a.lines.length || extrasOn(i).length);
  // Straight lines drawn on the show photo — picture only, never counted in feet/bulbs/materials.
  const [tracing, setTracing] = useState(false);
  const traced = showSide && (showSide.a.trace || []).length ? showSide.a.trace : null;
  const saveTrace = (lines) => { setAngles((as) => as.map((a, j) => (j === showSide.i ? { ...a, trace: lines } : a))); setTracing(false); };
  const pickShow = (i) => setAngles((as) => as.map((a, j) => ({ ...a, show: j === i })));
  const runList = guideSides.map(({ a, i }) => `lines-side${i + 1}: ${a.lines.map((l, li) => `${RUN_NAMES[li % RUN_NAMES.length]} run = ${Math.round(Number(l.feet) || 0)} bulbs`).join(', ')}`).filter((x) => !/: $/.test(x));
  const bulbs = guideSides.reduce((t, { a }) => t + a.lines.reduce((u, l) => u + Math.round(Number(l.feet) || 0), 0), 0);
  const prompt = () => buildShowImagePrompt(design.id, designId === 'custom' ? custom : '', showSide ? showSide.i + 1 : 1, guideSides.map(({ i }) => i + 1), extrasPromptLines(extras), { night: !!nightPhoto, bulbs, runList, traced: !!traced });


  // Saves the show photo + every side's lines photo into <chosen folder>/<client>-lights/
  // and copies the prompt. If the folder can't be used, falls back to plain downloads so it never does nothing.
  const prep = async (forceNew = false) => {
    if (!picked.length) { setStatus('error:add a house photo in section 1 first'); return; }
    setStatus('Saving…');
    const sub = `${slug(client)}-lights`;
    let folder = null;
    let where = 'Downloads';
    // Chrome's permission ask can hang with no visible prompt; give up after 8s and download instead.
    const within = (p, ms = 8000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('folder permission timed out')), ms))]);
    if (window.showDirectoryPicker) {
      try {
        let root = forceNew ? null : await within(getPrepFolder()).catch(() => null);
        if (root && (await within(root.queryPermission({ mode: 'readwrite' }))) !== 'granted') {
          if ((await within(root.requestPermission({ mode: 'readwrite' }))) !== 'granted') root = null;
        }
        // A remembered folder that was moved/deleted: forget it and ask again.
        if (root) { try { await within((async () => { for await (const k of root.keys()) { void k; break; } })()); } catch { root = null; } }
        if (!root) {
          root = await window.showDirectoryPicker({ id: 'lights-prep', mode: 'readwrite', startIn: 'downloads' });
          // Picked a client's folder (e.g. "Pam-lights") by mistake — that nests everything inside it.
          if (/-lights$/i.test(root.name)) {
            alertOnce(`That's ${root.name.replace(/-lights$/i, '')}'s folder — pick the "Lights Mockups" folder (or Downloads) instead.`);
            root = await window.showDirectoryPicker({ id: 'lights-prep', mode: 'readwrite', startIn: 'downloads' });
            if (/-lights$/i.test(root.name)) throw new Error('picked a client folder');
          }
          // Always keep client folders inside "Lights Mockups" (made if you picked Downloads, etc.)
          if (root.name !== 'Lights Mockups') root = await root.getDirectoryHandle('Lights Mockups', { create: true });
          await setPrepFolder(root).catch(() => {});
        } else if (root.name !== 'Lights Mockups') {
          root = await root.getDirectoryHandle('Lights Mockups', { create: true });
          await setPrepFolder(root).catch(() => {});
        }
        folder = await within(root.getDirectoryHandle(sub, { create: true }));
        await within((async () => {
          const old = [];
          for await (const name of folder.keys()) old.push(name);
          for (const name of old) await folder.removeEntry(name).catch(() => {});
        })());
        where = `${root.name}/${sub}`;
      } catch (e) {
        if (e.name === 'AbortError') { setStatus(''); return; } // closed the picker
        console.warn('[prep] folder failed', e);
        folder = null; // fall back to plain downloads
        where = `Downloads (folder didn't work: ${e.message})`;
      }
    }
    try {
      const save = async (url, name) => {
        if (!folder) { downloadUrl(url, `${sub}-${name}`); await wait(300); return; }
        try {
          await within((async () => {
            const w = await (await folder.getFileHandle(name, { create: true })).createWritable();
            await w.write(await (await fetch(url)).blob());
            await w.close();
          })(), 15000);
        } catch (e) { console.warn('[prep] write failed, downloading', name, e); folder = null; where = `Downloads (folder didn't work: ${e.message})`; downloadUrl(url, `${sub}-${name}`); await wait(300); }
      };
      if (nightPhoto) await save(nightPhoto, 'night-show-photo.jpg'); else await save(showSide.a.plain, `show-photo-side${showSide.i + 1}.jpg`);
      if (traced) await save(await tracePhoto(showSide.a.plain, traced), 'lines-show-photo.jpg');
      else for (const { a, i } of guideSides) await save(await linesPhoto(a, true, extrasOn(i)), `lines-side${i + 1}.jpg`);
      // (no prompt.txt — the prompt gets pasted into ChatGPT, the file was never used)
      try { window.focus(); await navigator.clipboard.writeText(prompt()); } catch { /* Copy prompt button covers it */ }
      setStatus(`done:${where}`);
      setTimeout(() => setStatus((st) => (st.startsWith('done:') ? '' : st)), 8000);
    } catch (e) {
      setStatus(`error:${e.message}`);
    }
  };

  const card = 'rounded-xl border border-border-default bg-card p-4 space-y-3';
  const [over, setOver] = useState(false);
  const [previewAt, setPreviewAt] = useState(-1);
  const addPreviews = async (files) => {
    const imgs = [...(files || [])].filter((f) => f.type.startsWith('image/') || isHeic(f));
    const added = [];
    for (const f of imgs) {
      const u = URL.createObjectURL(await unHeic(f));
      try { added.push({ id: `${Date.now()}-${added.length}`, image: await toJpeg(u) }); } finally { URL.revokeObjectURL(u); }
    }
    if (added.length) setPreviews((p) => [...p, ...added]);
  };
  const previewItems = previews.map((p, k) => ({ url: p.image, label: `Photo ${k + 1}`, name: `${slug(client)}-lights-${k + 1}.jpg` }));
  const heading = (n, text, sub) => (
    <div>
      <p className="text-sm font-semibold text-primary flex items-center gap-2">
        {n != null && <span className="w-5 h-5 rounded-full bg-brand text-on-brand text-[11px] font-bold flex items-center justify-center">{n}</span>} {text}
      </p>
      {sub && <p className={`text-[11px] text-muted mt-0.5 ${n != null ? 'ml-7' : ''}`}>{sub}</p>}
    </div>
  );

  const done = previews.length > 0;
  const [nightOver, setNightOver] = useState(false);
  // 🌙 One button: the AI turns the show photo into night (no lights on at all).
  const [nightBusy, setNightBusy] = useState(false);
  const [nightErr, setNightErr] = useState('');
  const makeNight = async () => {
    if (!showSide?.a?.plain || !setNightPhoto) return;
    setNightBusy(true); setNightErr('');
    try {
      const { data } = await supabase.auth.getSession();
      const image = await toJpeg(showSide.a.plain, 1600);
      const r = await fetch('/api/lights-mockup', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data?.session?.access_token || ''}` }, body: JSON.stringify({ mode: 'nightshow', image, quoteId: new URLSearchParams(window.location.search).get('q') || '' }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.image) throw new Error(d.error || `Error ${r.status}`);
      setNightPhoto(await toJpeg(d.image, 1600));
    } catch (e) { setNightErr(e.message || 'Didn’t work'); }
    setNightBusy(false);
  };
  const addNight = async (files) => {
    const f = [...(files || [])].find((x) => x.type.startsWith('image/') || isHeic(x));
    if (!f || !setNightPhoto) return;
    const u = URL.createObjectURL(await unHeic(f));
    try { setNightPhoto(await toJpeg(u)); } finally { URL.revokeObjectURL(u); }
  };
  const prepped = status.startsWith('done:');
  const bigStep = (n, title, sub, isDone, body) => (
    <div className={`rounded-xl border-2 p-4 space-y-3 ${isDone ? 'border-border-brand bg-brand-light/40' : 'border-border-default bg-card'}`}>
      <div className="flex items-start gap-3">
        <span className={`w-8 h-8 shrink-0 rounded-full flex items-center justify-center text-base font-bold ${isDone ? 'bg-brand text-on-brand' : 'bg-surface-alt text-primary'}`}>{isDone ? <Check size={18} /> : n}</span>
        <div>
          <p className="text-lg font-bold text-primary">{title}</p>
          {sub && <p className="text-sm text-muted">{sub}</p>}
        </div>
      </div>
      {body}
    </div>
  );

  if (part === 'lines') {
    // Present step reuses this with its own title, plus the mockups and a Download all.
    const mockups = title ? previews.filter((p) => p.image).map((p, k) => ({ url: p.image, name: `${slug(client)}-mockup-${k + 1}.jpg` })) : [];
    const everything = [...galleryItems.map((g) => ({ url: g.url, name: g.name })), ...mockups];
    const downloadAll = async () => { for (const f of everything) { downloadUrl(f.url, f.name); await new Promise((r) => setTimeout(r, 350)); } };
    return (
      <div className={card}>
        <div className="flex items-start gap-3 flex-wrap">
          <div className="flex-1 min-w-[200px]">{heading(title ? null : 1, title || 'Where the lights go', sub || 'Your plan on each photo — this is what the presentation shows. Check it, then confirm.')}</div>
          {title && everything.length > 1 && (
            <button onClick={downloadAll} className="shrink-0 inline-flex items-center gap-1.5 rounded-lg bg-brand text-on-brand text-sm font-semibold px-4 py-2 cursor-pointer hover:bg-brand-hover">
              <Download size={15} /> Download all ({everything.length})
            </button>
          )}
        </div>
        {shownLines.length ? (
          <div className="grid gap-4 sm:grid-cols-2">
            {shownLines.map(({ i }) => <LinesCard key={i} url={urlFor(i)} index={i} name={lineName(i)} onOpen={() => setGalleryAt(galleryItems.findIndex((g) => g.label === `Side ${i + 1}`))} />)}
          </div>
        ) : <p className="text-sm text-muted">Draw lines in Plan and they show up here.</p>}
        {mockups.length > 0 && (
          <>
            <p className="text-sm font-semibold text-primary mt-4 mb-2">Mockups</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {mockups.map((m) => (
                <div key={m.name} className="relative rounded-lg overflow-hidden border border-border-default">
                  <img src={m.url} alt="Mockup" className="w-full h-auto block" />
                  <button onClick={() => downloadUrl(m.url, m.name)} className="absolute top-2 right-2 inline-flex items-center gap-1 rounded-lg bg-black/70 text-white text-xs font-semibold px-2.5 py-1.5 cursor-pointer hover:bg-black/85">
                    <Download size={13} /> Download
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
        {galleryAt >= 0 && galleryItems.length > 0 && <Gallery items={galleryItems} start={Math.min(galleryAt, galleryItems.length - 1)} onClose={() => setGalleryAt(-1)} />}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* What they picked */}
      <div className="flex items-center gap-2 rounded-lg bg-card border border-border-default px-3 py-2 w-fit">
        <span className="text-xs text-muted">They picked</span>
        {design.colors.length > 0 && <span className="flex -space-x-1">{design.colors.map((c) => <span key={c} className="w-4 h-4 rounded-full ring-1 ring-black/40" style={{ background: c }} />)}</span>}
        <span className="text-sm font-bold text-primary">{designId === 'custom' ? (custom || 'Custom') : design.label}</span>
      </div>
      {designId === 'custom' && (
        <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Describe the custom colors — e.g. alternating blue and cool white"
          className="w-full rounded-lg border border-border-strong bg-card px-3 py-2 text-sm text-primary outline-none focus:ring-2 focus:ring-ring-brand placeholder:text-placeholder-muted" />
      )}

      {bigStep(1, 'Pick the show photo', 'Tap the photo clients will see.', prepped || done, !withPhoto.length ? (
        <p className="text-sm text-muted">Add photos in step 2 first.</p>
      ) : (
        <>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {withPhoto.map(({ a, i }, k) => <ShowCard key={i} side={a} index={i} picked={showSide?.i === i} onPick={() => pickShow(i)} onLook={() => setLookAt(k)} />)}
          </div>
          {showSide?.a?.plain && <img src={showSide.a.plain} alt="Show photo" onClick={() => setLookAt(Math.max(0, withPhoto.findIndex(({ i }) => i === showSide.i)))} title="See it big" className="w-full max-w-xl rounded-lg border-2 border-border-brand cursor-zoom-in" />}
          {showSide?.a?.plain && (
            <button onClick={() => setTracing(true)} className={`inline-flex items-center gap-2 rounded-xl px-5 py-3 text-base font-bold cursor-pointer ${traced ? 'border border-border-strong text-secondary hover:text-primary' : 'bg-brand text-on-brand hover:bg-brand-hover'}`}>
              {traced ? <><Check size={18} /> {traced.length} lines drawn · fix</> : <>✏️ Draw where the lights go</>}
            </button>
          )}
          {tracing && showSide && <SimpleTrace photo={showSide.a.plain} initial={showSide.a.trace || []} onDone={saveTrace} onClose={() => setTracing(false)} />}
          {lookAt >= 0 && withPhoto[lookAt] && <LookBox photos={withPhoto} at={lookAt} onAt={setLookAt} onPick={pickShow} pickedAt={showSide?.i} onClose={() => setLookAt(-1)} />}
          {guideSides.some(({ i }) => guideUrls[i]) && (
            <details className="space-y-1.5">
              <summary className="text-xs text-muted cursor-pointer">What ChatGPT gets: {guideSides.length} bulb map{guideSides.length === 1 ? '' : 's'} · {bulbs} bulbs</summary>
              {/* Small previews — tap one to open it full size */}
              <div className="flex gap-2 flex-wrap">
                {guideSides.filter(({ i }) => guideUrls[i]).map(({ i }) => (
                  <button key={i} onClick={() => setOpenGuide(openGuide === i ? null : i)} title="Tap to see it big" className="cursor-pointer">
                    <img src={guideUrls[i]} alt={`Side ${i + 1} guide`} className={`h-12 w-auto rounded border ${openGuide === i ? 'border-brand' : 'border-border-default hover:border-brand'}`} />
                  </button>
                ))}
              </div>
              {openGuide !== null && guideUrls[openGuide] && (
                <img src={guideUrls[openGuide]} alt="" onClick={() => setOpenGuide(null)} className="w-full rounded-lg border border-border-default cursor-zoom-out" />
              )}
            </details>
          )}
        </>
      ))}

      {setNightPhoto && bigStep(2, 'Night photo — the "before"', 'Tap the button — it makes the night photo from your show photo (~1 min).', !!nightPhoto, (
        <>
          <div className="flex items-center gap-3 flex-wrap">
          <button onClick={makeNight} disabled={nightBusy || !showSide?.a?.plain} className="inline-flex items-center gap-2 rounded-xl bg-primary text-surface text-base font-bold px-6 py-3 hover:opacity-90 cursor-pointer disabled:opacity-60">
            {nightBusy ? '🌙 Making it… (~1 min)' : nightPhoto ? '🌙 Make it again' : '🌙 Make night photo'}
          </button>
          {nightErr && <span className="text-sm text-red-400">Didn’t work: {nightErr}</span>}
          </div>
          {nightPhoto ? (
            <div className="space-y-1.5">
              <img src={nightPhoto} alt="House at night" className="w-full max-w-xl rounded-lg border border-border-default" />
              <button onClick={() => { if (window.confirm('Delete the night photo?')) setNightPhoto(''); }} className="inline-flex items-center gap-1 text-xs text-muted hover:text-red-500 cursor-pointer"><Trash2 size={13} /> Remove</button>
            </div>
          ) : (
            <label
              onDragOver={(e) => { e.preventDefault(); setNightOver(true); }}
              onDragLeave={() => setNightOver(false)}
              onDrop={(e) => { e.preventDefault(); setNightOver(false); addNight(e.dataTransfer.files); }}
              className={`flex flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed py-8 cursor-pointer transition-colors ${nightOver ? 'border-border-brand bg-brand-light' : 'border-border-strong hover:border-border-brand'}`}
            >
              <Upload size={24} className="text-muted" />
              <span className="text-base font-semibold text-primary">{nightOver ? 'Drop it' : 'Drag the night photo here or click'}</span>
              <input type="file" accept="image/*" className="hidden" onChange={(e) => addNight(e.target.files)} />
            </label>
          )}
        </>
      ))}
      {bigStep(3, 'Lit-up photo — the "after"', 'Tap the button. Attach the photos it saved, paste, send. Drop the result here.', done, (
        <>
          <div className="flex items-center gap-3 flex-wrap">
            <button onClick={async () => { await prep(false); window.open('https://chatgpt.com/', '_blank', 'noopener'); }} disabled={status === 'Saving…'} className={`inline-flex items-center gap-2 rounded-xl text-base font-bold px-6 py-3 disabled:opacity-50 cursor-pointer ${prepped ? 'bg-emerald-500 text-white' : 'bg-brand text-on-brand hover:bg-brand-hover'}`}>
              {status === 'Saving…' ? <>Saving…</> : prepped ? <><Check size={18} /> Saved + copied — attach the folder's photos, paste</> : <><FolderDown size={18} /> Prep for ChatGPT + open it</>}
            </button>
            {window.showDirectoryPicker && <button onClick={() => prep(true)} className="text-xs text-muted hover:text-primary cursor-pointer">Change folder</button>}
            {status && !prepped && <span className={`text-sm ${status.startsWith('error:') ? 'text-red-500 font-semibold' : 'text-secondary'}`}>{status.startsWith('error:') ? `Didn't save: ${status.slice(6)}` : status}</span>}
          </div>
          <label
            onDragOver={(e) => { e.preventDefault(); setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); addPreviews(e.dataTransfer.files); }}
            className={`flex flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed py-8 cursor-pointer transition-colors ${over ? 'border-border-brand bg-brand-light' : 'border-border-strong hover:border-border-brand'}`}
          >
            <Upload size={24} className="text-muted" />
            <span className="text-base font-semibold text-primary">{over ? 'Drop them' : 'Drag photos here or click'}</span>
            <input type="file" accept="image/*" multiple className="hidden" onChange={(e) => addPreviews(e.target.files)} />
          </label>
          {previews.length > 0 && (
            <div className="space-y-4">
              {previews.map((p, k) => (
                <div key={p.id} className="space-y-1.5 max-w-xl">
                  <img src={p.image} alt={`Photo ${k + 1}`} onClick={() => setPreviewAt(k)} className="w-full rounded-lg border border-border-default cursor-zoom-in" />
                  <div className="flex items-center justify-between">
                    {k === 0
                      ? <span className="inline-flex items-center gap-1 text-xs font-semibold text-brand-text"><Star size={12} fill="currentColor" /> Cover</span>
                      : <button onClick={() => setPreviews((ps) => [p, ...ps.filter((x) => x.id !== p.id)])} className="inline-flex items-center gap-1 text-xs text-muted hover:text-primary cursor-pointer" title="Use this as the quote's cover photo"><Star size={12} /> Make cover</button>}
                    <div className="flex items-center gap-1">
                      <button onClick={() => setPreviewAt(k)} className={iconBtn} title="Full screen"><Maximize2 size={15} /></button>
                      <button onClick={() => downloadUrl(p.image, previewItems[k].name)} className={iconBtn} title="Download"><Download size={15} /></button>
                      <button onClick={() => setPreviews((ps) => ps.filter((x) => x.id !== p.id))} className="p-1 text-muted hover:text-red-500 cursor-pointer" title="Remove"><Trash2 size={15} /></button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      ))}
      {previewAt >= 0 && previewItems.length > 0 && <Gallery items={previewItems} start={Math.min(previewAt, previewItems.length - 1)} onClose={() => setPreviewAt(-1)} />}
    </div>
  );
}
