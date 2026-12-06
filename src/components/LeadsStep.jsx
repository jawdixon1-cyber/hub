import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, MessageSquare, ExternalLink, X, Check, Copy } from 'lucide-react';
import { listQuals, saveQual, newToken, rangeUrl, photosText, rangeText, QUAL_SERVICES } from '../lib/qualify';
import { listEstimates, toJpeg, fileToDataUrl } from '../lib/lightsEstimate';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';

// Leads you're working: Jobber requests + quotes, sorted into what needs you.
// Overdue → Need to contact → Assessments scheduled → Quotes out.
const SERVICES = [
  ['🎄 Christmas lights', /christmas|light/i],
  ['🍃 Leaves', /leaf|leaves|cleanup|clean-up|debris/i],
  ['🌳 Bushes', /bush|hedge|shrub|tree|palm|trim/i],
  ['🌱 Aeration', /aerat|overseed|seed/i],
  ['🪴 Beds / mulch', /bed|mulch|pine|straw|landscap|plant/i],
  ['🌿 Mowing', /mow|lawn|grass|turf/i],
];
// Whichever service they mention FIRST wins ("mowing ... trimming saplings" = mowing, "Bushes and leaf removal" = bushes).
const serviceOf = (t) => {
  let best = null; let at = Infinity;
  if (/permanent|year.?round/i.test(String(t || ''))) return '💡 Permanent lights';
  for (const [name, re] of SERVICES) { const i = String(t || '').search(re); if (i >= 0 && i < at) { at = i; best = name; } }
  return best;
};
// Within each section (except dated ones: Overdue + Assessments go by date): Christmas/permanent lights first, then bushes, then leaves, then everything else (order kept otherwise).
const RANK = { '🎄': 0, '💡': 0, '🌳': 1, '🍃': 2 };
const rankOf = (x) => RANK[serviceOf(`${x.title} ${x.need || ''}`)?.split(' ')[0]] ?? 3;
const byService = (items) => items.map((x, i) => [x, i]).sort(([a, i], [b, j]) => (a.dim ? 1 : 0) - (b.dim ? 1 : 0) || rankOf(a) - rankOf(b) || i - j).map(([x]) => x);
const daysAgo = (iso) => (iso ? Math.max(0, Math.floor((Date.now() - new Date(iso)) / 864e5)) : null);
const when = (iso) => new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(', 12:00 AM', '');
const money = (n) => `$${Math.round(n).toLocaleString()}`;
const CACHE = 'hub-leads-cache';

// Their recent Quo chat, opened under the row: texts + calls, and a reply box (you hit Send).
// Save every photo from a chat into a new folder named after them.
// Chrome on a computer: you pick where, we make "<Name> photos" there. Otherwise: one .zip that unzips to that folder.
async function savePhotos(urls, name, setSaving) {
  const folder = `${String(name || 'Client').replace(/[^\w .-]/g, '').trim() || 'Client'} photos`;
  const ext = (b) => (/png/.test(b.type) ? 'png' : /gif/.test(b.type) ? 'gif' : /heic/.test(b.type) ? 'heic' : 'jpg');
  try {
    let dir = null;
    if (window.showDirectoryPicker) {
      try { const base = await window.showDirectoryPicker({ mode: 'readwrite' }); dir = await base.getDirectoryHandle(folder, { create: true }); }
      catch (e) { if (e?.name === 'AbortError') return; dir = null; }
    }
    const files = [];
    for (const [i, u] of urls.entries()) {
      setSaving(`Downloading ${i + 1} of ${urls.length}…`);
      const b = await fetch(u).then((r) => r.blob());
      const fname = `${folder} ${String(i + 1).padStart(2, '0')}.${ext(b)}`;
      if (dir) { const fh = await dir.getFileHandle(fname, { create: true }); const w = await fh.createWritable(); await w.write(b); await w.close(); }
      else files.push([fname, new Uint8Array(await b.arrayBuffer())]);
    }
    if (!dir) {
      const { zipSync } = await import('fflate');
      const zip = zipSync({ [folder]: Object.fromEntries(files) }, { level: 0 });
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([zip], { type: 'application/zip' })); a.download = `${folder}.zip`;
      document.body.appendChild(a); a.click(); a.remove();
    }
    setSaving(dir ? `✓ Saved to “${folder}”` : '✓ Downloaded');
  } catch (e) { setSaving(`Couldn't save: ${e.message}`); }
  setTimeout(() => setSaving(''), 4000);
}

