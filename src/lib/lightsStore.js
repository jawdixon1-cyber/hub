// Saved Christmas-lights quotes.
//
// Cloud (synced to every device) in the app_state table, two rows per quote:
//   lq-meta:<id>  every field except photos + a small cover photo (gallery / dashboard)
//   lq-data:<id>  just the photos: { angles, previews } (loaded when a quote is opened)
// The "draft" (quote in progress on this device) and the prep folder stay in
// this browser's IndexedDB. IndexedDB also keeps a local copy of each quote so
// the page works offline and opens instantly.

import { supabase } from './supabase';

const DB = 'hub-lights';
const STORE = 'quotes';
export const DRAFT_ID = 'draft';
const FOLDER_ID = 'prep-folder'; // the folder ChatGPT prep files get saved into
const META = 'lq-meta:';
const DATA = 'lq-data:';
const NIGHT = 'lq-night:'; // night photo on its own small row, so it saves even when the big photos row is slow

let orgId = null;
export const setLightsOrg = (id) => { if (id) orgId = id; };

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(out?.result ?? out);
    t.onerror = () => reject(t.error);
  });
}
const localPut = (q) => tx('readwrite', (s) => s.put(q));
const localGet = (id) => tx('readonly', (s) => s.get(id));
const localDel = (id) => tx('readwrite', (s) => s.delete(id));
const localAll = () => tx('readonly', (s) => s.getAll());

const isCloud = (id) => id && id !== DRAFT_ID && id !== FOLDER_ID;

// Small cover photo for the gallery (show photo first, then any photo).
function coverOf(q) {
  const sides = q.angles || [];
  return q.previews?.[0]?.image || sides.find((a) => a.ai?.image)?.ai.image
    || sides.find((a) => a.show && a.plain)?.plain || sides.find((a) => a.plain)?.plain || '';
}
function shrink(src, max = 420) {
  if (!src || typeof document === 'undefined') return Promise.resolve(src || '');
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', 0.7));
    };
    img.onerror = () => resolve('');
    img.src = src;
  });
}
// The meta row stays small (no photos) so the quotes list loads fast. The gallery's cover photo
// lives in its own row (lq-cover:<id>) — covers were 298 KB of the 312 KB list (2026-11-13).
const COVER = 'lq-cover:';
function metaOf(q) {
  const { angles, previews, powerPhoto, nightPhoto, cover, ...rest } = q; // eslint-disable-line no-unused-vars
  return { ...rest, sides: (angles || []).filter((a) => a.plain).length };
}
const lastCover = new Map();

async function upsert(rows) {
  const payload = rows.map((r) => ({ ...r, ...(orgId ? { org_id: orgId } : {}) }));
  const { error } = await supabase.from('app_state').upsert(payload, { onConflict: 'key' });
  if (error) throw error;
}

// The photos row uploads when anything in it changes (photos, lines, show flags);
// photos are fingerprinted so big images aren't compared in full.
const lastPhotos = new Map();
const fp = (x) => (x ? `${x.length}:${x.slice(-24)}` : '-');
const photoSig = (q) => JSON.stringify([
  (q.angles || []).map(({ plain, marked, ai, ...rest }) => [fp(plain), fp(marked), fp(ai?.image), rest]),
  (q.previews || []).map((p) => [p.id, fp(p.image)]),
  fp(q.powerPhoto),
]);
const lastNight = new Map();

export async function putQuote(q) {
  await localPut(q);
  if (!isCloud(q.id)) return;
  const sig = photoSig(q);
  // Night photo first, by itself (~300 KB) — it lands even if the big photos row below times out.
  const nfp = fp(q.nightPhoto);
  if (lastNight.get(q.id) !== nfp) { await upsert([{ key: NIGHT + q.id, value: { src: q.nightPhoto || '' } }]); lastNight.set(q.id, nfp); }
  // 1) The small stuff first (materials, dates, prices, status…) — lands in a second even when photos are slow.
  await upsert([{ key: META + q.id, value: metaOf(q) }]);
  // 2) Photos (big) on their own. If this times out, the caller retries; the small stuff above is already safe.
  if (lastPhotos.get(q.id) !== sig) {
    await upsert([{ key: DATA + q.id, value: { angles: q.angles || [], previews: q.previews || [], powerPhoto: q.powerPhoto || '' } }]);
    lastPhotos.set(q.id, sig);
  }
  const src = coverOf(q); const cfp = fp(src);
  if (lastCover.get(q.id) !== cfp) { await upsert([{ key: COVER + q.id, value: { cover: await shrink(src) } }]); lastCover.set(q.id, cfp); }
}

