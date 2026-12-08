// Social auto-posting: Facebook Page + Instagram (Reels) through the Meta Graph API.
// Auth: META_SYSTEM_TOKEN = the "Hub Poster" system-user token (never expires) from Jude's business portfolio.
// Posts are kept in app_state social-posts = [{ id, ideaId, title, videoUrl, captions, platforms, at, status, results }].
import { getSupabaseAdmin } from './supabaseAdmin.js';

const G = 'https://graph.facebook.com/v25.0';
const KEY = 'social-posts';

async function graph(path, { method = 'GET', params = {}, token } = {}) {
  const t = token || process.env.META_SYSTEM_TOKEN;
  if (!t) throw Object.assign(new Error('META_SYSTEM_TOKEN is not set on the Hub server yet.'), { setup: true });
  const qs = new URLSearchParams({ ...params, access_token: t });
  const r = await fetch(method === 'GET' ? `${G}${path}?${qs}` : `${G}${path}`, {
    method, ...(method === 'GET' ? {} : { body: qs, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
    signal: AbortSignal.timeout(30000),
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok || b.error) throw new Error(b.error?.error_user_msg || b.error?.message || `Meta error ${r.status}`);
  return b;
}

// The Facebook Page(s) and Instagram account(s) the Hub can post to.
let acctCache = null;
export async function socialAccounts(fresh = false) {
  if (acctCache && !fresh && Date.now() - acctCache.at < 10 * 60e3) return acctCache.list;
  const { data = [] } = await graph('/me/accounts', { params: { fields: 'id,name,access_token,picture.type(large){url},instagram_business_account{id,username,profile_picture_url}' } });
  const list = [];
  for (const p of data) {
    list.push({ platform: 'facebook', id: p.id, name: p.name, pic: p.picture?.data?.url, token: p.access_token });
    const ig = p.instagram_business_account;
    if (ig) list.push({ platform: 'instagram', id: ig.id, name: `@${ig.username}`, pic: ig.profile_picture_url, token: p.access_token });
  }
  acctCache = { at: Date.now(), list };
  return list;
}
export const publicAccounts = (list) => list.map(({ token, ...a }) => a);

async function loadPosts(db) {
  const { data } = await db.from('app_state').select('value').eq('key', KEY).maybeSingle();
  return Array.isArray(data?.value) ? data.value : [];
}
async function savePosts(db, list) {
  const org = (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
  await db.from('app_state').upsert({ key: KEY, value: list.slice(0, 300), ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
}
export async function listPosts() { return loadPosts(getSupabaseAdmin()); }

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// One platform, one step. Instagram is two steps: make a container (Meta downloads the video), then publish it.
async function runTarget(post, t, accounts) {
  const acct = accounts.find((a) => a.platform === t.platform && a.id === t.accountId);
  if (!acct) throw new Error(`Account ${t.accountId} isn't connected any more.`);
  const cap = (post.captions || {})[t.platform] || post.caption || '';
  if (t.platform === 'facebook') {
    // Test mode: uploads as an unpublished (hidden) video only Jude can see in Meta Business Suite.
    const r = await graph(`/${acct.id}/videos`, { method: 'POST', token: acct.token, params: { file_url: post.videoUrl, description: cap, ...(post.title ? { title: post.title.slice(0, 100) } : {}), ...(post.test ? { published: 'false' } : {}) } });
    return { status: post.test ? 'tested' : 'posted', postId: r.id, url: post.test ? 'https://business.facebook.com/latest/content_calendar' : `https://www.facebook.com/${r.id}` };
  }
  if (t.platform === 'instagram') {
    let container = t.containerId;
    if (!container) {
      const r = await graph(`/${acct.id}/media`, { method: 'POST', token: acct.token, params: { media_type: 'REELS', video_url: post.videoUrl, caption: cap, share_to_feed: 'true' } });
      container = r.id;
    }
    // Meta processes the video first (usually 10–60s). Wait a bit here; if not ready, the next check finishes it.
    for (let i = 0; i < 8; i++) {
      const s = await graph(`/${container}`, { token: acct.token, params: { fields: 'status_code,status' } });
      if (s.status_code === 'FINISHED' && post.test) return { status: 'tested', containerId: container, url: '' }; // test: ready to publish, stop here
      if (s.status_code === 'FINISHED') {
        const pub = await graph(`/${acct.id}/media_publish`, { method: 'POST', token: acct.token, params: { creation_id: container } });
        const m = await graph(`/${pub.id}`, { token: acct.token, params: { fields: 'permalink' } }).catch(() => ({}));
        return { status: 'posted', postId: pub.id, url: m.permalink || '' };
      }
      if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram couldn't process the video (${s.status || s.status_code}). Reels need MP4, 3–90s, 9:16.`);
      await sleep(4000);
    }
    return { status: 'processing', containerId: container };
  }
  throw new Error(`${t.platform} isn't set up yet.`);
}

// Run every due target of one post. Returns the updated post.
async function runPost(post, accounts) {
  const targets = [];
  for (const t of post.targets) {
    if (t.status === 'posted' || t.status === 'failed' || t.status === 'tested') { targets.push(t); continue; }
    try { targets.push({ ...t, ...(await runTarget(post, t, accounts)), error: '' }); }
    catch (e) { targets.push({ ...t, status: (t.tries || 0) >= 2 ? 'failed' : 'retry', tries: (t.tries || 0) + 1, error: e.message }); }
  }
  const all = targets.map((t) => t.status);
  const ok = (s) => s === 'posted' || s === 'tested';
  const status = all.every(ok) ? (post.test ? 'tested' : 'posted') : all.every((s) => ok(s) || s === 'failed') ? (all.some(ok) ? 'partly' : 'failed') : 'working';
  return { ...post, targets, status, ranAt: new Date().toISOString() };
}

// New post: { ideaId, title, videoUrl, captions, targets:[{platform, accountId}], at? (ISO, empty = now) }
export async function createPost(input) {
  const db = getSupabaseAdmin();
  if (!/^https:\/\//.test(input.videoUrl || '')) throw new Error('Upload the video first.');
  const targets = (input.targets || []).filter((t) => t.platform && t.accountId).map((t) => ({ platform: t.platform, accountId: String(t.accountId), status: 'queued' }));
  if (!targets.length) throw new Error('Pick at least one account.');
  let post = { id: `sp-${Date.now().toString(36)}`, ideaId: input.ideaId || '', title: String(input.title || '').slice(0, 200), videoUrl: input.videoUrl, captions: input.captions || {}, targets, test: !!input.test, at: input.test ? new Date().toISOString() : input.at || new Date().toISOString(), createdAt: new Date().toISOString(), status: 'scheduled' };
  if (new Date(post.at) <= new Date(Date.now() + 60e3)) post = await runPost(post, await socialAccounts());
  await savePosts(db, [post, ...(await loadPosts(db))]);
  return post;
}

// Finish anything due or still processing (called by the Social page while open, and by the daily cron).
export async function processDue() {
  const db = getSupabaseAdmin();
  const list = await loadPosts(db);
  const due = list.filter((p) => ['scheduled', 'working'].includes(p.status) && new Date(p.at) <= new Date());
  if (!due.length) return { ran: 0, posts: list };
  const accounts = await socialAccounts();
  const done = {};
  for (const p of due.slice(0, 5)) done[p.id] = await runPost(p, accounts);
  const fresh = await loadPosts(db); // re-read: don't clobber posts made meanwhile
  const merged = fresh.map((p) => done[p.id] || p);
  await savePosts(db, merged);
  return { ran: Object.keys(done).length, posts: merged };
}

export async function cancelPost(id) {
  const db = getSupabaseAdmin();
  const list = await loadPosts(db);
  await savePosts(db, list.filter((p) => !(p.id === id && p.status === 'scheduled')));
}

async function poolMap(items, size, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (i < items.length) { const n = i++; out[n] = await fn(items[n]); } }));
  return out;
}

// Saved snapshot (app_state social-stats) so Analytics opens instantly; refreshed in the background.
export async function cachedVideos() {
  const { data } = await getSupabaseAdmin().from('app_state').select('value').eq('key', 'social-stats').maybeSingle();
  return data?.value || null;
}
export async function refreshVideos() {
  const videos = await pastVideos();
  const db = getSupabaseAdmin();
  const org = (await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle()).data?.org_id;
  const value = { at: new Date().toISOString(), videos };
  await db.from('app_state').upsert({ key: 'social-stats', value, ...(org ? { org_id: org } : {}) }, { onConflict: 'key' });
  await saveVideoRows(db, videos, org).catch((e) => console.error('[social] videos table', e.message));
  return value;
}

// Which Instagram a video came from. The client account is @heyjudeslawncare; any other Instagram
// connected to the Hub's Meta login is Jude's teaching account.
export const CLIENTS_IG = '@heyjudeslawncare';
export const igAccount = (handle) => (String(handle || '').toLowerCase() === CLIENTS_IG ? 'clients' : 'teach');

// Instagram rows → videos table (supabase/migrations/018_videos.sql). hook_type is never sent, so a saved one is kept.
async function saveVideoRows(db, videos, org) {
  const now = new Date().toISOString();
  const rows = videos.filter((v) => v.platform === 'instagram' && v.id).map((v) => ({
    id: String(v.id), ...(org ? { org_id: org } : {}), platform: 'instagram', ig_user: v.account, account: igAccount(v.account), kind: v.kind,
    posted_at: v.date || null, caption: v.caption || '', url: v.url || '', thumb: v.thumb || '',
    views: v.views, reach: v.reach, likes: v.likes, comments: v.comments, shares: v.shares, saves: v.saves, avg_watch: v.avgWatch, synced_at: now,
  }));
  if (!rows.length) return;
  const { error } = await db.from('videos').upsert(rows, { onConflict: 'id' });
  if (error) throw new Error(error.message);
}

// Past videos + their numbers, from every connected channel (for Analytics).
export async function pastVideos() {
  const accounts = await socialAccounts();
  const rows = [];
  await Promise.all(accounts.map(async (a) => {
    if (a.platform === 'instagram') {
      const { data = [] } = await graph(`/${a.id}/media`, { token: a.token, params: { fields: 'id,caption,media_type,media_product_type,timestamp,like_count,comments_count,permalink,thumbnail_url,media_url', limit: '100' } });
      rows.push(...await poolMap(data, 10, async (m) => {
        const isVid = m.media_type === 'VIDEO' || m.media_product_type === 'REELS';
        let ins = {};
        if (isVid) {
          const r = await graph(`/${m.id}/insights`, { token: a.token, params: { metric: 'views,reach,saved,shares,total_interactions,ig_reels_avg_watch_time' } }).catch(() => ({ data: [] }));
          ins = Object.fromEntries((r.data || []).map((x) => [x.name, x.values?.[0]?.value ?? 0]));
        }
        return ({ platform: 'instagram', account: a.name, id: m.id, kind: m.media_product_type === 'REELS' ? 'Reel' : m.media_type === 'VIDEO' ? 'Video' : m.media_type === 'CAROUSEL_ALBUM' ? 'Carousel' : 'Photo',
          caption: m.caption || '', date: m.timestamp, url: m.permalink, thumb: m.thumbnail_url || (m.media_type === 'IMAGE' ? m.media_url : ''), src: isVid ? m.media_url || '' : '',
          views: ins.views ?? null, reach: ins.reach ?? null, likes: m.like_count ?? 0, comments: m.comments_count ?? 0, shares: ins.shares ?? null, saves: ins.saved ?? null,
          avgWatch: ins.ig_reels_avg_watch_time ? Math.round(ins.ig_reels_avg_watch_time / 100) / 10 : null });
      }));
    }
    if (a.platform === 'facebook') {
      const { data = [] } = await graph(`/${a.id}/videos`, { token: a.token, params: { fields: 'id,post_id,source,description,title,created_time,length,permalink_url,picture,likes.summary(true).limit(0),comments.summary(true).limit(0)', limit: '100' } }).catch(() => ({ data: [] }));
      rows.push(...await poolMap(data, 10, async (v) => {
        // Facebook gives a different set per video type (Reels vs regular), so ask for all and read what's there.
        const pid = v.post_id ? `${a.id}_${String(v.post_id).split('_').pop()}` : '';
        const [r, pr, po] = await Promise.all([
          graph(`/${v.id}/video_insights`, { token: a.token }).catch(() => ({ data: [] })),
          // Reach lives on the post, not the video: Meta now calls it "unique viewers".
          pid ? graph(`/${pid}/insights`, { token: a.token, params: { metric: 'post_total_media_view_unique,post_media_view,post_reactions_by_type_total' } }).catch(() => ({ data: [] })) : { data: [] },
          // What people see on the post itself (needs pages_read_user_content): reactions, comments, shares.
          pid ? graph(`/${pid}`, { token: a.token, params: { fields: 'reactions.summary(total_count).limit(0),comments.summary(true).limit(0),shares' } }).catch(() => null) : null,
        ]);
        const post = {}; for (const m of pr.data || []) if (post[m.name] == null) post[m.name] = m.values?.[0]?.value;
        const reach = post.post_total_media_view_unique ?? null;
        // Same numbers Facebook shows on the post: all reactions (likes + hearts + …) and "Views".
        const reactions = post.post_reactions_by_type_total ? Object.values(post.post_reactions_by_type_total).reduce((t, n) => t + (Number(n) || 0), 0) : null;
        const ins = Object.fromEntries((r.data || []).map((x) => [x.name, x.values?.[0]?.value]));
        const ret = ins.post_video_retention_graph || ins.total_video_retention_graph || null;
        const share = ins.post_video_social_actions ? (ins.post_video_social_actions.SHARE ?? 0) : ins.total_video_stories_by_action_type?.share ?? null;
        const avgMs = ins.post_video_avg_time_watched ?? ins.total_video_avg_time_watched ?? null;
        return ({ platform: 'facebook', account: a.name, id: v.id, kind: ins.fb_reels_total_plays != null ? 'Reel' : 'Video', caption: v.description || v.title || '', date: v.created_time,
          url: v.permalink_url ? `https://www.facebook.com${v.permalink_url}` : '', thumb: v.picture || '', src: v.source || '',
          views: post.post_media_view ?? ins.fb_reels_total_plays ?? ins.total_video_views ?? null, reach: reach ?? ins.total_video_impressions_unique ?? null,
          likes: po?.reactions?.summary?.total_count ?? reactions ?? v.likes?.summary?.total_count ?? null,
          comments: po?.comments?.summary?.total_count ?? v.comments?.summary?.total_count ?? null,
          shares: po ? (po.shares?.count ?? 0) : share, saves: null,
          avgWatch: avgMs != null ? Math.round(avgMs / 100) / 10 : null, length: v.length ? Math.round(v.length) : null,
          // Retention graph is keyed by second: share of viewers still watching at the halfway point.
          hold3: ret && v.length ? (() => { const k = Object.keys(ret).map(Number).filter((n) => n <= v.length / 2).pop(); return k != null && ret[k] != null ? Math.round(ret[k] * 100) : null; })() : null });
      }));
    }
  }));
  return rows.sort((x, y) => new Date(y.date) - new Date(x.date));
}