export function LeadChat({ phone, name, token }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const boxRef = useRef(null);
  const [saving, setSaving] = useState('');
  const [view, setView] = useState(-1); // which photo is open full size (index into every photo in the chat)
  const photos = (d?.items || []).flatMap((m) => m.media || []);
  useEffect(() => {
    if (view < 0) return undefined;
    const k = (e) => { if (e.key === 'Escape') setView(-1); if (e.key === 'ArrowRight') setView((v) => Math.min(photos.length - 1, v + 1)); if (e.key === 'ArrowLeft') setView((v) => Math.max(0, v - 1)); };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, [view, photos.length]);
  // Newest texts at the bottom: jump there whenever the chat loads or a text is sent
  useEffect(() => { const b = boxRef.current; if (b) b.scrollTop = b.scrollHeight; }, [d]);
  const load = useCallback(() => {
    setErr('');
    fetch('/api/quo?action=thread', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ phone }) })
      .then((r) => r.json().then((j) => { if (!r.ok) throw new Error(j.error || `Error ${r.status}`); setD(j); }))
      .catch((e) => setErr(e.message));
  }, [phone, token]);
  useEffect(() => { load(); }, [load]);
  const send = async () => {
    const t = text.trim(); if (!t || !d?.phoneNumberId) return;
    setSending(true); setErr('');
    try {
      const r = await fetch('/api/quo?action=send', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ phoneNumberId: d.phoneNumberId, to: d.to, content: t }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `Error ${r.status}`);
      setText(''); load();
    } catch (e) { setErr(e.message); }
    setSending(false);
  };
  const t = (iso) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return (
    <div className="mb-2 ml-[52px] rounded-xl border border-card-border bg-surface-alt/50 p-3 space-y-2">
      {!d && !err && <p className="text-xs text-muted">Loading your chat with {name}…</p>}
      {d && !d.items.length && <p className="text-xs text-muted">No texts or calls with {name} yet.</p>}
      {d && d.items.length > 0 && (
        <div ref={boxRef} className="max-h-72 overflow-y-auto space-y-1.5 pr-1">
          {d.items.map((m) => (m.type === 'call'
            ? <p key={m.id} className="text-center text-[11px] text-muted">📞 {m.dir === 'incoming' ? 'They called' : 'You called'}{m.duration ? ` · ${Math.round(m.duration / 60) || '<1'} min` : m.status ? ` · ${m.status}` : ''} · {t(m.at)}</p>
            : (
              <div key={m.id} className={`flex ${m.dir === 'outgoing' ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[80%] rounded-2xl px-3 py-1.5 text-sm ${m.dir === 'outgoing' ? 'bg-sky-600 text-white' : 'bg-card text-primary border border-card-border'}`}>
                  {m.text && <p className="whitespace-pre-wrap">{m.text}</p>}
                  {m.media.length > 0 && (
                    <div className={`grid gap-1 mt-0.5 ${m.media.length > 1 ? 'grid-cols-3' : 'grid-cols-1'}`}>
                      {m.media.map((u) => (
                        <button key={u} type="button" onClick={() => setView(photos.indexOf(u))} className="block cursor-zoom-in">
                          <img src={u} alt="" loading="lazy" className={`rounded-lg object-cover ${m.media.length > 1 ? 'w-20 h-20' : 'max-w-[220px] max-h-56'}`} />
                        </button>
                      ))}
                    </div>
                  )}
                  <p className={`text-[10px] mt-0.5 ${m.dir === 'outgoing' ? 'text-white/70' : 'text-muted'}`}>{t(m.at)}</p>
                </div>
              </div>
            )))}
        </div>
      )}
      {photos.length > 0 && (
        <div className="flex flex-wrap gap-3 items-center">
          {photos.length > 1 && <button type="button" onClick={() => setView(0)} className="text-xs font-semibold text-sky-500 hover:underline cursor-pointer">🖼️ See all {photos.length} photos</button>}
          <button type="button" disabled={!!saving} onClick={() => savePhotos(photos, name, setSaving)} className="text-xs font-semibold text-sky-500 hover:underline cursor-pointer disabled:opacity-50">{saving || `📁 Download all ${photos.length} to a folder`}</button>
        </div>
      )}
      {view >= 0 && photos[view] && (
        <div className="fixed inset-0 z-[90] bg-black/90 flex items-center justify-center" onClick={() => setView(-1)}>
          <img src={photos[view]} alt="" className="max-w-[92vw] max-h-[86vh] rounded-xl" onClick={(e) => e.stopPropagation()} />
          <p className="absolute top-4 left-1/2 -translate-x-1/2 text-white/80 text-sm font-semibold">{view + 1} / {photos.length}</p>
          <a href={photos[view]} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="absolute top-3 right-14 rounded-full bg-white/15 px-3 py-1.5 text-xs font-bold text-white">Open ↗</a>
          <button type="button" className="absolute top-3 right-4 text-white text-2xl cursor-pointer">×</button>
          {view > 0 && <button type="button" onClick={(e) => { e.stopPropagation(); setView(view - 1); }} className="absolute left-3 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full bg-white/15 text-white text-2xl cursor-pointer">‹</button>}
          {view < photos.length - 1 && <button type="button" onClick={(e) => { e.stopPropagation(); setView(view + 1); }} className="absolute right-3 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full bg-white/15 text-white text-2xl cursor-pointer">›</button>}
        </div>
      )}
      {err && <p className="text-xs font-bold text-rose-500">{err}</p>}
      <div className="flex gap-2">
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} placeholder={`Text ${name}…`} className="flex-1 rounded-lg border border-card-border bg-card px-3 py-2 text-sm text-primary resize-y" />
        <button onClick={send} disabled={sending || !text.trim() || !d?.phoneNumberId} className="self-end rounded-lg bg-sky-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-40 cursor-pointer">{sending ? 'Sending…' : 'Send'}</button>
      </div>
    </div>
  );
}

// Next 14 days of assessments as a 2-week calendar (starts today). Tap a name to open it in Jobber.
function AssessCalendar({ items }) {
  // Sun–Sat weeks: from this week's Sunday through the Saturday after 14 days out.
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const start = new Date(today); start.setDate(today.getDate() - today.getDay());
  const end = new Date(today); end.setDate(today.getDate() + 14 + (6 - new Date(today.getTime() + 14 * 864e5).getDay()));
  const days = []; for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) days.push(new Date(d));
  const isToday = (d) => d.getTime() === today.getTime();
  const key = (d) => new Date(d).toLocaleDateString('en-CA');
  const byDay = {};
  items.forEach((x) => { (byDay[key(x.assessmentAt)] ||= []).push(x); });
  const time = (iso) => { const d = new Date(iso); return d.getHours() || d.getMinutes() ? d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(':00', '').replace(' ', '').toLowerCase() : ''; };
  return (
    <div className="grid grid-cols-7 gap-1 mt-1 mb-2">
      {days.map((d, i) => {
        const list = (byDay[key(d)] || []).sort((a, b) => new Date(a.assessmentAt) - new Date(b.assessmentAt));
        const wknd = d.getDay() === 0 || d.getDay() === 6;
        return (
          <div key={i} className={`min-h-[84px] min-w-0 rounded-lg border p-1.5 ${isToday(d) ? 'border-brand' : 'border-card-border'} ${wknd ? 'bg-surface-alt/50' : ''} ${d < today ? 'opacity-40' : ''}`}>
            <p className={`text-[11px] font-bold ${isToday(d) ? 'text-brand' : 'text-muted'}`}>{d.toLocaleDateString('en-US', { weekday: 'short' })} {d.getDate()}</p>
            {list.map((x) => (
              <a key={x.id} href={x.url || undefined} target="_blank" rel="noopener noreferrer" title={`${x.client} · ${when(x.assessmentAt)}${x.title ? ` · ${x.title}` : ''}`}
                className="mt-0.5 block truncate rounded bg-emerald-500/15 px-1.5 py-0.5 text-xs font-semibold leading-tight text-emerald-800 dark:text-emerald-200 hover:bg-emerald-500/30">
                {time(x.assessmentAt) && <span className="opacity-70">{time(x.assessmentAt)} </span>}{String(x.client).split(' ')[0]}
              </a>
            ))}
          </div>
        );
      })}
    </div>
  );
}