// Every save bumps savedAt on the small meta row, so if this device's copy has the
// same savedAt its photos are current: skip downloading the big photos row.
const sameVersion = (local, meta) => local && meta && local.savedAt && local.savedAt === meta.savedAt && Array.isArray(local.angles);
async function fetchPhotos(id) {
  const [{ data, error }, { data: n }] = await Promise.all([
    supabase.from('app_state').select('value').eq('key', DATA + id).maybeSingle(),
    supabase.from('app_state').select('value').eq('key', NIGHT + id).maybeSingle(),
  ]);
  if (error) throw error;
  const v = data?.value || {};
  // Older quotes keep the night photo inside the photos row.
  return { ...v, nightPhoto: n?.value?.src || v.nightPhoto || '' };
}

export async function getQuote(id) {
  if (!isCloud(id)) return localGet(id);
  try {
    const [{ data: metaRow, error }, local] = await Promise.all([
      supabase.from('app_state').select('value').eq('key', META + id).maybeSingle(),
      localGet(id).catch(() => null),
    ]);
    if (error) throw error;
    const meta = metaRow?.value;
    // This device saved newer work that never made it to the cloud (a failed upload):
    // keep it and push it up — never let the older cloud copy overwrite it.
    // …but never push up a copy with FEWER photos than the cloud has (an old device copy wiped 6 of Rob Dance's photos 11-27).
    const localPhotos = (local?.angles || []).filter((a) => a.plain).length;
    if (meta && local?.savedAt && Array.isArray(local.angles) && String(local.savedAt) > String(meta.savedAt || '') && localPhotos >= (Number(meta.sides) || 0)) {
      putQuote(local).catch((e) => console.error('[lights] re-upload of newer local copy failed', e));
      return local;
    }
    const photos = sameVersion(local, meta) ? { angles: local.angles, previews: local.previews, powerPhoto: local.powerPhoto, nightPhoto: local.nightPhoto } : meta ? await fetchPhotos(id) : {};
    if (meta) {
      const { cover, sides, ...rest } = meta; // eslint-disable-line no-unused-vars
      const q = { ...rest, angles: photos.angles || [], previews: photos.previews || [], powerPhoto: photos.powerPhoto || '', nightPhoto: photos.nightPhoto || '' };
      lastPhotos.set(id, photoSig(q));
      lastNight.set(id, fp(q.nightPhoto));
      localPut(q).catch(() => {});
      return q;
    }
  } catch { /* offline — fall back to this device */ }
  return localGet(id);
}

// Quietly download photos for quotes this device doesn't have current, one at a
// time, so opening any quote from the list is instant.
export async function warmQuotes(metas) {
  for (const meta of metas || []) {
    if (!isCloud(meta?.id)) continue;
    try {
      const local = await localGet(meta.id).catch(() => null);
      if (sameVersion(local, meta)) continue;
      if (local?.savedAt && String(local.savedAt) > String(meta.savedAt || '')) continue; // newer here — never overwrite
      const photos = await fetchPhotos(meta.id);
      const { cover, sides, ...rest } = meta; // eslint-disable-line no-unused-vars
      await localPut({ ...rest, angles: photos.angles || [], previews: photos.previews || [], powerPhoto: photos.powerPhoto || '', nightPhoto: photos.nightPhoto || '' });
    } catch { /* try again next time */ }
  }
}

