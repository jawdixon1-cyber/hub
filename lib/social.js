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
  const { data = [] } = await graph('/me/accounts', { params: { fields: 'id,name,access_token,instagram_business_account{id,username,profile_picture_url}' } });
  const list = [];
  for (const p of data) {
    list.push({ platform: 'facebook', id: p.id, name: p.name, token: p.access_token });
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

// Past videos + their numbers, from every connected channel (for Analytics).
export async function pastVideos() {
  const accounts = await socialAccounts();
  const rows = [];
  for (const a of accounts) {
    if (a.platform === 'instagram') {
      const { data = [] } = await graph(`/${a.id}/media`, { token: a.token, params: { fields: 'id,caption,media_type,media_product_type,timestamp,like_count,comments_count,permalink,thumbnail_url,media_url', limit: '100' } });
      for (const m of data) {
        const isVid = m.media_type === 'VIDEO' || m.media_product_type === 'REELS';
        let ins = {};
        if (isVid) {
          const r = await graph(`/${m.id}/insights`, { token: a.token, params: { metric: 'views,reach,saved,shares,total_interactions,ig_reels_avg_watch_time' } }).catch(() => ({ data: [] }));
          ins = Object.fromEntries((r.data || []).map((x) => [x.name, x.values?.[0]?.value ?? 0]));
        }
        rows.push({ platform: 'instagram', account: a.name, id: m.id, kind: m.media_product_type === 'REELS' ? 'Reel' : m.media_type === 'VIDEO' ? 'Video' : m.media_type === 'CAROUSEL_ALBUM' ? 'Carousel' : 'Photo',
          caption: m.caption || '', date: m.timestamp, url: m.permalink, thumb: m.thumbnail_url || (m.media_type === 'IMAGE' ? m.media_url : ''),
          views: ins.views ?? null, reach: ins.reach ?? null, likes: m.like_count ?? 0, comments: m.comments_count ?? 0, shares: ins.shares ?? null, saves: ins.saved ?? null,
          avgWatch: ins.ig_reels_avg_watch_time ? Math.round(ins.ig_reels_avg_watch_time / 100) / 10 : null });
      }
    }
    if (a.platform === 'facebook') {
      const { data = [] } = await graph(`/${a.id}/videos`, { token: a.token, params: { fields: 'id,description,title,created_time,length,permalink_url,picture,views', limit: '100' } }).catch(() => ({ data: [] }));
      for (const v of data) {
        const r = await graph(`/${v.id}/video_insights`, { token: a.token, params: { metric: 'total_video_views,total_video_avg_time_watched' } }).catch(() => ({ data: [] }));
        const ins = Object.fromEntries((r.data || []).map((x) => [x.name, x.values?.[0]?.value ?? 0]));
        rows.push({ platform: 'facebook', account: a.name, id: v.id, kind: 'Video', caption: v.description || v.title || '', date: v.created_time,
          url: v.permalink_url ? `https://www.facebook.com${v.permalink_url}` : '', thumb: v.picture || '',
          views: ins.total_video_views ?? v.views ?? null, reach: null, likes: null, comments: null, shares: null, saves: null,
          avgWatch: ins.total_video_avg_time_watched ? Math.round(ins.total_video_avg_time_watched / 100) / 10 : null, length: v.length ? Math.round(v.length) : null });
      }
    }
  }
  return rows.sort((x, y) => new Date(y.date) - new Date(x.date));
}