// ChatGPT prompt to turn a client's photo into a realistic "after" (same photo, job done).
const DISPOSALS = [['woods', 'Blown into the woods on your property'], ['curb', 'Piled at the curb'], ['haul', 'Full removal & haul away']];
function cleanupPrompt(service, disposal) {
  const keep = 'Keep everything else exactly the same: same camera angle, framing, lighting, time of day, house, trees, cars, fences, sidewalk and driveway. Do not add, remove or move anything else. Photorealistic, like a real photo taken right after the job, not a render.';
  if (/bush|hedge|shrub/i.test(service)) {
    return `Edit this photo to show it right after a professional bush trimming. Trim every bush and hedge into neat, clean, natural shapes with crisp edges, and remove the clippings so beds and lawn are clean. ${keep}`;
  }
  const pile = disposal === 'curb'
    ? 'Rake the leaves into one neat, tidy pile at the curb by the street, ready for city pickup.'
    : disposal === 'woods' ? 'Blow the leaves off the lawn into the wooded area at the edge of the property, with no piles left on the lawn.'
    : 'Remove the leaves completely from the property (hauled away), with no piles left.';
  return `Edit this photo to show it right after a professional leaf cleanup. Clear all the fallen leaves off the lawn, out of the flower beds, and off the driveway, walkways and patio, so the grass and beds look clean and the hard surfaces look freshly blown off. ${pile} Leave the leaves that are still on the trees. ${keep}`;
}