// true / false, or null when offline (can't tell).
// When this quote was last saved in the cloud (by any device), or null when offline / not there.
export async function cloudSavedAt(id) {
  if (!isCloud(id)) return null;
  try {
    const { data, error } = await supabase.from('app_state').select('savedAt:value->>savedAt').eq('key', META + id).maybeSingle();
    if (error) throw error;
    return data?.savedAt || null;
  } catch { return null; }
}

export async function cloudHas(id) {
  if (!isCloud(id)) return null;
  try {
    const { data, error } = await supabase.from('app_state').select('key').eq('key', META + id).maybeSingle();
    if (error) throw error;
    return !!data;
  } catch { return null; }
}

// Change a few fields on a saved quote without touching its photos (e.g. moving a
// job's materials into its quote). Bumps savedAt so every device takes this version.
export async function patchQuoteMeta(id, patch) {
  if (!isCloud(id)) throw new Error('Not a saved quote');
  const { data, error } = await supabase.from('app_state').select('value').eq('key', META + id).maybeSingle();
  if (error) throw error;
  if (!data?.value) throw new Error('Quote not found');
  const savedAt = new Date().toISOString();
  const value = { ...data.value, ...patch, savedAt };
  await upsert([{ key: META + id, value }]);
  const local = await localGet(id).catch(() => null);
  if (local) await localPut({ ...local, ...patch, savedAt }).catch(() => {});
  return value;
}

export async function deleteQuote(id) {
  await localDel(id).catch(() => {});
  if (!isCloud(id)) return;
  await supabase.from('app_state').delete().in('key', [META + id, DATA + id]);
  // Its extras too (before/afters, add-ons, offers, cover, Jobber link) and every photo row.
  await supabase.from('app_state').delete().in('key', [`lq-ba:${id}`, `lq-jq:${id}`, COVER + id]);
  await supabase.from('app_state').delete().like('key', `lq-img:${id}:%`);
}

// Cover photos for the gallery, loaded after the list shows: { quoteId: dataUrl }.
export async function listCovers() {
  const { data, error } = await supabase.from('app_state').select('key, value').like('key', `${COVER}%`);
  if (error) throw error;
  return Object.fromEntries((data || []).map((r) => [r.key.slice(COVER.length), r.value?.cover || '']));
}

// Several parts of the page ask for the list at once; share one request.
let listing = null;
export function listQuotes() {
  if (!listing) listing = listQuotesNow().finally(() => { setTimeout(() => { listing = null; }, 1500); });
  return listing;
}
// Last quote list, kept on this device (no photos) so Jobs / Quotes show right away while the fresh list loads.
const LIST_CACHE = 'lights-quote-list-v1';
export function cachedQuotes() {
  try { const v = JSON.parse(localStorage.getItem(LIST_CACHE) || 'null'); return Array.isArray(v) ? v : null; } catch { return null; }
}
async function listQuotesNow() {
  try {
    const { data, error } = await supabase.from('app_state').select('key, value').like('key', `${META}%`);
    if (error) throw error;
    const list = (data || []).map((r) => r.value).filter(Boolean).sort((a, b) => (b.savedAt || '').localeCompare(a.savedAt || ''));
    try { localStorage.setItem(LIST_CACHE, JSON.stringify(list.map(({ cover, sides, ...rest }) => rest))); } catch { /* full — skip the cache */ } // eslint-disable-line no-unused-vars
    return list;
  } catch {
    const all = await localAll();
    return (all || []).filter((q) => isCloud(q.id)).sort((a, b) => (b.savedAt || '').localeCompare(a.savedAt || ''));
  }
}

// Quotes saved on this device before quotes synced to the account.
export async function localOnlyQuotes() {
  const all = (await localAll()).filter((q) => isCloud(q.id));
  if (!all.length) return [];
  const { data } = await supabase.from('app_state').select('key').like('key', `${META}%`);
  const inCloud = new Set((data || []).map((r) => r.key.slice(META.length)));
  return all.filter((q) => !inCloud.has(q.id));
}

