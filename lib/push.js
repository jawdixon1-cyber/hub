// Hub push notifications (web push to the owner's phone/computer). No texts, no Twilio.
// Subscriptions live in app_state push-subs = [{ endpoint, keys, at, ua }].
// Keys: VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY env vars.
import * as webpushNs from 'web-push';
const webpush = webpushNs.default || webpushNs; // works whether the bundler sees it as CommonJS or ESM
import { getSupabaseAdmin } from './supabaseAdmin.js';

let ready = false;
function setup() {
  if (ready) return true;
  const pub = process.env.VAPID_PUBLIC_KEY; const priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return false;
  webpush.setVapidDetails('mailto:hello@heyjudeslawncare.com', pub, priv);
  ready = true;
  return true;
}

export async function getSubs(db = getSupabaseAdmin()) {
  const { data } = await db.from('app_state').select('value').eq('key', 'push-subs').maybeSingle();
  return Array.isArray(data?.value) ? data.value : [];
}

export async function saveSub(sub, ua = '') {
  if (!sub?.endpoint || !sub?.keys?.p256dh) throw new Error('Bad subscription');
  const db = getSupabaseAdmin();
  const subs = (await getSubs(db)).filter((s) => s.endpoint !== sub.endpoint);
  subs.push({ endpoint: sub.endpoint, keys: sub.keys, at: new Date().toISOString(), ua: String(ua).slice(0, 120) });
  const { data: anyRow } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
  await db.from('app_state').upsert({ key: 'push-subs', value: subs.slice(-20), ...(anyRow?.org_id ? { org_id: anyRow.org_id } : {}) }, { onConflict: 'key' });
}

// Send to every saved device. Never throws; drops devices that unsubscribed. Waits at most ~4s.
// Every notification also goes in the Hub's bell log (app_state notif-log, newest first, last 300).
async function logNotif(db, n) {
  try {
    const { data } = await db.from('app_state').select('value, org_id').eq('key', 'notif-log').maybeSingle();
    const list = [n, ...(Array.isArray(data?.value) ? data.value : [])].slice(0, 300);
    if (data) await db.from('app_state').update({ value: list }).eq('key', 'notif-log');
    else {
      const { data: anyRow } = await db.from('app_state').select('org_id').not('org_id', 'is', null).limit(1).maybeSingle();
      await db.from('app_state').insert({ key: 'notif-log', value: list, ...(anyRow?.org_id ? { org_id: anyRow.org_id } : {}) });
    }
  } catch { /* the log never blocks a push */ }
}

export async function sendPush({ title, body, url = '/', tag } = {}) {
  const at = new Date().toISOString();
  try { await logNotif(getSupabaseAdmin(), { at, title: String(title || ''), body: String(body || '').slice(0, 400), url }); } catch { /* ignore */ }
  try {
    if (!setup()) return { sent: 0, error: 'no VAPID keys' };
    const db = getSupabaseAdmin();
    const subs = await getSubs(db);
    if (!subs.length) return { sent: 0 };
    const payload = JSON.stringify({ title, body, url, tag });
    const dead = [];
    let sent = 0;
    await Promise.race([
      Promise.all(subs.map((s) => webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 3600 })
        .then(() => { sent += 1; })
        .catch((e) => { if (e?.statusCode === 404 || e?.statusCode === 410) dead.push(s.endpoint); }))),
      new Promise((r) => setTimeout(r, 4000)),
    ]);
    if (dead.length) await db.from('app_state').update({ value: subs.filter((s) => !dead.includes(s.endpoint)) }).eq('key', 'push-subs');
    return { sent };
  } catch (e) {
    return { sent: 0, error: e.message };
  }
}
