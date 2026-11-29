import { useEffect, useState } from 'react';
import { Plus, Trash2, ExternalLink, Camera, ArrowLeft, Copy, Download } from 'lucide-react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { QUAL_SERVICES } from '../lib/qualify';
import { toJpeg, fileToDataUrl } from '../lib/lightsEstimate';

// Page templates: what each service's price-range page (/range/:token) says.
// Saved in app_state range-templates = { [service]: template }; photo in range-tpl-img:<slug> = { src }.
const SERVICES = QUAL_SERVICES.filter((s) => s !== 'Other');
const slug = (svc) => String(svc || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
// ChatGPT prompts: upload the BEFORE photo, paste this, get the AFTER photo.
const AFTER_PROMPTS = {
  'Leaf cleanup': 'Edit this photo to show the same yard right after a professional leaf cleanup. Keep everything else exactly the same: the house, trees, camera angle, lighting, season, and time of day. Remove all fallen leaves from the lawn, beds, driveway, and walkways. The grass should look like the same grass, just uncovered and freshly blown clean: not greener, not taller, not re-sodded. Bed edges are visible again. Trees keep their current leaves and branches. Photorealistic, like a phone photo, no added objects or people.',
  'Bush trimming': 'Edit this photo to show the same shrubs right after professional trimming. Keep everything else exactly the same: the house, camera angle, lighting, and season. Trim each bush to a clean, natural shape about 10–15% smaller, with tidy, even edges and no stray growth. Keep the same plants and same leaf color, and don\'t add or remove any plants. Photorealistic, like a phone photo, no added objects or people.',
  Cleanup: 'Edit this photo to show the same yard right after a professional yard cleanup. Keep everything else exactly the same: the house, trees, camera angle, lighting, and season. Remove debris, sticks, weeds in the beds, and overgrowth along edges and fences. Beds are clean, with defined edges. Don\'t add new plants, mulch, sod, or decorations. Photorealistic, like a phone photo, no added objects or people.',
  Mowing: 'Edit this photo to show the same lawn right after a professional mow. Keep everything else exactly the same: the house, camera angle, lighting, and season. The grass is cut evenly to about 3.5 inches, with crisp edges along the driveway, sidewalk, and beds, light stripes, and clippings blown off the hard surfaces. Keep the same grass type and color, and don\'t make it greener or fix bare spots. Photorealistic, like a phone photo, no added objects or people.',
};
const BLANK = { included: [], disposal: false, sections: [], bottom: { title: '', text: '', linkText: '', linkUrl: '' } };

// Drop a photo from your computer onto this box (or tap the button under it).
function Drop({ onFile, children }) {
  const [over, setOver] = useState(false);
  return (
    <div
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); const f = [...(e.dataTransfer.files || [])].find((x) => x.type.startsWith('image/')); if (f) onFile(f); }}
      className={`relative rounded-lg ${over ? 'ring-4 ring-brand' : ''}`}
    >
      {children}
      {over && <div className="absolute inset-0 rounded-lg bg-black/60 flex items-center justify-center text-sm font-black text-white pointer-events-none">Drop photo here</div>}
    </div>
  );
}