// Remembered folder for "Prep all sides for ChatGPT" (a FileSystemDirectoryHandle).
export const getPrepFolder = () => localGet(FOLDER_ID).then((r) => r?.handle || null);
export const setPrepFolder = (handle) => localPut({ id: FOLDER_ID, handle });

// This device's copy (no network) — used by autosave to keep tracker fields.
export const getLocalQuote = (id) => localGet(id);

// ── Referral links (e.g. Mom's lead form) ──
// Links: [{ token, name }] in greenteam-lightsReferLinks. Her submissions land in
// greenteam-lightsReferrals (written by the server) until you add them to the pipeline.
const REFER_LINKS = 'greenteam-lightsReferLinks';
const REFER_INBOX = 'greenteam-lightsReferrals';
async function readKey(key) {
  const { data, error } = await supabase.from('app_state').select('value').eq('key', key).maybeSingle();
  if (error) throw error;
  return Array.isArray(data?.value) ? data.value : [];
}
export const referLinks = () => readKey(REFER_LINKS);
export const referInbox = () => readKey(REFER_INBOX);
export async function makeReferLink(name) {
  const links = await readKey(REFER_LINKS);
  const b = new Uint8Array(18);
  crypto.getRandomValues(b);
  const token = btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const link = { token, name, made: new Date().toISOString() };
  await upsert([{ key: REFER_LINKS, value: [...links, link] }]);
  return link;
}
// Mark referrals as added to the pipeline (re-reads first so a lead sent meanwhile isn't lost).
export async function markReferAdded(ids) {
  const inbox = await readKey(REFER_INBOX);
  const set = new Set(ids);
  await upsert([{ key: REFER_INBOX, value: inbox.map((r) => (set.has(r.id) ? { ...r, added: true } : r)) }]);
}

// ── Client add-ons + free perks for the Present page ──
// lq-ba:<id> = small row { pairs, addons: [{ id, label, sub, photo: 'lq-img:…', price, strands, on }], perks: [{ title, sub }] }
// Each photo is its own lq-img:<id>:<name> row (big rows time out). Separate from the quote rows so
// the Quoter's autosave never overwrites them.
export async function getExtrasMeta(id) {
  const { data, error } = await supabase.from('app_state').select('value').eq('key', `lq-ba:${id}`).maybeSingle();
  if (error) throw error;
  return data?.value || {};
}
export async function getImages(keys) {
  const want = [...new Set(keys.filter((k) => typeof k === 'string' && k.startsWith('lq-img:')))];
  if (!want.length) return {};
  const { data, error } = await supabase.from('app_state').select('key, value').in('key', want);
  if (error) throw error;
  return Object.fromEntries((data || []).map((r) => [r.key, r.value?.src || '']));
}
// Re-reads before writing so the before/after pairs (and anything else in the row) are kept.
export async function saveExtrasMeta(id, patch) {
  const cur = await getExtrasMeta(id);
  await upsert([{ key: `lq-ba:${id}`, value: { ...cur, ...patch }, updated_at: new Date().toISOString() }]);
}
export async function saveImage(id, name, src) {
  const key = `lq-img:${id}:${name}`;
  await upsert([{ key, value: { src }, updated_at: new Date().toISOString() }]);
  return key;
}

// Team view (crew page) for a saved quote: reuse its crew link, or make one and save it
// to the quote first so the link works the moment it opens.
export async function ensureCrewToken(id, existing) {
  if (existing) return existing;
  const b = new Uint8Array(18);
  crypto.getRandomValues(b);
  const t = btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await patchQuoteMeta(id, { crewToken: t });
  return t;
}

// Opens the team view in a new tab. The tab opens right away (phones block pop-ups
// opened after a wait), then goes to the link once it's ready.
export async function openCrewView(id, existing) {
  const w = window.open('', '_blank');
  try {
    const t = await ensureCrewToken(id, existing);
    if (w) w.location.href = `/crew/${t}`; else window.location.href = `/crew/${t}`;
    return t;
  } catch (e) {
    if (w) w.close();
    throw e;
  }
}