// Qualify one request: ask for photos, then send a rough price range (/range/:token). Lights use the lights estimate builder.
function QualifyModal({ req, qual, orgId, onClose, onSaved }) {
  const first = String(req.client || '').trim().split(/\s+/)[0];
  const guess = /leaf|leaves/i.test(`${req.title} ${req.need || ''}`) ? 'Leaf cleanup' : /bush|hedge|shrub/i.test(`${req.title} ${req.need || ''}`) ? 'Bush trimming' : 'Leaf cleanup';
  const [service, setService] = useState(qual?.service || guess);
  const [low, setLow] = useState(qual?.low || '');
  const [high, setHigh] = useState(qual?.high || '');
  const [note, setNote] = useState(qual?.note || '');
  const [disposal] = useState(qual?.disposal || 'haul');
  // Leaf cleanups: a price per way of handling the leaves; the client picks one on their page. Blank = not offered.
  const [opts, setOpts] = useState(() => Object.fromEntries(DISPOSALS.map(([k]) => {
    const o = (qual?.options || []).find((x) => x.k === k) || (!qual?.options && qual?.disposal === k && qual?.low ? { low: qual.low, high: qual.high } : null);
    return [k, { low: o?.low ? String(o.low) : '', high: o?.high ? String(o.high) : '' }];
  })));
  const isLeaf = /leaf/i.test(service);
  // Optional dates they can pick from, each with $ off (wait longer = better price).
  const [dates, setDates] = useState(() => { const d = (qual?.dates || []).map((x) => ({ date: x.date || '', label: x.label, off: x.off ? String(x.off) : '' })); while (d.length < 3) d.push({ label: '', off: '' }); return d; });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState('');
  const [saved, setSaved] = useState(qual?.stage === 'sent' ? qual : null);
  // Per-client page photos (optional): top photo, before, after. New picks are data URLs until saved;
  // saved ones load from /api/app-state?key=range-page&qimg=<token>&which=<k>. '' = removed.
  const [pics, setPics] = useState({});
  const [over, setOver] = useState('');
  const picUrl = (k) => (k in pics ? pics[k] : qual?.token && qual?.imgs?.[k] ? `/api/app-state?key=range-page&qimg=${encodeURIComponent(qual.token)}&which=${k}&v=${encodeURIComponent(qual.imgs[k])}` : '');
  const pickPic = async (k, file) => {
    if (!file || !file.type?.startsWith('image/')) return;
    try { setPics((m) => ({ ...m, [k]: '' })); const src = await toJpeg(await fileToDataUrl(file), 1600); setPics((m) => ({ ...m, [k]: src })); } catch (e) { setErr(e.message); }
  };
  const base = { requestId: req.id, client: req.client, phone: req.phone || '', street: req.street || '', title: req.title || '', requestCreatedAt: req.createdAt, ...(qual || {}), service, disposal };
  const openQuo = () => { if (req.phone) window.location.href = `openphone://message?number=${encodeURIComponent(`+1${String(req.phone).replace(/\D/g, '').slice(-10)}`)}`; };
  const copy = async (text, tag) => { try { await navigator.clipboard.writeText(text); setCopied(tag); } catch { setErr('Could not copy. Select the text and copy it.'); } };
  const askPhotos = async () => {
    setBusy(true); setErr('');
    try {
      const v = await saveQual({ ...base, stage: 'photos', photosAskedAt: new Date().toISOString() }, orgId);
      await copy(photosText(first, service), 'photos'); onSaved(v); openQuo();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const sendRange = async () => {
    let lo = Math.round(Number(low)); let hi = Math.round(Number(high));
    let options = null;
    if (isLeaf) {
      options = DISPOSALS.map(([k]) => ({ k, low: Math.round(Number(opts[k].low)), high: Math.round(Number(opts[k].high)) })).filter((o) => o.low > 0 || o.high > 0);
      if (!options.length || options.some((o) => !(o.low > 0 && o.high >= o.low))) { setErr('Fill in a low and high for each option you offer (high ≥ low).'); return; }
      lo = Math.min(...options.map((o) => o.low)); hi = Math.max(...options.map((o) => o.high));
    } else if (!(lo > 0 && hi >= lo)) { setErr('Enter a low and high price (high ≥ low).'); return; }
    setBusy(true); setErr('');
    try {
      const tk = qual?.token || newToken();
      // Photos first (own app_state rows so the lead list stays light), then the record with their stamps.
      const imgs = { ...(qual?.imgs || {}) };
      for (const [k, src] of Object.entries(pics)) {
        if (src) {
          const { error } = await supabase.from('app_state').upsert({ key: `range-img:${tk}:${k}`, value: { src }, ...(orgId ? { org_id: orgId } : {}) }, { onConflict: 'key' });
          if (error) throw new Error(`Could not save the ${k} photo: ${error.message}`);
          imgs[k] = String(Date.now());
        } else delete imgs[k];
      }
      const dateList = dates.filter((d) => d.label.trim()).map((d) => ({ date: d.date || '', label: d.label.trim().slice(0, 60), off: Math.max(0, Math.round(Number(d.off) || 0)) }));
      const v = await saveQual({ ...base, stage: 'sent', low: lo, high: hi, options, dates: dateList, ...(options?.length === 1 ? { disposal: options[0].k } : {}), note: note.trim(), token: tk, imgs, sentAt: qual?.sentAt || new Date().toISOString(), answer: qual?.answer?.by === 'client' ? qual.answer : null }, orgId);
      setPics({});
      setSaved(v); onSaved(v);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const inp = 'w-full rounded-lg border border-card-border bg-surface-alt px-3 py-2 text-sm text-primary';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl bg-card border border-card-border p-5 space-y-4 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-2">
          <div><p className="text-lg font-black text-primary">Qualify {req.client}</p><p className="text-xs text-muted">{req.title || req.need || ''}{req.street ? ` · ${req.street}` : ''}</p></div>
          <button onClick={onClose} className="p-1 text-muted hover:text-primary cursor-pointer"><X size={18} /></button>
        </div>
        <label className="block text-xs font-bold text-muted">Service
          <select value={service} onChange={(e) => setService(e.target.value)} className={`${inp} mt-1`}>{QUAL_SERVICES.map((x) => <option key={x}>{x}</option>)}</select>
        </label>
        <div className="rounded-xl border border-card-border p-3 space-y-2">
          <p className="text-sm font-black text-primary">1 · Ask for photos</p>
          <p className="text-xs text-muted">Copies this text and opens Quo. Paste + send.</p>
          <p className="text-xs rounded-lg bg-surface-alt p-2 text-primary">{photosText(first, service)}</p>
          <button disabled={busy} onClick={askPhotos} className="w-full rounded-lg bg-surface-alt border border-card-border px-3 py-2 text-sm font-bold text-primary hover:brightness-110 cursor-pointer disabled:opacity-50">{copied === 'photos' ? '✓ Copied · marked waiting on photos' : qual?.stage === 'photos' ? 'Ask again (copy text)' : 'Copy text + mark waiting on photos'}</button>
        </div>
        <div className="rounded-xl border border-card-border p-3 space-y-2">
          <p className="text-sm font-black text-primary">2 · Send their price range</p>
          {isLeaf ? (
            <div className="space-y-2">
              <p className="text-xs text-muted">Fill in each option you'll offer. They pick one on their page.</p>
              {DISPOSALS.map(([k, label]) => (
                <div key={k}>
                  <p className="text-xs font-bold text-primary">{label}</p>
                  <div className="flex gap-2 mt-1">
                    <input inputMode="numeric" value={opts[k].low} onChange={(e) => setOpts((o) => ({ ...o, [k]: { ...o[k], low: e.target.value.replace(/[^\d]/g, '') } }))} className={inp} placeholder="Low $" />
                    <input inputMode="numeric" value={opts[k].high} onChange={(e) => setOpts((o) => ({ ...o, [k]: { ...o[k], high: e.target.value.replace(/[^\d]/g, '') } }))} className={inp} placeholder="High $" />
                  </div>
                </div>
              ))}
            </div>
          ) : (
          <div className="flex gap-2">
            <label className="flex-1 text-xs font-bold text-muted">Low $<input inputMode="numeric" value={low} onChange={(e) => setLow(e.target.value.replace(/[^\d]/g, ''))} className={`${inp} mt-1`} placeholder="250" /></label>
            <label className="flex-1 text-xs font-bold text-muted">High $<input inputMode="numeric" value={high} onChange={(e) => setHigh(e.target.value.replace(/[^\d]/g, ''))} className={`${inp} mt-1`} placeholder="400" /></label>
          </div>
          )}
          <div className="space-y-1.5">
            <p className="text-xs font-bold text-primary">Dates they can pick (optional)</p>
            <p className="text-xs text-muted">Pick a day, then how much off if they choose it. Blank $ = full price.</p>
            {dates.map((d, i) => (
              <div key={i} className="flex gap-2">
                <input type="date" value={d.date || ''} onChange={(e) => { const v = e.target.value; setDates((x) => x.map((y, j) => (j === i ? { ...y, date: v, label: v ? new Date(`${v}T12:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : '' } : y))); }} className="flex-1 min-w-0 rounded-lg border border-card-border bg-surface-alt px-3 py-2 text-sm text-primary [color-scheme:dark]" />
                <input inputMode="numeric" value={d.off} onChange={(e) => setDates((x) => x.map((y, j) => (j === i ? { ...y, off: e.target.value.replace(/[^\d]/g, '') } : y)))} className="w-20 shrink-0 rounded-lg border border-card-border bg-surface-alt px-3 py-2 text-sm text-primary" placeholder="$ off" />
                <div className="flex flex-col shrink-0">
                  {[[-1, '▲'], [1, '▼']].map(([dir, ch]) => (
                    <button key={dir} type="button" disabled={i + dir < 0 || i + dir >= dates.length} onClick={() => setDates((x) => { const y = [...x]; [y[i], y[i + dir]] = [y[i + dir], y[i]]; return y; })} className="px-1.5 text-[10px] leading-4 text-muted hover:text-primary disabled:opacity-25 cursor-pointer" aria-label={dir < 0 ? 'Move up' : 'Move down'}>{ch}</button>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <div>
            <p className="text-xs font-bold text-muted">Photos on their page (optional · drag in or click)</p>
            <div className="grid grid-cols-3 gap-2 mt-1">
              {[['top', 'Top photo'], ['before', 'Before'], ['after', 'After']].map(([k, label]) => {
                const url = picUrl(k);
                return (
                  <div key={k} className="space-y-1">
                    <label onDragOver={(e) => { e.preventDefault(); setOver(k); }} onDragLeave={() => setOver('')} onDrop={(e) => { e.preventDefault(); setOver(''); pickPic(k, [...(e.dataTransfer?.files || [])].find((f) => f.type.startsWith('image/') || /\.hei[cf]$/i.test(f.name))); }}
                      className={`block aspect-[4/3] rounded-lg overflow-hidden cursor-pointer border-2 ${over === k ? 'border-brand bg-surface-alt' : url ? 'border-transparent' : 'border-dashed border-card-border bg-surface-alt'}`}>
                      {url ? <img src={url} alt="" className="w-full h-full object-cover" /> : <span className="h-full flex items-center justify-center text-center px-1 text-[11px] text-muted">{label}<br />drop here</span>}
                      <input type="file" accept="image/*" className="hidden" onChange={(e) => pickPic(k, e.target.files?.[0])} />
                    </label>
                    <p className="flex justify-between text-[11px]"><span className="font-bold text-primary">{label}</span>{url && <button onClick={() => setPics((m) => ({ ...m, [k]: '' }))} className="text-muted hover:text-rose-500 cursor-pointer">Remove</button>}</p>
                  </div>
                );
              })}
            </div>
            <p className="text-[11px] text-muted mt-1">Empty boxes use your Page template photos. Before + After both needed for the slider.</p>
            <div className="mt-2 rounded-lg bg-surface-alt p-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-bold text-primary">ChatGPT prompt: make the After from their photo</p>
                <button onClick={() => copy(cleanupPrompt(service, isLeaf ? (DISPOSALS.find(([k]) => opts[k].low)?.[0] || 'haul') : disposal), 'prompt')} className="inline-flex items-center gap-1 text-[11px] font-bold text-sky-600 dark:text-sky-400 cursor-pointer"><Copy size={11} />{copied === 'prompt' ? 'Copied ✓' : 'Copy prompt'}</button>
              </div>
              <p className="text-[11px] text-muted mt-0.5">Paste it in ChatGPT with their photo, then drag the result into After.</p>
            </div>
          </div>
          <label className="block text-xs font-bold text-muted">Note on their page (optional)<textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} className={`${inp} mt-1`} placeholder="e.g. Includes front + back yard and beds, hauled away." /></label>
          <button disabled={busy} onClick={sendRange} className="w-full rounded-lg bg-brand px-3 py-2 text-sm font-black text-white hover:brightness-110 cursor-pointer disabled:opacity-50">{saved ? 'Save range' : 'Make their range page'}</button>
          {saved?.token && (
            <div className="space-y-2 pt-1">
              <p className="text-xs rounded-lg bg-surface-alt p-2 text-primary whitespace-pre-line">{rangeText(first, saved.service, saved.token)}</p>
              <div className="flex gap-2">
                <button onClick={async () => { await copy(rangeText(first, saved.service, saved.token), 'range'); openQuo(); }} className="flex-1 inline-flex items-center justify-center gap-1 rounded-lg bg-surface-alt border border-card-border px-3 py-2 text-sm font-bold text-primary cursor-pointer"><Copy size={14} />{copied === 'range' ? 'Copied ✓' : 'Copy text + open Quo'}</button>
                <a href={window.location.hostname === 'localhost' ? `/range/${saved.token}?me=1` : `${rangeUrl(saved.token)}?me=1`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-lg border border-card-border px-3 py-2 text-sm font-bold text-muted hover:text-primary"><ExternalLink size={14} />Preview</a>
              </div>
            </div>
          )}
        </div>
        {err && <p className="text-sm font-bold text-rose-500">{err}</p>}
      </div>
    </div>
  );
}

export default function LeadsStep() {
  const { session, orgId } = useAuth();
  const token = session?.access_token || '';
  // Qualifications (qual:<requestId>) + lights estimates (le-meta, matched by phone).
  const [quals, setQuals] = useState({});
  const [lightsEst, setLightsEst] = useState([]);
  const [qualifying, setQualifying] = useState(null);
  const loadQuals = useCallback(() => {
    listQuals().then(setQuals).catch(() => {});
    listEstimates().then(setLightsEst).catch(() => {});
  }, []);
  useEffect(() => { loadQuals(); }, [loadQuals]);
  const setAnswer = async (q, a) => {
    const v = await saveQual({ ...q, answer: a ? { a, at: new Date().toISOString(), by: 'jude' } : null }, orgId).catch(() => null);
    if (v) setQuals((m) => ({ ...m, [q.requestId]: v }));
  };
  const [chatOpen, setChatOpen] = useState('');
  const [state, setState] = useState(() => {
    try { const c = JSON.parse(localStorage.getItem(CACHE) || 'null'); if (c) return { ...c, loading: true, error: null }; } catch { /* ignore */ }
    return { requests: [], quotes: [], loading: true, error: null };
  });

  const load = useCallback(async (refresh) => {
    if (!token) return;
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const r = await fetch(`/api/jobber-data?action=leads${refresh ? '&refresh=1' : ''}`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
      setState({ requests: d.requests || [], quotes: d.quotes || [], loading: false, error: null });
      try { localStorage.setItem(CACHE, JSON.stringify({ requests: d.requests || [], quotes: d.quotes || [] })); } catch { /* full */ }
    } catch (e) { setState((s) => ({ ...s, loading: false, error: e.message })); }
  }, [token]);
  useEffect(() => { load(false); }, [load]);

  // Your Quo texts + calls, to see who you've reached out to (matched by phone number).
  const [quo, setQuo] = useState(() => { try { return JSON.parse(localStorage.getItem('hub-leads-quo') || 'null') || []; } catch { return []; } });
  const leadPhones = state.requests.filter((r) => r.status === 'new' && r.phone).map((r) => r.phone).join(',');
  useEffect(() => {
    if (!token || !leadPhones) return;
    fetch('/api/quo?action=contacts', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ phones: leadPhones.split(',') }) })
      .then((r) => r.json()).then((d) => {
        if (!d.results) return;
        setQuo(d.results);
        try { localStorage.setItem('hub-leads-quo', JSON.stringify(d.results)); } catch { /* full */ }
      }).catch(() => {});
  }, [token, leadPhones]);
  const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
  // Since the request came in: did you text/call them, and did they answer?
  const contactOf = (r) => {
    const th = quo.find((t) => last10(t.phone) && last10(t.phone) === last10(r.phone));
    const since = new Date(r.createdAt).getTime() - 864e5;
    const msgs = (th?.messages || []).filter((m) => new Date(m.at).getTime() >= since);
    const mine = msgs.filter((m) => m.dir === 'outgoing');
    if (!mine.length) return { state: 'none' };
    const last = msgs[msgs.length - 1];
    const lastMine = mine[mine.length - 1];
    if (last.dir === 'incoming') return { state: 'replied', tries: mine.length, days: daysAgo(last.at) };
    const unanswered = msgs.filter((m) => m.dir === 'outgoing' && !msgs.some((x) => x.dir === 'incoming' && new Date(x.at) > new Date(m.at)));
    // Different days you reached out with no answer: the "not committed" signal.
    const dayCount = new Set(unanswered.map((m) => new Date(m.at).toLocaleDateString('en-CA'))).size;
    const calls = unanswered.filter((m) => m.call).length;
    return { state: 'noreply', tries: unanswered.length, calls, texts: unanswered.length - calls, dayCount, days: daysAgo(lastMine.at), lastAt: lastMine.at };
  };

  // Let go: archives the request in Jobber (Undo unarchives it). Hidden here right away.
  const [gone, setGone] = useState({});
  const [undo, setUndo] = useState(null);
  const archive = (x, back) => fetch('/api/jobber-data?action=lead-archive', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ requestId: x.id, undo: back }) })
    .then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`); });
  const doLetGo = (x) => {
    setGone((g) => ({ ...g, [x.id]: true }));
    setUndo(x);
    archive(x, false).catch((e) => {
      setGone((g) => { const n = { ...g }; delete n[x.id]; return n; });
      setUndo(null);
      setState((s) => ({ ...s, error: `Couldn't archive ${x.client} in Jobber: ${e.message}` }));
    });
  };
  const undoLetGo = () => {
    const x = undo;
    if (!x) return;
    setUndo(null);
    archive(x, true).then(() => {
      setGone((g) => { const n = { ...g }; delete n[x.id]; return n; });
      load(true);
    }).catch((e) => setState((s) => ({ ...s, error: `Couldn't unarchive ${x.client} in Jobber: ${e.message}` })));
  };
  const isToday = (iso) => iso && new Date(iso).toDateString() === new Date().toDateString();

  const reqs = state.requests.filter((r) => !gone[r.id]);
  const p10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
  // A request's qualification: our own range (qual:<id>) or a lights estimate sent to the same phone.
  const qualOf = (r) => {
    if (quals[r.id]) return quals[r.id];
    const e = r.phone && lightsEst.find((x) => p10(x.phone) === p10(r.phone) && new Date(x.createdAt) >= new Date(r.createdAt) - 7 * 864e5);
    if (!e) return null;
    return { lights: true, requestId: r.id, service: 'Christmas lights', stage: 'sent', low: e.low, high: e.high, sentAt: e.createdAt, views: e.views, answer: e.said ? { a: 'yes', at: e.said.at } : e.declined ? { a: 'no' } : null };
  };
  const overdue = reqs.filter((r) => r.status === 'overdue').sort((a, b) => new Date(a.assessmentAt) - new Date(b.assessmentAt));
  // Only requests with an actual assessment date count as "scheduled". No date yet = still working on them,
  // so they go in the contact groups (haven't reached out / replied / no reply) like a new request.
  const in14d = Date.now() + 14 * 86400000; // only show the next 14 days of assessments
  const scheduled = reqs.filter((r) => r.assessmentAt && !r.assessed && r.status !== 'overdue' && r.status !== 'new' && new Date(r.assessmentAt).getTime() > Date.now() && new Date(r.assessmentAt).getTime() <= in14d)
    .sort((a, b) => new Date(a.assessmentAt) - new Date(b.assessmentAt));
  const toContact = reqs.filter((r) => r.status === 'new' || (r.status !== 'overdue' && !r.assessed && !r.assessmentAt && ['today', 'upcoming', 'unscheduled'].includes(r.status)))
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)); // longest waiting first
  const changes = state.quotes.filter((q) => q.status === 'changes_requested');
  const out = state.quotes.filter((q) => q.status === 'awaiting_response').sort((a, b) => new Date(a.sentAt) - new Date(b.sentAt));

  // Needs a quote: assessment done (or marked complete in Jobber), not turned into a quote yet.
  // Also: assessment time already passed (even if not marked done in Jobber) — you went, now quote it.
  const needQuote = reqs.filter((r) => r.assessed || r.status === 'assessment_completed' || (r.assessmentAt && new Date(r.assessmentAt).getTime() <= Date.now()))
    .sort((a, b) => new Date(a.assessmentAt || a.createdAt) - new Date(b.assessmentAt || b.createdAt));
  // Same client already has another request with an assessment booked = the newer one is the real one.
  const booked = new Set(reqs.filter((r) => r.assessmentAt).map((r) => r.client));
  const openReqs = toContact.filter((r) => !needQuote.some((n) => n.id === r.id) && !(booked.has(r.client) && !r.assessmentAt));
  // In qualification = taken out of Requests. Qualified (said yes) with nothing booked yet → Needs a quote.
  const inQual = openReqs.filter((r) => qualOf(r)).map((r) => ({ ...r, qual: qualOf(r) }));
  const withContact = openReqs.filter((r) => !qualOf(r)).map((r) => ({ ...r, contact: contactOf(r) }));
  const qPhotos = inQual.filter((r) => r.qual.stage === 'photos' && !r.qual.answer);
  const qSent = inQual.filter((r) => r.qual.stage === 'sent' && !r.qual.answer).sort((a, b) => new Date(a.qual.sentAt) - new Date(b.qual.sentAt));
  const qYes = inQual.filter((r) => r.qual.answer?.a === 'yes');
  const qNo = inQual.filter((r) => r.qual.answer && r.qual.answer.a !== 'yes');
  const range = (q) => `$${Math.round(q.low).toLocaleString()}–$${Math.round(q.high).toLocaleString()}`;
  const seen = (q) => (q.views?.count ? `opened ${q.views.count}×` : 'not opened yet');
  const reqItem = (r) => ({ ...r, kind: 'req', line: '', age: daysAgo(r.createdAt), ageLabel: 'waiting' });
  const groups0 = [
    { key: 'reach', title: 'Requests', hint: 'new requests + people who replied. Call or text them.', tone: 'red',
      items: [...withContact.filter((r) => r.contact.state === 'replied'), ...withContact.filter((r) => r.contact.state === 'none')].map(reqItem) },
    { key: 'qphotos', title: 'Qualify', hint: 'waiting on photos. Got them? Tap $ Price it.', tone: 'amber',
      items: qPhotos.map((r) => ({ ...r, kind: 'req', line: `Asked ${daysAgo(r.qual.photosAskedAt) ? `${daysAgo(r.qual.photosAskedAt)}d ago` : 'today'} · ${r.qual.service}`, age: daysAgo(r.qual.photosAskedAt), ageLabel: daysAgo(r.qual.photosAskedAt) >= 1 ? 'follow up for photos' : 'since asked' })) },
    { key: 'qno', title: 'Not qualified', hint: 'said it\'s more than expected or not now', tone: 'muted',
      items: qNo.map((r) => ({ ...r, kind: 'req', dim: true, line: `${range(r.qual)} · ${r.qual.answer.a === 'high' ? 'more than expected' : 'not right now'}${r.qual.answer.by === 'jude' ? ' (you marked)' : ''}`, age: null })) },
    { key: 'quote', title: 'Needs a quote', hint: 'qualified or assessed. Book the assessment or build the quote.', tone: 'amber',
      items: [...qYes.map((r) => ({ ...r, kind: 'req', line: `✅ Qualified · ${range(r.qual)} · ${r.qual.service}`, age: daysAgo(r.qual.answer.at), ageLabel: 'since they said yes' })), ...needQuote.map((r) => ({ ...r, kind: 'req', line: r.assessmentAt ? `Assessment ${when(r.assessmentAt)}${r.assessed || r.status === 'assessment_completed' ? '' : ' · not marked done in Jobber'}` : 'Assessed', age: daysAgo(r.assessmentAt || r.createdAt), ageLabel: 'since assessment' }))] },
    { key: 'assess', byDate: true, title: 'Assessments', hint: 'next 2 weeks. Once the time passes they move to Needs a quote.', tone: 'green',
      items: [...new Map([...needQuote.filter((r) => r.assessmentAt), ...scheduled].map((r) => [r.id, r])).values()].map((r) => ({ ...r, kind: 'req', line: when(r.assessmentAt), age: null })) },
    { key: 'contact-noreply', title: 'Waiting on them', hint: 'you reached out, no answer yet. Try again or let go.', tone: 'blue',
      items: withContact.filter((r) => r.contact.state === 'noreply').map(reqItem) },
    { key: 'qsent', title: 'Follow ups · price ranges', hint: 'range sent, waiting on their yes/no. Follow up after 2 days.', tone: 'blue',
      items: qSent.map((r) => ({ ...r, kind: 'req', line: `${r.qual.lights ? '🎄 ' : ''}${range(r.qual)} · ${seen(r.qual)}`, age: daysAgo(r.qual.sentAt), ageLabel: daysAgo(r.qual.sentAt) >= 2 ? 'since sent · follow up' : 'since sent' })) },
    { kind: 'quote', key: 'send', title: 'Quote changes requested', hint: 'they asked for changes, update + resend', tone: 'amber',
      items: changes.map((q) => ({ ...q, kind: 'quote', line: 'They asked for changes', age: daysAgo(q.sentAt || q.createdAt), ageLabel: '' })) },
    { kind: 'quote', key: 'out', title: 'Follow ups', hint: 'quote sent, waiting on a yes. Follow up after 3 days.', tone: 'blue', items: out.map((q) => ({ ...q, kind: 'quote', age: daysAgo(q.sentAt), ageLabel: 'since sent' })) },
  ];
  // Already tried today with no reply: nothing to do until tomorrow — sink to the bottom.
  const noreply = groups0.find((g) => g.key === 'contact-noreply');
  const triedToday = noreply.items.filter((x) => isToday(x.contact.lastAt));
  noreply.items = [...noreply.items.filter((x) => !isToday(x.contact.lastAt)), ...triedToday.map((x) => ({ ...x, dim: true }))];
  const groups = groups0;
  const toDo = groups.filter((g) => ['reach', 'quote', 'contact-noreply', 'send', 'qphotos'].includes(g.key)).reduce((n, g) => n + g.items.length, 0) - triedToday.length;
  // Qualification rate: of ranges answered, how many said yes. (Sold rate comes next.)
  const allQ = [...Object.values(quals).filter((q) => q.stage === 'sent'), ...lightsEst.map((e) => ({ answer: e.said ? { a: 'yes' } : e.declined ? { a: 'no' } : null }))];
  const answered = allQ.filter((q) => q.answer);
  const qRate = answered.length ? Math.round(answered.filter((q) => q.answer.a === 'yes').length / answered.length * 100) : null;
  const toneCls = { red: 'text-red-600 dark:text-red-400', amber: 'text-amber-600 dark:text-amber-400', green: 'text-emerald-700 dark:text-emerald-300', blue: 'text-sky-700 dark:text-sky-300', muted: 'text-muted' };

  return (
    <section className="border-y border-card-border bg-card">
      <div className="flex items-center justify-between gap-2 px-4 pt-2">
        <span className={`text-sm font-black ${toDo ? 'text-primary' : 'text-emerald-700 dark:text-emerald-300'}`}>{state.loading && !reqs.length ? '' : toDo ? `${toDo} to do` : 'All caught up ✓'}{triedToday.length > 0 && <span className="ml-2 text-xs font-semibold text-muted">+ {triedToday.length} tried today</span>}{allQ.length > 0 && <span className="ml-3 text-xs font-semibold text-muted">· {allQ.length} ranges sent{qRate != null ? ` · ${qRate}% qualified (${answered.length} answered)` : ''}</span>}</span>
        <button onClick={() => load(true)} disabled={state.loading} title="Refresh from Jobber" className="p-1.5 rounded-lg text-muted hover:text-primary cursor-pointer disabled:opacity-50">
          <RefreshCw size={14} className={state.loading ? 'animate-spin' : ''} />
        </button>
      </div>
      {undo && (
        <div className="mx-4 mt-2 flex items-center justify-between gap-2 rounded-lg bg-surface-alt px-3 py-2 text-sm">
          <span>Archived <b>{undo.client}</b> in Jobber</span>
          <button onClick={undoLetGo} className="font-bold text-brand underline cursor-pointer">Undo</button>
        </div>
      )}
      {state.error && <p className="px-4 py-2 text-sm font-bold text-rose-500">{state.error}</p>}
      {qualifying && <QualifyModal req={qualifying} qual={quals[qualifying.id]} orgId={orgId} onClose={() => setQualifying(null)} onSaved={(v) => setQuals((m) => ({ ...m, [v.requestId]: v }))} />}
      <div className="px-4 py-3 grid gap-x-6 lg:grid-cols-2 2xl:grid-cols-4">
        {[['reach', 'contact-noreply'], ['qphotos', 'qno'], ['quote'], ['qsent', 'send', 'out'], ['assess']].map((keys) => keys.map((k) => groups.find((g) => g.key === k))).map((col, ci) => (
          <div key={ci} className={`min-w-0 ${ci === 4 ? 'lg:col-span-2 2xl:col-span-4' : ''}`}>
            {col.filter((g) => g && !g.hidden && (g.items.length || ['reach', 'qphotos', 'quote', 'out'].includes(g.key))).map((g) => (
              <div key={g.key} className={`mb-6 min-w-0 ${g.dim ? 'opacity-60' : ''}`}>
                <p className={`text-[11px] font-black uppercase tracking-[0.15em] ${toneCls[g.tone]}`}>{g.title}</p>
                {g.hint && <p className="text-[11px] text-muted mb-1">{g.hint}</p>}
                {g.key === 'assess' && <AssessCalendar items={g.items} />}
                <div className="divide-y divide-card-border">
                  {(g.key === 'assess' ? [] : g.byDate ? g.items : byService(g.items)).map((x) => {
                    const svc = serviceOf(`${x.title} ${x.need || ''}`);
                    const stale = g.key === 'out' && x.age >= 3;
                    const open = chatOpen === x.id;
                    return (
                      <Fragment key={x.id}>
                      <div onClick={(e) => { if (x.phone && !e.target.closest('a,button')) setChatOpen(open ? '' : x.id); }} className={`flex items-center gap-3 py-2 ${x.phone ? 'cursor-pointer hover:bg-surface-alt/60 rounded-lg' : ''} ${open ? 'bg-surface-alt/60 rounded-lg' : ''} ${x.dim && !open ? 'opacity-50' : ''}`} title={x.dim ? 'Tried today, nothing to do until tomorrow' : x.phone ? 'Tap to see your chat and reply' : undefined}>
                        <span className={`w-10 h-10 shrink-0 flex items-center justify-center text-3xl leading-none ${svc?.startsWith('🎄') ? 'rounded-full bg-[#B3121F]/10 ring-1 ring-[#B3121F]/30' : svc?.startsWith('💡') ? 'rounded-full bg-amber-400/15 ring-1 ring-amber-500/40' : ''}`} title={svc ? svc.split(' ').slice(1).join(' ') : 'Service not known yet'}>{svc ? svc.split(' ')[0] : '❔'}</span>
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-bold text-primary truncate">
                            {x.client}{x.kind === 'quote' && <span className="ml-1 font-semibold text-muted">#{x.number} · {money(x.total)}</span>}
                          </p>
                          <p className="text-xs text-muted truncate">
                            {x.line || x.need || x.title || <span className="italic">No details, check Jobber</span>}
                          </p>
                          {x.kind === 'req' && x.contact && (() => {
                            const h = Math.floor((Date.now() - new Date(x.createdAt)) / 36e5);
                            const old = h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
                            const last = x.contact.days === 0 ? 'today' : `${x.contact.days}d ago`;
                            const c = x.contact;
                            return (
                              <p className="mt-0.5 text-xs">
                                {c.state === 'none' && <span className="font-black text-red-600 dark:text-red-400">Not contacted · waiting {old}</span>}
                                {c.state === 'noreply' && <><span className="font-black text-primary">{c.tries} {c.tries === 1 ? 'try' : 'tries'}</span><span className="text-muted"> · {c.dayCount} {c.dayCount === 1 ? 'day' : 'days'} · last {last} · requested {old} ago</span></>}
                                {c.state === 'replied' && <span className="font-black text-amber-600 dark:text-amber-400">They replied {last}</span>}
                              </p>
                            );
                          })()}
                          {x.age != null && !(x.kind === 'req' && x.contact) && (
                            <p className={`text-[11px] font-bold ${x.age >= 3 || stale ? 'text-amber-600 dark:text-amber-400' : 'text-muted'}`}>
                              {x.age === 0 ? 'today' : `${x.age}d`} {x.ageLabel}{stale ? ' · follow up' : ''}
                            </p>
                          )}
                        </div>
                        {x.phone && <a href={`openphone://message?number=${encodeURIComponent(`+1${last10(x.phone)}`)}`} title={`Text ${x.phone} in Quo`} className="shrink-0 p-1.5 rounded-lg text-muted hover:text-primary hover:bg-surface-alt"><MessageSquare size={14} /></a>}
                        {x.kind === 'req' && x.contact?.state === 'noreply' && (
                          <button onClick={() => doLetGo(x)} title="Let go: archive this request in Jobber" className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-bold text-muted hover:text-red-600 hover:bg-surface-alt cursor-pointer"><X size={12} />Let go</button>
                        )}
                        {x.kind === 'req' && /^(🎄|💡)/.test(svc || '') && <a href={`/lights-estimate?client=${encodeURIComponent(x.client)}&phone=${encodeURIComponent(x.phone || '')}`} title="Make a price-range page for them" className="shrink-0 rounded-lg px-2 py-1 text-xs font-bold text-white bg-[#B3121F] hover:brightness-110">$ Range</a>}
                        {(g.key === 'reach' || g.key === 'contact-noreply') && !/^(🎄|💡)/.test(svc || '') && <button onClick={() => setQualifying(x)} title="Ask for photos + send a price range" className="shrink-0 rounded-lg px-2 py-1 text-xs font-bold text-white bg-brand hover:brightness-110 cursor-pointer">Qualify</button>}
                        {g.key === 'qphotos' && <button onClick={() => setQualifying(x)} title="Got their photos: enter the range" className="shrink-0 rounded-lg px-2 py-1 text-xs font-bold text-white bg-brand hover:brightness-110 cursor-pointer">$ Price it</button>}
                        {g.key === 'qsent' && !x.qual.lights && <>
                          <button onClick={() => setQualifying(x)} title="Edit range / copy the text again" className="shrink-0 rounded-lg px-2 py-1 text-xs font-bold text-muted hover:text-primary hover:bg-surface-alt cursor-pointer">Edit</button>
                          <button onClick={() => setAnswer(x.qual, 'yes')} title="They said yes (mark qualified)" className="shrink-0 p-1.5 rounded-lg text-emerald-600 hover:bg-surface-alt cursor-pointer"><Check size={14} /></button>
                          <button onClick={() => setAnswer(x.qual, 'no')} title="Not qualified" className="shrink-0 p-1.5 rounded-lg text-muted hover:text-red-600 hover:bg-surface-alt cursor-pointer"><X size={14} /></button>
                        </>}
                        {g.key === 'qno' && !x.qual.lights && <button onClick={() => setAnswer(x.qual, null)} title="Undo: back to waiting on their answer" className="shrink-0 rounded-lg px-2 py-1 text-xs font-bold text-muted hover:text-primary hover:bg-surface-alt cursor-pointer">Undo</button>}
                        {x.url && <a href={x.url} target="_blank" rel="noopener noreferrer" title="Open in Jobber" className="shrink-0 p-1.5 rounded-lg text-muted hover:text-primary hover:bg-surface-alt"><ExternalLink size={14} /></a>}
                      </div>
                      {open && <LeadChat phone={x.phone} name={String(x.client || '').split(' ')[0] || 'them'} token={token} />}
                      </Fragment>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ))}
        {!state.loading && groups.every((g) => !g.items.length) && <p className="text-sm text-muted">No open leads.</p>}
      </div>
    </section>
  );
}
