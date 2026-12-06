import { useCallback, useEffect, useState } from 'react';

// Their estimate, 2 steps: 1) send the mockup ("is this what you want?")  2) they say yes → check footage → send the price.
const toDataUrl = (file) => new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(file); });
const btn = 'rounded-lg border border-border-default px-3 py-1.5 text-xs text-primary cursor-pointer disabled:opacity-40';
const go = 'rounded-lg bg-[#0a84ff] px-4 py-1.5 text-xs font-bold text-white cursor-pointer disabled:opacity-40';

export default function LightsOptionsBox({ api, phone, onChange }) {
  const [d, setD] = useState(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [m, setM] = useState(null); // measurement edits
  const [note, setNote] = useState('');
  const load = useCallback(() => api(`lightsbot-live-options&phone=${encodeURIComponent(phone)}`).then(setD).catch((e) => setErr(e.message)), [api, phone]);
  useEffect(() => { load(); }, [load]);
  const working = !d?.o || d.o.status === 'working';
  useEffect(() => { const t = setInterval(load, working ? 4000 : 15000); return () => clearInterval(t); }, [working, load]);
  const call = async (tag, action, body) => { setBusy(tag); setErr(''); try { const r = await api(action, { phone, ...body }); if (r?.o) setD((x) => ({ ...x, o: r.o })); else setTimeout(load, 800); onChange?.(); } catch (e) { setErr(e.message); } setBusy(''); };
  if (!d) return null;
  const o = d.o; const est = o?.est;
  const ft = o ? (o.feet?.easy || 0) + (o.feet?.medium || 0) + (o.feet?.hard || 0) : 0;
  const step = !o || o.status !== 'ready' ? 0 : !o.designSentAt ? 1 : !o.design ? 2 : o.design.k === 'change' && !o.priceSentAt ? 3 : !o.priceSentAt ? 4 : 5;
  const status = ['', 'Mockup ready, check it and send', 'Mockup sent, waiting on them', `✏️ They want: ${String(o?.design?.note || '').replace(/^\s*CHANGE:\s*/i, '')} → type it below, Make again, send again`, '👍 They like it. Check the footage, then send the price', `Price sent${o?.pick ? ` · they tapped ${o.pick.k === 'yes' ? '"set a time" 🎯' : '"more than I wanted" 💸'}` : ''}`][step];
  const n = (v) => Number(v) || 0;
  // On this computer the page lives on the local server, not the live site (not pushed yet).
  const local = (u) => (u && window.location.hostname === 'localhost' ? u.replace(/^https:\/\/hub\.heyjudeslawncare\.com/, 'http://localhost:3001') : u);
  const pageUrl = local(d.url); const mockUrl = local(d.url?.replace('/estimate/', '/mockup/'));

  return (
    <div className="rounded-lg bg-[#00DF00]/10 p-2 space-y-2">
      <p className="text-xs font-bold text-primary">🖼️ Their estimate <span className="font-normal text-secondary">· {working ? `⏳ ${o?.step || 'Starting…'} (about a minute)` : status}{o?.viewedAt ? ' · 👀 opened' : ''}</span></p>
      {o?.status === 'error' && <p className="text-xs text-red-500">{o.error}</p>}
      {o?.status === 'ready' && (
        <div className="flex flex-wrap gap-3">
          {d.imgs.mock && <img src={d.imgs.mock} alt="" className="w-64 rounded-lg" />}
          <div className="min-w-0 flex-1 text-xs space-y-1.5">
            <p className="text-secondary">They want: <b className="text-primary">{o.want?.areas || 'roofline'}</b>{o.want?.colorText ? `, ${o.want.colorText}` : ''}</p>
            {step >= 4 && (m ? (
              <div className="space-y-1">
                {['easy', 'medium', 'hard'].map((k) => <label key={k} className="flex items-center gap-2"><span className="w-16 text-secondary">{k} ft</span><input value={m.feet[k]} onChange={(e) => setM({ ...m, feet: { ...m.feet, [k]: e.target.value } })} className="w-20 rounded border border-border-default bg-transparent px-1 text-primary" /></label>)}
                {o.want?.bushes && <label className="flex items-center gap-2"><span className="w-16 text-secondary">bushes</span><input value={m.bushes} onChange={(e) => setM({ ...m, bushes: e.target.value })} className="w-20 rounded border border-border-default bg-transparent px-1 text-primary" /></label>}
                {o.want?.trees && <label className="flex items-center gap-2"><span className="w-16 text-secondary">trees</span><input value={m.trees} onChange={(e) => setM({ ...m, trees: e.target.value })} className="w-20 rounded border border-border-default bg-transparent px-1 text-primary" /></label>}
                <label className="flex items-center gap-2"><span className="w-16 text-secondary">or range $</span><input value={m.low} onChange={(e) => setM({ ...m, low: e.target.value })} placeholder="low" className="w-20 rounded border border-border-default bg-transparent px-1 text-primary" />–<input value={m.high} onChange={(e) => setM({ ...m, high: e.target.value })} placeholder="high" className="w-20 rounded border border-border-default bg-transparent px-1 text-primary" /></label>
                <button type="button" className={btn} onClick={() => { call('m', 'lightsbot-live-prices', { feet: { easy: n(m.feet.easy), medium: n(m.feet.medium), hard: n(m.feet.hard) }, bushes: n(m.bushes), trees: n(m.trees), ...(m.low ? { low: n(m.low), high: n(m.high) } : {}) }); setM(null); }}>Save</button>
              </div>
            ) : (
              <>
                <p className="text-secondary">Measured: <b className="text-primary">{ft} ft</b> roofline · {o.feet?.easy || 0} easy · {o.feet?.medium || 0} medium · {o.feet?.hard || 0} hard{o.want?.bushes ? ` · ${o.bushes} bushes` : ''}{o.want?.trees ? ` · ${o.trees} trees` : ''}</p>
                <ul className="list-disc pl-4 text-secondary">{(est?.items || []).map((x) => <li key={x}>{x}</li>)}</ul>
                <p className="text-base font-bold text-primary">${est?.low.toLocaleString()} – ${est?.high.toLocaleString()}</p>
              </>
            ))}
            {o.notes && step >= 4 && <p className="text-muted">Note: {o.notes}</p>}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {o?.status === 'ready' && <a href={mockUrl} target="_blank" rel="noreferrer" className={btn}>See mockup link</a>}
        {o?.status === 'ready' && <a href={pageUrl} target="_blank" rel="noreferrer" className={btn}>See price page</a>}
        {!working && step !== 5 && (
          <>
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Change the mockup… (e.g. no bushes on the left)" className="min-w-0 w-64 rounded-lg border border-border-default bg-transparent px-2 py-1 text-xs text-primary" />
            <button type="button" disabled={!!busy} onClick={() => { call('make', 'lightsbot-live-make', { note }); setNote(''); }} className={btn}>Make again</button>
            <label className={btn}>Use my own photo<input type="file" accept="image/*" className="hidden" onChange={async (e) => { const f = e.target.files?.[0]; if (f) call('make', 'lightsbot-live-make', { photo: await toDataUrl(f), note }); e.target.value = ''; }} /></label>
          </>
        )}
        {step === 3 && !note && <button type="button" onClick={() => setNote(String(o?.design?.note || '').replace(/^\s*CHANGE:\s*/i, ''))} className={btn}>Use their change</button>}
        {(step === 1 || step === 3) && <button type="button" disabled={!!busy} onClick={() => call('send', 'lightsbot-live-senddesign')} className={go}>{busy === 'send' ? 'Sending…' : '✅ Send the mockup'}</button>}
        {step === 4 && !m && <button type="button" onClick={() => setM({ feet: { ...o.feet }, bushes: o.bushes || 0, trees: o.trees || 0, low: '', high: '' })} className={btn}>Fix footage</button>}
        {step === 4 && !m && <button type="button" disabled={!!busy} onClick={() => call('price', 'lightsbot-live-sendprice')} className={go}>{busy === 'price' ? 'Sending…' : '💲 Send the price'}</button>}
      </div>
      {err && <p className="text-xs text-red-500">{err}</p>}
    </div>
  );
}
