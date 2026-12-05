// Bushes-only lights quote → client link /bushes/<token> (no login).
// Hub (owner) saves:  POST /api/app-state?key=bush-present { id, meta }            → { token, url }
//                     POST /api/app-state?key=bush-present { id, img: '<bi>:<sp>', src } (one picture per call — Vercel 4.5 MB body cap)
// Client page:        GET  /bushes/<token>  (→ ?key=bush-present&token=…)          → HTML
//                     GET  ?key=bush-present&token=…&img=<bi>:<sp>&v=…              → the picture
//                     POST ?key=bush-present&token=… { pick: 'Good' } | { view: 1 } → saved + push to Jude
// Rows: bq-meta:<id> = { token, client, color, options:[{name,spacing,price}], bushes:[{label,rows:{sp:n}}], garland, stamp, picked, views }
//       bq-img:<id>:<bi>:<sp> = { src: dataURL }
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { getSupabaseAdmin } from './supabaseAdmin.js';

const TOKEN_RE = /^[A-Za-z0-9_-]{20,}$/;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
const COLOR = { warm: 'warm white', cool: 'pure white', multi: 'multicolor' };

async function isOwner(db, req) {
  const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!t) return false;
  const { data } = await db.auth.getUser(t);
  return data?.user?.user_metadata?.role === 'owner';
}
async function orgId(db) {
  return (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id || null;
}

// The picker as the "#quote" section of the full lights page (handleEstimatePage in api/app-state.js),
// so the client also gets the winter-wonderland hero, what's included, reviews and FAQ.
export function bushQuoteSection(q, token) {
  const page = renderBushPage(q, token);
  const css = /<style>([\s\S]*?)<\/style>/.exec(page)[1]
    .replace(/(^|})\s*body\{[^}]*\}/, '$1').replace(/\.wrap\{[^}]*\}/, '').replace(/(^|})\s*\*\{[^}]*\}/, '$1')
    .replace(/(^|[{}])\s*([^{}@]+)\{/g, (m, b, sel) => `${b}${sel.split(',').map((x) => `#quote .hjb ${x.trim()}`).join(',')}{`)
    .replace(/#quote \.hjb (\.bar|\.tot|\.send|#big)/g, '.hjbx $1'); // sticky total bar + zoom live outside #quote
  const body = /<div class="wrap">([\s\S]*?)<\/div>\s*<div class="bar">/.exec(page)[1].replace(/<div class="top">[\s\S]*?<\/div><\/div>/, '');
  const bar = /(<div class="bar">[\s\S]*?<div id="big"><img alt=""><\/div>)/.exec(page)[1];
  const js = /<script>([\s\S]*?)<\/script>/.exec(page)[1];
  const first = esc(String(q.client || '').split(' ')[0]);
  return `<section class="final" id="quote"><div class="wrap"><div class="sec-head rv"><h2>${first ? `${first}, here are your bush options.` : 'Here are your bush options.'}</h2></div>
<div class="hjb">${body}</div></div></section><div class="hjbx">${bar}</div><style>${css}#quote .hjb{text-align:left;color:#fff;font-family:Inter,Poppins,system-ui,sans-serif;max-width:900px;margin:0 auto}body{padding-bottom:110px}</style><script>${js}</script>`;
}

export default async function handleBushPresent(req, res) {
  const db = getSupabaseAdmin();
  const token = String(req.query.token || '');

  // ── Owner saves (from the Hub's Bushes quote) ──
  if (req.method === 'POST' && !token) {
    if (!(await isOwner(db, req))) return res.status(401).json({ error: 'Log in to the Hub as the owner first.' });
    const b = req.body || {};
    const id = String(b.id || '');
    if (!/^[\w-]{4,60}$/.test(id)) return res.status(400).json({ error: 'Bad id' });
    const key = `bq-meta:${id}`;
    const { data: row } = await db.from('app_state').select('value, org_id').eq('key', key).maybeSingle();
    const org = row?.org_id || (await orgId(db));
    if (b.img) {
      if (!/^(\d{1,2}:\d{1,3}|g)$/.test(String(b.img)) || !/^data:image\/(jpeg|png|webp);base64,/.test(String(b.src || ''))) return res.status(400).json({ error: 'Bad picture' });
      await db.from('app_state').upsert({ key: `bq-img:${id}:${b.img}`, value: { src: b.src }, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
      return res.json({ ok: true });
    }
    const m = b.meta || {};
    const prev = row?.value || {};
    const value = {
      ...prev,
      token: prev.token || randomBytes(18).toString('base64url'),
      client: String(m.client || '').slice(0, 80),
      color: String(m.color || 'warm'),
      options: (Array.isArray(m.options) ? m.options : []).slice(0, 4).map((o) => ({ name: String(o.name || '').slice(0, 30), spacing: Number(o.spacing) || 0, price: Math.round(Number(o.price) || 0) })),
      bushes: (Array.isArray(m.bushes) ? m.bushes : []).slice(0, 20).map((x) => ({ label: String(x.label || '').slice(0, 60), rows: x.rows || {}, price: x.price || {} })),
      garland: m.garland && Number(m.garland.ft) > 0 ? { ft: Number(m.garland.ft), price: Math.round(Number(m.garland.price) || 0), where: String(m.garland.where || '').slice(0, 120) } : null,
      imgs: Array.isArray(m.imgs) ? m.imgs.filter((k) => /^(\d{1,2}:\d{1,3}|g)$/.test(k)) : [],
      stamp: Date.now().toString(36),
      updatedAt: new Date().toISOString(),
      createdAt: prev.createdAt || new Date().toISOString(),
    };
    await db.from('app_state').upsert({ key, value, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
    return res.json({ token: value.token, url: `https://hub.heyjudeslawncare.com/bushes/${value.token}` });
  }

  if (!TOKEN_RE.test(token)) return res.status(404).send('Not found');
  const { data: row } = await db.from('app_state').select('key, value').like('key', 'bq-meta:%').eq('value->>token', token).maybeSingle();
  const q = row?.value;
  if (!q || q.off) return res.status(404).send('<!doctype html><meta name="viewport" content="width=device-width"><p style="font-family:sans-serif;padding:40px;text-align:center">This link is no longer active.</p>');
  const id = row.key.slice('bq-meta:'.length);

  // ── Picture ──
  if (req.method === 'GET' && req.query.img) {
    const k = String(req.query.img);
    if (!/^(\d{1,2}:\d{1,3}|g)$/.test(k)) return res.status(404).end();
    const { data } = await db.from('app_state').select('value').eq('key', `bq-img:${id}:${k}`).maybeSingle();
    const mm = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(String(data?.value?.src || ''));
    if (!mm) return res.status(404).end();
    res.setHeader('Content-Type', mm[1]);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.status(200).send(Buffer.from(mm[2], 'base64'));
  }

  // ── Client taps (view / pick) ──
  if (req.method === 'POST') {
    const save = (v) => db.from('app_state').update({ value: { ...q, ...v, updatedAt: new Date().toISOString() } }).eq('key', row.key);
    const first = String(q.client || 'A client').split(' ')[0];
    const push = async (title, body) => { try { const { sendPush } = await import('./push.js'); await sendPush({ title, body, url: '/lights-quoter?view=bushes', tag: `bq-${token}` }); } catch { /* best effort */ } };
    if (req.body?.picks && typeof req.body.picks === 'object') {
      // { "<bush index>": spacing | 0 (skip) } → one look per bush
      const list = (q.bushes || []).map((b, bi) => {
        const sp = Number(req.body.picks[bi]) || 0;
        const o = (q.options || []).find((x) => x.spacing === sp);
        return { bush: b.label || `Bush ${bi + 1}`, option: o ? o.name : 'Skip', spacing: o ? sp : 0, price: o ? Math.round(Number(b.price?.[sp]) || 0) : 0 };
      });
      const garland = !!(q.garland && (req.body.picks.g === undefined ? true : Number(req.body.picks.g)));
      if (!list.some((x) => x.spacing) && !garland) return res.status(400).json({ error: 'Pick at least one thing' });
      const total = list.reduce((t, x) => t + x.price, 0) + (garland ? q.garland.price || 0 : 0);
      await save({ picked: { list, garland, total, at: new Date().toISOString() } });
      await push(`🎄 ${first} picked their lights · ${money(total)}`, [...list.map((x) => `${x.bush}: ${x.option}`), ...(q.garland ? [`Garland: ${garland ? 'yes' : 'no'}`] : [])].join(' · '));
      return res.json({ ok: true, total });
    }
    if (req.body?.view) {
      const ua = String(req.headers['user-agent'] || '');
      if (req.body.me || /bot|crawl|spider|preview|facebookexternalhit|whatsapp|slack|telegram|curl/i.test(ua)) return res.json({ ok: true });
      const views = (q.views || 0) + 1;
      await save({ views, lastViewAt: new Date().toISOString() });
      await push(`👀 ${first} opened their bush options`, `${q.client}${views > 1 ? ` · opened ${views}×` : ''}`);
      return res.json({ ok: true });
    }
    return res.status(400).json({ error: 'Nothing to do' });
  }

  // ── Page ──
  const html = renderBushPage(q, token);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).send(html);
}

function renderBushPage(q, token) {
  const img = (bi, sp) => `/api/app-state?key=bush-present&token=${encodeURIComponent(token)}&img=${bi}:${sp}&v=${esc(q.stamp)}`;
  const has = new Set(q.imgs || []);
  const first = esc(String(q.client || '').split(' ')[0]);
  const g = q.garland;
  const opts = q.options || [];
  const prev = q.picked?.list || [];
  const cards = (q.bushes || []).map((b, bi) => {
    const tiles = opts.map((o) => {
      const on = prev[bi]?.spacing === o.spacing;
      const pic = has.has(`${bi}:${o.spacing}`) ? `<img loading="${bi ? 'lazy' : 'eager'}" src="${img(bi, o.spacing)}" alt="${esc(b.label || `Bush ${bi + 1}`)} — ${esc(o.name)}">` : '<div class="nopic"></div>';
      return `<button class="tile${on ? ' on' : ''}" data-b="${bi}" data-sp="${o.spacing}" data-price="${Math.round(Number(b.price?.[o.spacing]) || 0)}">${pic}<span class="zoom" aria-label="Bigger">⤢</span>
<b>${esc(o.name)}</b><small>Lights ${o.spacing}" apart</small><em>${money(b.price?.[o.spacing])}</em></button>`;
    }).join('');
    const skip = prev.length && prev[bi] && !prev[bi].spacing;
    return `<section class="bush"><h2>${esc(b.label || `Bush ${bi + 1}`)}</h2><div class="tiles">${tiles}</div>
<button class="skip${skip ? ' on' : ''}" data-b="${bi}" data-sp="0" data-price="0">${skip ? '✓ ' : ''}No lights on this one</button></section>`;
  }).join('\n');
  const all = opts.map((o) => `<button class="all" data-all="${o.spacing}">${esc(o.name)}</button>`).join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Your bush lighting options · Hey Jude's</title><meta name="robots" content="noindex">
<link rel="icon" href="/favicon.png"><link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;700;900&display=swap" rel="stylesheet">
<style>*{box-sizing:border-box}body{margin:0;background:#0b1622;color:#fff;font-family:Inter,system-ui,sans-serif;padding:18px 14px 130px}
.wrap{max-width:900px;margin:0 auto}.top{display:flex;align-items:center;gap:12px;margin-bottom:6px}.top img{width:58px;height:58px;border-radius:50%;object-fit:contain;background:#fff;padding:3px}
h1{font-size:24px;font-weight:900;margin:0}.sub{color:#b8c7d9;font-size:14px;margin:4px 0 12px;line-height:1.5}
.allrow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;color:#b8c7d9;font-size:13px;margin-bottom:6px}.all{border:1px solid #2c4a68;background:#13263a;color:#fff;border-radius:999px;padding:7px 14px;font:700 13px Inter,sans-serif;cursor:pointer}
.bush{background:#13263a;border-radius:20px;padding:14px;margin:14px 0}h2{margin:0 0 10px;font-size:20px;font-weight:900}
.tiles{display:grid;grid-template-columns:repeat(${Math.max(1, opts.length)},1fr);gap:8px}
.tile{position:relative;text-align:left;background:#0b1622;border:3px solid transparent;border-radius:14px;padding:0 0 8px;color:#fff;cursor:pointer;font-family:Inter,sans-serif;overflow:hidden}
.tile img,.nopic{width:100%;aspect-ratio:4/5;object-fit:cover;display:block;background:#1f3a55}
.tile b{display:block;font-size:15px;font-weight:900;padding:6px 8px 0}.tile small{display:block;color:#b8c7d9;font-size:11px;padding:0 8px}.tile em{display:block;font-style:normal;font-weight:900;font-size:16px;padding:2px 8px 0}
.tile.on{border-color:#B3121F;box-shadow:0 0 0 2px #B3121F}.tile.on b::before{content:'✓ '}
.zoom{position:absolute;top:6px;right:6px;background:rgba(0,0,0,.6);border-radius:8px;width:28px;height:28px;display:flex;align-items:center;justify-content:center;font-size:16px}
.skip{margin-top:8px;width:100%;background:none;border:1px dashed #2c4a68;color:#b8c7d9;border-radius:12px;padding:9px;font:600 13px Inter,sans-serif;cursor:pointer}.skip.on{border-style:solid;border-color:#b8c7d9;color:#fff}
.inc{color:#b8c7d9;font-size:13px;line-height:1.6;background:#13263a;border-radius:16px;padding:14px 16px}.inc b{color:#fff}
.bar{position:fixed;left:0;right:0;bottom:0;background:#0F2236;border-top:1px solid #1f3a55;padding:12px 14px calc(12px + env(safe-area-inset-bottom))}
.bar .in{max-width:900px;margin:0 auto;display:flex;align-items:center;gap:12px}.tot{flex:1}.tot b{font-size:24px;font-weight:900;display:block}.tot span{color:#b8c7d9;font-size:12px}
.send{border:0;border-radius:14px;padding:14px 20px;font:900 16px Inter,sans-serif;background:#B3121F;color:#fff;cursor:pointer}.send:disabled{opacity:.4}
.done{display:none;background:#2e7d32;border-radius:16px;padding:16px;margin:14px 0;font-weight:700}.text{display:block;text-align:center;color:#fff;margin-top:16px;font-weight:700}
#big{position:fixed;inset:0;background:rgba(0,0,0,.92);display:none;align-items:center;justify-content:center;padding:10px;z-index:9}#big img{max-width:100%;max-height:100%;border-radius:12px}
@media(max-width:520px){.tile b{font-size:13px}.tile em{font-size:14px}h1{font-size:21px}}</style></head><body><div class="wrap">
<div class="top"><img src="/holiday-logo.png" alt="Hey Jude's"><div><h1>${first ? `${first}, here` : 'Here'} are your bush lighting options</h1></div></div>
<p class="sub">These are your bushes, lit up at night. Pick a look for each bush (tap ⤢ to see it bigger), then tap <b>Send my picks</b>.</p>
${opts.length > 1 ? `<div class="allrow">Same look on every bush: ${all}</div>` : ''}
<div class="done" id="done">Got it! Jude will text you to lock in your install date.</div>
${cards}
<div class="inc"><b>Every bush includes</b><br>Commercial-grade LED mini lights in ${esc(COLOR[q.color] || 'warm white')}${g ? `, plus ${g.ft} ft of lit garland${g.where ? ` (${esc(g.where)})` : ''} for ${money(g.price)}` : ''} · installation · in-season maintenance · takedown and storage. A 50% deposit books your install date.</div>
<a class="text" href="sms:+18039027447">Questions? Text Jude · (803) 902-7447</a>
</div>
<div class="bar"><div class="in"><div class="tot"><b id="tot">$0</b><span id="cnt">Pick a look for each bush</span></div><button class="send" id="send" disabled>Send my picks</button></div></div>
<div id="big"><img alt=""></div>
<script>
var T=${JSON.stringify(token)},me=/[?&]me=1/.test(location.search),G=${Math.round(g?.price || 0)},N=${(q.bushes || []).length},picks={};
${prev.length ? `picks=${JSON.stringify(Object.fromEntries(prev.map((x, i) => [i, x.spacing])))};` : ''}
fetch('/api/app-state?key=bush-present&token='+encodeURIComponent(T),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({view:1,me:me})}).catch(function(){});
function fmt(n){return '$'+Math.round(n).toLocaleString('en-US')}
function sync(){var t=0,k=0,c=0;document.querySelectorAll('.tile,.skip').forEach(function(el){var b=el.getAttribute('data-b'),sp=+el.getAttribute('data-sp'),on=(b in picks)&&picks[b]===sp;el.classList.toggle('on',on);if(el.classList.contains('skip'))el.textContent=(on?'✓ ':'')+'No lights on this one';if(on){t+=+el.getAttribute('data-price')}});
for(var i=0;i<N;i++){if(i in picks){c++;if(picks[i])k++}}
if(k)t+=G;document.getElementById('tot').textContent=fmt(t)+(k?'/season':'');document.getElementById('cnt').textContent=c<N?(c+' of '+N+' bushes picked'):(k+' bush'+(k===1?'':'es')+' lit'+(G&&k?' + garland':''));document.getElementById('send').disabled=!k}
sync();
document.addEventListener('click',function(e){
var z=e.target.closest('.zoom');var big=document.getElementById('big');
if(z){e.stopPropagation();big.querySelector('img').src=z.parentNode.querySelector('img').src;big.style.display='flex';return}
if(e.target.closest('#big')){big.style.display='none';return}
var a=e.target.closest('[data-all]');if(a){for(var i=0;i<N;i++)picks[i]=+a.getAttribute('data-all');sync();return}
var t=e.target.closest('.tile,.skip');if(t){picks[t.getAttribute('data-b')]=+t.getAttribute('data-sp');sync();return}
var s=e.target.closest('#send');if(s){s.disabled=true;s.textContent='Sending…';
fetch('/api/app-state?key=bush-present&token='+encodeURIComponent(T),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({picks:picks})}).then(function(r){if(!r.ok)throw 0;var d=document.getElementById('done');d.style.display='block';d.scrollIntoView({behavior:'smooth'});s.textContent='✓ Sent'})
.catch(function(){alert('Could not send. Please try again or text Jude.');s.textContent='Send my picks';s.disabled=false})}});
</script></body></html>`;
  return html;
}

// Bushes quote in the same step cards as the exact-price roofline quote (Ashli's page):
// 1 Your bushes (a look per bush) → 2 Included → 3 Your price (Accept / Make a change / Decline).
// Returns { card, css, js } for handleEstimatePage to drop into the page's #quote section.
export function bushStepCard(q, token) {
  const opts = q.options || [];
  const bushes = q.bushes || [];
  const has = new Set(q.imgs || []);
  const g = q.garland;
  const img = (bi, sp) => `/api/app-state?key=bush-present&amp;token=${encodeURIComponent(token)}&amp;img=${bi}:${sp}&amp;v=${esc(q.stamp)}`;
  const first = String(q.client || '').trim().split(/\s+/)[0] || 'me';
  const prev = q.picked?.list || [];
  const heroSrc = (() => { const sp = [...opts].sort((x, y) => x.spacing - y.spacing).map((o) => o.spacing); for (let bi = bushes.length - 1; bi >= 0; bi--) for (const v of sp) if (has.has(`${bi}:${v}`)) return img(bi, v); return has.has('g') ? `/api/app-state?key=bush-present&amp;token=${encodeURIComponent(token)}&amp;img=g&amp;v=${esc(q.stamp)}` : ''; })();
  const nextBtn = (label, extra = '') => `<button type="button" class="btn btn-go hje-next"${extra}>${label}</button>`;
  const bushCards = bushes.map((b, bi) => `<div class="hjb-bush">
              <p class="hjb-name">${esc(b.label || `Bush ${bi + 1}`)}</p>
              <div class="hjb-tiles" style="grid-template-columns:repeat(${Math.max(1, opts.length)},1fr)">${opts.map((o) => `<button type="button" class="hjb-tile" data-b="${bi}" data-sp="${o.spacing}" data-price="${Math.round(Number(b.price?.[o.spacing]) || 0)}" data-name="${esc(o.name)}">
                ${has.has(`${bi}:${o.spacing}`) ? `<img loading="${bi ? 'lazy' : 'eager'}" src="${img(bi, o.spacing)}" alt="${esc(b.label || `Bush ${bi + 1}`)}, ${esc(o.name)}">` : '<span class="hjb-nopic"></span>'}<span class="hjb-zoom" aria-label="See it bigger">⤢</span>
                <i class="hje-radio"></i><b>${esc(o.name)}</b><small>Lights ${o.spacing}" apart</small><em>${money(b.price?.[o.spacing])}</em></button>`).join('')}</div>
              <button type="button" class="hjb-skip" data-b="${bi}" data-sp="0" data-price="0" data-name="No lights">No lights on this one</button>
            </div>`).join('');
  const card = `<div class="hje-range">
          <div class="hje-stepbar hjb-bar3"><button type="button" data-s="0" class="on"><i>1</i>Your bushes</button><button type="button" data-s="1"><i>2</i>Included</button><button type="button" data-s="2"><i>3</i>Your price</button></div>
          <div class="hje-card hje-main hje-lqcard hje-step on" data-s="0">
            <h3 class="hje-lqh">Pick a look for each bush</h3>
            <p class="hje-small" style="margin:0 0 14px!important">These are your bushes, lit up at night. Tap ⤢ to see one bigger.</p>
            ${opts.length > 1 ? `<div class="hjb-all"><span>Same look on every bush:</span>${opts.map((o) => `<button type="button" data-all="${o.spacing}">${esc(o.name)}</button>`).join('')}</div>` : ''}
            ${bushCards}
            ${g ? `<div class="hjb-bush hjb-gar">
              <p class="hjb-name">Lit garland</p>
              ${has.has('g') ? `<div class="hjb-gpic"><img loading="lazy" src="/api/app-state?key=bush-present&amp;token=${encodeURIComponent(token)}&amp;img=g&amp;v=${esc(q.stamp)}" alt="Lit garland mockup"><span class="hjb-zoom" aria-label="See it bigger">⤢</span></div>` : ''}
              <p class="hje-small" style="margin:8px 0 10px!important;text-align:left">${esc(g.where || 'Pre-lit evergreen garland')} · ${g.ft} ft of commercial-grade garland with warm white lights</p>
              <div class="hjb-tiles" style="grid-template-columns:1fr 1fr">
                <button type="button" class="hjb-tile hjb-gt" data-b="g" data-sp="1" data-price="${Math.round(g.price || 0)}" data-name="Added"><i class="hje-radio"></i><b>Yes, add it</b><em>${money(g.price)}</em></button>
                <button type="button" class="hjb-tile hjb-gt" data-b="g" data-sp="0" data-price="0" data-name="No garland"><i class="hje-radio"></i><b>No thanks</b><em>&nbsp;</em></button>
              </div>
            </div>` : ''}
            <p class="hjb-run"></p>
            ${nextBtn('Pick a look for each bush', ' id="hjb-next0" disabled')}
          </div>
          <div class="hje-card hje-main hje-lqcard hje-step" data-s="1">
            <div class="hjb-inhero">${heroSrc ? `<img src="${heroSrc}" alt="">` : ''}<div><p>Everything included</p><h3>You do nothing.<br>We do <em>everything.</em></h3></div></div>
            <p class="hjb-inkick">One price. From the first strand to putting it away in January.</p>
            <ol class="hjb-season">${[['🎄', 'We install it', 'Wrapped neat and even, bottom to top. No damage to your bushes'], ['🌙', 'On every night at dusk', 'Timer set for you. Stays on 6 hours. Nothing to remember'], ['🔧', 'A strand goes out? We fix it', 'All season long. Just text us'], ['📦', 'January: we take it down', 'Down in January or your money back (weather and safety permitting)'], ['🏠', 'We store it for next year', 'Nothing piled up in your garage']].map(([i, t, d]) => `<li><span>${i}</span><div><b>${esc(t)}</b><small>${esc(d)}</small></div></li>`).join('')}</ol>
            <p class="hjb-never-h">You&#8217;ll never have to</p>
            <div class="hjb-never">${['Climb a ladder', 'Untangle a strand', 'Buy lights that die in a year', 'Store boxes of lights'].map((x) => `<span>✕ ${x}</span>`).join('')}</div>
            <div class="hjb-badges"><div><b>💡 Commercial grade</b><small>${COLOR[q.color] ? COLOR[q.color][0].toUpperCase() + COLOR[q.color].slice(1) : 'Warm white'} LED mini lights, brighter than store-bought</small></div><div><b>🛡️ $1M insured</b><small>Your home is protected</small></div></div>
            <p class="hje-trust" style="margin-top:14px!important"><span class="hje-stars">★★★★★</span> <b>5.0</b> · 195 Google reviews</p>
            ${nextBtn('Next: see your price →')}
          </div>
          <div class="hje-card hje-main hje-lqcard hje-step" data-s="2">
            <h3 class="hje-lqh">Your price</h3>
            <ul class="hjb-sum"></ul>
            <p class="hje-price hjb-total"></p>
            <p class="hje-rough">per season · lights, install, maintenance, takedown &amp; storage</p>
            <p class="hje-trust"><span class="hje-stars">★★★★★</span> <b>5.0</b> · 195 Google reviews</p>
            <ul class="hje-terms"><li><b>💳 50% now (<span class="hjb-half"></span>), 50% after install (<span class="hjb-half"></span>).</b> The first half locks in your install date.</li><li><b>🗓️ January takedown guarantee.</b> If we don&#8217;t take your lights down in January, you get your money back (weather and safety permitting).</li></ul>
            <p class="hje-after">Tap Accept and Jude sends your official quote to sign.</p>
            <div class="hje-choice hje-lqchoice">
              <a class="btn btn-go hje-yes hjb-yes" href="#"><span>✅ Accept</span><small>Send me my quote to sign</small></a>
              <div class="hje-choice2">
                <a class="hje-no" href="sms:+18039027447?&amp;body=${encodeURIComponent(`Hi Jude, it's ${first}. I'd like to change my bush lights quote: `)}"><span>Make a change</span><small>Add or remove bushes</small></a>
                <a class="hje-no" href="sms:+18039027447?&amp;body=${encodeURIComponent(`Hi Jude, it's ${first}. Thanks for the quote! I'm not going to move forward right now.`)}"><span>Decline</span><small>No follow-up messages</small></a>
              </div>
            </div>
          </div>
        </div>
        <div id="hjb-big"><img alt=""></div>`;
  const css = `
    #quote .hjb-bar3{grid-template-columns:repeat(3,1fr)!important}
    #quote .hjb-all{display:flex;gap:6px;align-items:center;justify-content:center;flex-wrap:wrap;margin:0 0 12px;font-size:13px;opacity:.85}
    #quote .hjb-all button{border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.05);color:inherit;border-radius:999px;padding:6px 13px;font:700 13px Poppins,system-ui,sans-serif;cursor:pointer}
    #quote .hjb-bush{margin:0 0 16px;padding:0 0 16px;border-bottom:1px solid rgba(255,255,255,.1);text-align:left}
    #quote .hjb-name{font:800 17px Poppins,system-ui,sans-serif;margin:0 0 8px!important}
    #quote .hjb-tiles{display:grid;gap:8px}
    #quote .hjb-tile{position:relative;display:flex;flex-direction:column;align-items:flex-start;text-align:left;padding:0 0 10px;border-radius:14px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.04);color:inherit;cursor:pointer;overflow:hidden;font-family:Poppins,system-ui,sans-serif}
    #quote .hjb-tile img,#quote .hjb-nopic{width:100%;aspect-ratio:4/5;object-fit:cover;display:block;background:#1a2230;margin-bottom:8px}
    #quote .hjb-tile .hje-radio{position:absolute;top:8px;left:8px;margin:0;background:rgba(0,0,0,.45)}
    #quote .hjb-tile b{font-size:14px;padding:0 9px}#quote .hjb-tile small{font-size:11px;opacity:.7;padding:0 9px}#quote .hjb-tile em{font-style:normal;font-weight:800;font-size:15px;padding:2px 9px 0}
    #quote .hjb-tile.on{border-color:#5fe03a;background:rgba(95,224,58,.12);box-shadow:0 0 0 1px #5fe03a inset}
    #quote .hjb-tile.on .hje-radio{border-color:#5fe03a;background:#5fe03a;box-shadow:inset 0 0 0 3px #10140f}
    #quote .hjb-zoom{position:absolute;top:6px;right:6px;width:30px;height:30px;border-radius:9px;background:rgba(0,0,0,.6);display:grid;place-items:center;font-size:16px}
    #quote .hjb-skip{margin-top:8px;width:100%;background:none;border:1px dashed rgba(255,255,255,.25);color:inherit;opacity:.8;border-radius:12px;padding:9px;font:600 13px Poppins,system-ui,sans-serif;cursor:pointer}
    #quote .hjb-skip.on{border-style:solid;border-color:#5fe03a;opacity:1}
    #quote .hjb-gpic{position:relative;border-radius:14px;overflow:hidden}#quote .hjb-gpic img{width:100%;display:block}
    #quote .hjb-gt{padding:12px 10px 10px 34px!important;align-items:flex-start}#quote .hjb-gt .hje-radio{top:13px}
    #quote .hjb-inhero{position:relative;border-radius:18px;overflow:hidden;margin:0 0 12px;min-height:220px;display:flex;align-items:flex-end;text-align:left;background:#14202e}
    #quote .hjb-inhero img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
    #quote .hjb-inhero div{position:relative;width:100%;padding:60px 18px 16px;background:linear-gradient(transparent,rgba(0,0,0,.85))}
    #quote .hjb-inhero p{margin:0!important;font:800 12px Poppins,system-ui,sans-serif;letter-spacing:.12em;text-transform:uppercase;color:#5fe03a}
    #quote .hjb-inhero h3{margin:4px 0 0!important;font:900 30px/1.1 Poppins,system-ui,sans-serif;color:#fff}#quote .hjb-inhero em{font-style:normal;color:#ffd27a;text-shadow:0 0 18px rgba(255,190,80,.7)}
    #quote .hjb-inkick{font-size:15px;opacity:.85;margin:0 0 16px!important}
    #quote .hjb-season{list-style:none;padding:0;margin:0 auto 18px!important;max-width:520px;text-align:left;position:relative}
    #quote .hjb-season::before{content:'';position:absolute;left:21px;top:22px;bottom:22px;width:2px;background:linear-gradient(#5fe03a,rgba(95,224,58,.15))}
    #quote .hjb-season li{position:relative;display:flex;gap:14px;align-items:flex-start;padding:8px 0}
    #quote .hjb-season li>span{width:44px;height:44px;flex:none;border-radius:50%;display:grid;place-items:center;font-size:21px;background:#16261a;border:2px solid #5fe03a}
    #quote .hjb-season b{display:block;font-size:16px;padding-top:3px}#quote .hjb-season small{display:block;font-size:13px;opacity:.7;line-height:1.35;margin-top:2px}
    #quote .hjb-never-h{font:800 12px Poppins,system-ui,sans-serif!important;letter-spacing:.1em;text-transform:uppercase;opacity:.6;margin:4px 0 8px!important}
    #quote .hjb-never{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin:0 0 16px}
    #quote .hjb-never span{padding:8px 13px;border-radius:999px;background:rgba(255,80,80,.1);border:1px solid rgba(255,90,90,.3);font-size:13px;font-weight:700}
    #quote .hjb-badges{display:grid;grid-template-columns:1fr 1fr;gap:10px;max-width:520px;margin:0 auto;text-align:left}
    #quote .hjb-badges div{padding:12px;border-radius:14px;background:rgba(255,255,255,.05)}#quote .hjb-badges b{display:block;font-size:14px}#quote .hjb-badges small{display:block;font-size:12px;opacity:.7;margin-top:2px;line-height:1.35}
    #quote .hjb-run{font-weight:800;margin:4px 0 0!important}
    #quote .hjb-sum{list-style:none;padding:0;margin:6px auto 12px!important;max-width:460px;text-align:left;display:flex;flex-direction:column;gap:6px}
    #quote .hjb-sum li{display:flex;align-items:center;gap:12px;padding:8px 12px 8px 8px;border-radius:14px;background:rgba(255,255,255,.05);font-size:14px}
    #quote .hjb-sum li img,#quote .hjb-sum .hjb-noth{width:64px;height:64px;border-radius:10px;object-fit:cover;flex:none;background:rgba(255,255,255,.06);display:block}
    #quote .hjb-sum li div{flex:1;display:flex;flex-direction:column;line-height:1.3}#quote .hjb-sum li span{opacity:.7;font-size:13px}
    #quote .hjb-sum li em{font-style:normal;font-weight:800}#quote .hjb-sum li.off{opacity:.55}
    #quote .hje-next:disabled{opacity:.45;cursor:not-allowed}
    #hjb-big{position:fixed;inset:0;background:rgba(0,0,0,.92);display:none;align-items:center;justify-content:center;padding:10px;z-index:99999}#hjb-big img{max-width:100%;max-height:100%;border-radius:12px}
    @media(max-width:520px){#quote .hjb-tile b{font-size:12px}#quote .hjb-tile em{font-size:13px}#quote .hjb-tile small{font-size:10px}}
`;
  const js = `(function(){
  var root=document.getElementById('quote');if(!root)return;
  var T=${JSON.stringify(token)},G=${Math.round(g?.price || 0)},N=${bushes.length},picks=${JSON.stringify({ ...Object.fromEntries(prev.map((x, i) => [i, x.spacing])), ...(q.picked && g ? { g: q.picked.garland ? 1 : 0 } : {}) })},HG=${g ? 1 : 0},names=${JSON.stringify(bushes.map((b, i) => b.label || `Bush ${i + 1}`))};
  var api='/api/app-state?key=bush-present&token='+encodeURIComponent(T),pv=/[?&](preview|me)=1/.test(location.search);
  fetch(api,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({view:1,me:pv})}).catch(function(){});
  function m(n){return '$'+Math.round(n).toLocaleString('en-US')}
  function els(){return root.querySelectorAll('.hjb-tile,.hjb-skip')}
  function total(){var t=0,k=0;[].forEach.call(els(),function(el){var b=el.getAttribute('data-b');if((b in picks)&&picks[b]===+el.getAttribute('data-sp')){t+=+el.getAttribute('data-price');if(+el.getAttribute('data-sp'))k++}});return{t:t,k:k}}
  function sync(){var c=0;for(var i=0;i<N;i++)if(i in picks)c++;var need=N+HG;if(HG&&('g' in picks))c++;
    [].forEach.call(els(),function(el){var b=el.getAttribute('data-b');el.classList.toggle('on',(b in picks)&&picks[b]===+el.getAttribute('data-sp'))});
    var r=total(),run=root.querySelector('.hjb-run'),nx=document.getElementById('hjb-next0');
    if(run)run.textContent=c?(m(r.t)+' a season so far · '+c+' of '+need+' picked'):'';
    if(nx){nx.disabled=c<need||!r.k;nx.textContent=c<need?'Make a pick for each one ('+c+'/'+need+')':!r.k?'Pick at least one':'Next: what\\u2019s included \\u2192'}
    var sum=root.querySelector('.hjb-sum');if(sum){var h='';[].forEach.call(els(),function(el){var b=el.getAttribute('data-b');if((b in picks)&&picks[b]===+el.getAttribute('data-sp')){var on=+el.getAttribute('data-sp'),im=on?(b==='g'?root.querySelector('.hjb-gpic img'):el.querySelector('img')):null;
      h+='<li'+(on?'':' class="off"')+'>'+(im?'<img src="'+im.src+'" alt="">':'<i class="hjb-noth"></i>')+'<div><b>'+(b==='g'?'Lit garland':names[b])+'</b><span>'+el.getAttribute('data-name')+'</span></div><em>'+(on?m(+el.getAttribute('data-price')):'\\u2014')+'</em></li>'}});sum.innerHTML=h}
    var tp=root.querySelector('.hjb-total');if(tp)tp.textContent=m(r.t);
    [].forEach.call(root.querySelectorAll('.hjb-half'),function(x){x.textContent=m(r.t/2)})}
  var cur=0,reached=0;
  function go(n){if(n>reached)return;cur=n;[].forEach.call(root.querySelectorAll('.hje-step'),function(c){c.classList.toggle('on',+c.dataset.s===n)});
    [].forEach.call(root.querySelectorAll('.hje-stepbar button'),function(b){var k=+b.dataset.s;b.classList.toggle('on',k===n);b.classList.toggle('done',k<reached&&k!==n);b.classList.toggle('locked',k>reached)});
    var bar=root.querySelector('.hje-stepbar');if(bar)window.scrollTo({top:bar.getBoundingClientRect().top+window.scrollY-80,behavior:'smooth'})}
  [].forEach.call(root.querySelectorAll('.hje-stepbar button'),function(b){b.classList.toggle('locked',+b.dataset.s>0);b.addEventListener('click',function(){go(+b.dataset.s)})});
  [].forEach.call(root.querySelectorAll('.hje-next'),function(b){b.addEventListener('click',function(){if(b.disabled)return;reached=Math.max(reached,Math.min(cur+1,2));go(cur+1)})});
  root.addEventListener('click',function(e){
    var z=e.target.closest('.hjb-zoom');if(z){e.stopPropagation();var big=document.getElementById('hjb-big');big.querySelector('img').src=z.parentNode.querySelector('img').src;big.style.display='flex';return}
    var a=e.target.closest('[data-all]');if(a){for(var i=0;i<N;i++)picks[i]=+a.getAttribute('data-all');sync();return}
    var t=e.target.closest('.hjb-tile,.hjb-skip');if(t){picks[t.getAttribute('data-b')]=+t.getAttribute('data-sp');sync();return}
    var y=e.target.closest('.hjb-yes');if(y){e.preventDefault();var r=total();
      if(!pv)fetch(api,{method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify({picks:picks})}).catch(function(){});
      var lines=[];for(var i=0;i<N;i++){var el=root.querySelector('[data-b="'+i+'"][data-sp="'+(picks[i]||0)+'"]');lines.push(names[i]+': '+(el?el.getAttribute('data-name'):'No lights'))}if(HG)lines.push('Garland: '+(picks.g?'yes':'no'));
      location.href='sms:+18039027447?&body='+encodeURIComponent("Hi Jude, it's ${esc(first).replace(/["'\\]/g, '')}. I accept my bush lights quote ("+m(r.t)+' a season): '+lines.join(', ')+'. Please send my quote to sign.')}});
  document.getElementById('hjb-big').addEventListener('click',function(){this.style.display='none'});
  sync();
})();`;
  return { card, css, js };
}