export default function RangeTemplates() {
  const { orgId } = useAuth();
  const [all, setAll] = useState(null);
  const [defaults, setDefaults] = useState({});
  const [svc, setSvc] = useState(SERVICES[0]);
  const [t, setT] = useState(BLANK);
  const [dirty, setDirty] = useState(false);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all([
      supabase.from('app_state').select('value').eq('key', 'range-templates').maybeSingle().then((r) => r.data?.value || {}),
      fetch('/api/app-state?key=range-page&defaults=1').then((r) => r.json()).catch(() => ({})),
    ]).then(([saved, d]) => { setAll(saved); setDefaults(d); });
  }, []);
  useEffect(() => {
    if (!all) return;
    setT({ ...BLANK, ...(all[svc] || defaults[svc] || {}) });
    setDirty(false); setMsg('');
  }, [svc, all, defaults]);

  const edit = (patch) => { setT((x) => ({ ...x, ...patch })); setDirty(true); setMsg(''); };
  const save = async () => {
    setBusy(true); setMsg('');
    try {
      const next = { ...all, [svc]: { ...t, updatedAt: new Date().toISOString() } };
      const { error } = await supabase.from('app_state').upsert({ key: 'range-templates', value: next, ...(orgId ? { org_id: orgId } : {}) }, { onConflict: 'key' });
      if (error) throw error;
      setAll(next); setDirty(false); setMsg('Saved ✓ Every link for this service shows it now.');
    } catch (e) { setMsg(`Could not save: ${e.message}`); } finally { setBusy(false); }
  };
  const setPhoto = async (file) => {
    if (!file) return;
    setBusy(true); setMsg('');
    try {
      const src = await toJpeg(await fileToDataUrl(file), 1600, 0.82);
      const { error } = await supabase.from('app_state').upsert({ key: `range-tpl-img:${slug(svc)}`, value: { src }, ...(orgId ? { org_id: orgId } : {}) }, { onConflict: 'key' });
      if (error) throw error;
      edit({ hasPhoto: true, photoStamp: String(Date.now()), photoUrl: undefined });
      setMsg('Photo uploaded. Hit Save.');
    } catch (e) { setMsg(`Photo failed: ${e.message}`); } finally { setBusy(false); }
  };
  // Live preview: the real client page, rendered with what's in the editor right now.
  const [html, setHtml] = useState('');
  useEffect(() => {
    if (!all) return undefined;
    const id = setTimeout(() => {
      fetch('/api/app-state?key=range-page', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previewTpl: t, service: svc }) })
        .then((r) => r.text()).then(setHtml).catch(() => {});
    }, 300);
    return () => clearTimeout(id);
  }, [t, svc, all]);
  const setBA = async (which, file) => {
    if (!file) return;
    setBusy(true); setMsg('');
    try {
      const src = await toJpeg(await fileToDataUrl(file), 1400, 0.8);
      const { error } = await supabase.from('app_state').upsert({ key: `range-tpl-img:${slug(svc)}:${which}`, value: { src }, ...(orgId ? { org_id: orgId } : {}) }, { onConflict: 'key' });
      if (error) throw error;
      edit({ [which === 'before' ? 'hasBefore' : 'hasAfter']: true, baStamp: String(Date.now()) });
      setMsg(`${which === 'before' ? 'Before' : 'After'} photo uploaded. Hit Save.`);
    } catch (e) { setMsg(`Photo failed: ${e.message}`); } finally { setBusy(false); }
  };
  const baSrc = (w) => `/api/app-state?key=range-page&tplimg=${slug(svc)}&which=${w}&v=${t.baStamp || ''}`;
  const photoSrc = t.hasPhoto ? `/api/app-state?key=range-page&tplimg=${slug(svc)}&v=${t.photoStamp || ''}` : t.photoUrl || '';
  const inp = 'w-full rounded-lg border border-card-border bg-surface-alt px-3 py-2 text-sm text-primary';
  const lbl = 'block text-xs font-bold text-muted';
  const sec = t.sections || [];
  const setSec = (i, patch) => edit({ sections: sec.map((x, j) => (j === i ? { ...x, ...patch } : x)) });

  if (!all) return <p className="text-sm text-muted">Loading…</p>;
  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_420px] items-start">
    <div className="max-w-2xl space-y-4 min-w-0">
      <Link to="/work-leads" className="inline-flex items-center gap-1 text-sm font-bold text-muted hover:text-primary"><ArrowLeft size={14} />Work leads</Link>
      <div>
        <h1 className="text-2xl font-bold text-primary">Page templates</h1>
        <p className="text-sm text-muted">What clients see on their price-range page for each service. Their name, address, price, your note and the 3 buttons are added automatically.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {SERVICES.map((s) => (
          <button key={s} onClick={() => { if (!dirty || window.confirm('Leave without saving?')) setSvc(s); }} className={`rounded-lg px-3 py-1.5 text-sm font-bold cursor-pointer border ${svc === s ? 'border-brand bg-surface-alt text-primary' : 'border-card-border text-muted hover:text-primary'}`}>
            {s}{!all[s] && !defaults[s] ? ' · empty' : ''}
          </button>
        ))}
      </div>

      <div className="rounded-xl border border-card-border bg-card p-4 space-y-4">
        <div>
          <p className={lbl}>Top photo</p>
          <Drop onFile={setPhoto}>{photoSrc ? <img src={photoSrc} alt="" className="mt-1 w-full max-h-64 object-cover rounded-lg" /> : <div className="mt-1 w-full h-32 rounded-lg border border-dashed border-card-border flex items-center justify-center text-xs text-muted">Drag a photo here, or tap Add photo</div>}</Drop>
          <label className="mt-2 inline-flex items-center gap-1 rounded-lg border border-card-border px-3 py-1.5 text-sm font-bold text-primary cursor-pointer"><Camera size={14} />{photoSrc ? 'Change photo' : 'Add photo'}
            <input type="file" accept="image/*" className="hidden" onChange={(e) => setPhoto(e.target.files?.[0])} />
          </label>
        </div>

        <div>
          <p className={lbl}>Before &amp; after slider (needs both photos, same angle works best)</p>
          <div className="mt-1 grid grid-cols-2 gap-2">
            {['before', 'after'].map((w) => {
              const has = w === 'before' ? t.hasBefore : t.hasAfter;
              return (
                <div key={w} className="space-y-1">
                  <Drop onFile={(f) => setBA(w, f)}>{has ? <img src={baSrc(w)} alt="" className="w-full aspect-[4/3] object-cover rounded-lg" /> : <div className="w-full aspect-[4/3] rounded-lg border border-dashed border-card-border flex items-center justify-center text-xs text-muted text-center px-2">Drag {w} photo here</div>}</Drop>
                  <label className="inline-flex items-center gap-1 rounded-lg border border-card-border px-3 py-1.5 text-sm font-bold text-primary cursor-pointer"><Camera size={14} />{has ? `Change ${w}` : `Add ${w}`}
                    <input type="file" accept="image/*" className="hidden" onChange={(e) => setBA(w, e.target.files?.[0])} />
                  </label>
                  {has && <a href={baSrc(w)} download={`${slug(svc)}-${w}.jpg`} className="ml-2 inline-flex items-center gap-1 rounded-lg border border-card-border px-3 py-1.5 text-sm font-bold text-primary"><Download size={14} />Download</a>}
                </div>
              );
            })}
          </div>
          <div className="mt-2 rounded-lg border border-card-border p-3 space-y-2">
            <p className="text-xs font-bold text-muted">No after photo? Upload the before photo to ChatGPT, paste this prompt, then drag the result into After.</p>
            <textarea rows={4} value={t.afterPrompt ?? AFTER_PROMPTS[svc] ?? ''} onChange={(e) => edit({ afterPrompt: e.target.value })} className={inp} />
            <div className="flex flex-wrap items-center gap-2">
              <button onClick={async () => { try { await navigator.clipboard.writeText(t.afterPrompt ?? AFTER_PROMPTS[svc] ?? ''); setMsg('Prompt copied ✓'); } catch { setMsg('Could not copy. Select the text and copy it.'); } }} className="inline-flex items-center gap-1 rounded-lg bg-brand px-3 py-1.5 text-sm font-bold text-white cursor-pointer"><Copy size={14} />Copy prompt</button>
              <a href="https://chatgpt.com/" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-lg border border-card-border px-3 py-1.5 text-sm font-bold text-muted hover:text-primary"><ExternalLink size={14} />Open ChatGPT</a>
              {t.afterPrompt != null && AFTER_PROMPTS[svc] && <button onClick={() => edit({ afterPrompt: undefined })} className="text-xs font-bold text-muted hover:text-primary cursor-pointer">Reset prompt</button>}
            </div>
            <label className="flex items-center gap-2 text-sm text-primary"><input type="checkbox" checked={!!t.baMockup} onChange={(e) => edit({ baMockup: e.target.checked })} />The after photo is AI-made (label it &ldquo;Mockup&rdquo; on the page)</label>
          </div>
          {(t.hasBefore || t.hasAfter) && <button onClick={() => edit({ hasBefore: false, hasAfter: false })} className="mt-1 text-xs font-bold text-muted hover:text-red-600 cursor-pointer">Remove slider</button>}
        </div>

        <label className={lbl}>What&apos;s included (one per line)
          <textarea rows={4} value={(t.included || []).join('\n')} onChange={(e) => edit({ included: e.target.value.split('\n') })} className={`${inp} mt-1`} />
        </label>
        <label className="flex items-center gap-2 text-sm text-primary"><input type="checkbox" checked={!!t.disposal} onChange={(e) => edit({ disposal: e.target.checked })} />Add &ldquo;Everything hauled away&rdquo; / &ldquo;Piled at the curb&rdquo; (you pick per client)</label>

        <div className="space-y-3">
          <p className={lbl}>Google reviews. Once the Google key is set, pages show your 3 newest 5-star reviews automatically. These are the backup, or tick Pin to always use these.</p>
          <label className="flex items-center gap-2 text-sm text-primary"><input type="checkbox" checked={!!t.pinReviews} onChange={(e) => edit({ pinReviews: e.target.checked })} />Pin these reviews (don&apos;t swap in the newest Google ones)</label>
          {(t.reviews || []).map((r, i) => (
            <div key={i} className="rounded-lg border border-card-border p-3 space-y-2">
              <div className="flex gap-2">
                <input value={r.name} onChange={(e) => edit({ reviews: t.reviews.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} placeholder="Name (e.g. Sarah M.)" className={inp} />
                <button onClick={() => edit({ reviews: t.reviews.filter((_, j) => j !== i) })} title="Remove review" className="p-2 text-muted hover:text-red-600 cursor-pointer"><Trash2 size={16} /></button>
              </div>
              <textarea rows={3} value={r.text} onChange={(e) => edit({ reviews: t.reviews.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)) })} placeholder="What they wrote" className={inp} />
            </div>
          ))}
          <button onClick={() => edit({ reviews: [...(t.reviews || []), { name: '', text: '' }] })} className="inline-flex items-center gap-1 text-sm font-bold text-brand cursor-pointer"><Plus size={14} />Add review</button>
        </div>

        <div className="space-y-3">
          <p className={lbl}>Sections</p>
          {sec.map((x, i) => (
            <div key={i} className="rounded-lg border border-card-border p-3 space-y-2">
              <div className="flex gap-2">
                <input value={x.title} onChange={(e) => setSec(i, { title: e.target.value })} placeholder="Heading" className={inp} />
                <button onClick={() => edit({ sections: sec.filter((_, j) => j !== i) })} title="Remove section" className="p-2 text-muted hover:text-red-600 cursor-pointer"><Trash2 size={16} /></button>
              </div>
              <textarea rows={4} value={x.text} onChange={(e) => setSec(i, { text: e.target.value })} placeholder={'Text. Blank line = new paragraph.\nStart lines with 1. 2. 3. for numbered steps.'} className={inp} />
            </div>
          ))}
          <button onClick={() => edit({ sections: [...sec, { title: '', text: '' }] })} className="inline-flex items-center gap-1 text-sm font-bold text-brand cursor-pointer"><Plus size={14} />Add section</button>
        </div>

        <div className="space-y-2">
          <p className={lbl}>Bottom box (optional, e.g. a plan upsell)</p>
          <input value={t.bottom?.title || ''} onChange={(e) => edit({ bottom: { ...t.bottom, title: e.target.value } })} placeholder="Bold first line" className={inp} />
          <textarea rows={2} value={t.bottom?.text || ''} onChange={(e) => edit({ bottom: { ...t.bottom, text: e.target.value } })} placeholder="Text" className={inp} />
          <div className="flex gap-2">
            <input value={t.bottom?.linkText || ''} onChange={(e) => edit({ bottom: { ...t.bottom, linkText: e.target.value } })} placeholder="Link text" className={inp} />
            <input value={t.bottom?.linkUrl || ''} onChange={(e) => edit({ bottom: { ...t.bottom, linkUrl: e.target.value } })} placeholder="https://…" className={inp} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button onClick={save} disabled={busy || !dirty} className="rounded-lg bg-brand px-4 py-2 text-sm font-black text-white cursor-pointer disabled:opacity-50">Save</button>
          <a href={`/api/app-state?key=range-page&preview=${encodeURIComponent(svc)}&note=1`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-lg border border-card-border px-3 py-2 text-sm font-bold text-muted hover:text-primary"><ExternalLink size={14} />Preview {dirty ? '(saved version)' : ''}</a>
          {msg && <span className="text-sm font-bold text-primary">{msg}</span>}
        </div>
      </div>
    </div>
    <div className="xl:sticky xl:top-4 space-y-2">
      <p className="text-xs font-bold text-muted">Live preview · what the client sees on their phone{dirty ? ' (not saved yet)' : ''}</p>
      <div className="mx-auto w-[400px] max-w-full h-[780px] max-h-[85vh] rounded-[28px] border-8 border-black bg-white overflow-hidden shadow-xl">
        <iframe title="Page preview" srcDoc={html} className="w-full h-full border-0" />
      </div>
    </div>
    </div>
  );
}
