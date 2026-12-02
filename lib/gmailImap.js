import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { simpleParser } from 'mailparser';

// Personal Gmail over IMAP/SMTP with an app password (no Google sign-in app needed, never expires).
// Env: PERSONAL_GMAIL_USER, PERSONAL_GMAIL_APP_PASSWORD (16 chars from myaccount.google.com/apppasswords).
// Uses Gmail's IMAP extensions: X-GM-THRID (thread id), X-GM-LABELS (archive = drop the \Inbox label),
// and X-GM-RAW (Gmail search, for Promotions/Social/Updates/Forums).

export function personalAccount() {
  const user = String(process.env.PERSONAL_GMAIL_USER || '').trim().toLowerCase();
  const pass = String(process.env.PERSONAL_GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  return user && pass && !/PUT/i.test(pass) ? { user, pass } : null;
}
export const isPersonal = (account) => personalAccount()?.user === String(account || '').toLowerCase();

async function withClient(fn) {
  const acct = personalAccount();
  if (!acct) throw Object.assign(new Error('Personal Gmail app password is not set on the Hub server.'), { status: 503, setup: true });
  const client = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: acct.user, pass: acct.pass }, logger: false });
  try {
    await client.connect();
  } catch (e) {
    throw Object.assign(new Error(/auth|credential|invalid/i.test(e.message || '') ? 'Gmail rejected the app password. Make a new one and paste it in again.' : `Couldn't reach Gmail: ${e.message}`), { status: 502 });
  }
  try { return await fn(client, acct); } finally { await client.logout().catch(() => {}); }
}

async function allMailPath(client) {
  const boxes = await client.list();
  return boxes.find((b) => b.specialUse === '\\All')?.path || '[Gmail]/All Mail';
}

const addrOf = (a) => (a?.address || '').toLowerCase();
const nameOf = (a) => a?.name || a?.address || '';
const fmtAddr = (a) => (a ? (a.name ? `${a.name} <${a.address}>` : a.address) : '');

function stripQuoted(text) {
  const cut = text.search(/\n(On .{5,200}wrote:|-{2,}\s*Original Message|From: .+\nSent: )/i);
  const t = cut > 0 ? text.slice(0, cut) : text;
  return t.split('\n').filter((l) => !/^>/.test(l)).join('\n').trim();
}

// Inbox threads, newest first, in the same shape the Gmail API version returns.
// With gmraw (e.g. 'label:"Waiting"'): the same list, but searched across All Mail.
export async function imapInbox(gmraw = '') {
  return withClient(async (client, acct) => {
    const lock = await client.getMailboxLock(gmraw ? await allMailPath(client) : 'INBOX');
    try {
      const uids = (await client.search(gmraw ? { gmraw } : { all: true }, { uid: true })) || [];
      const recent = uids.slice(-120); // newest 120 messages in the inbox
      if (!recent.length) return [];
      const catUids = new Set((await client.search({ gmraw: 'category:promotions OR category:social OR category:updates OR category:forums' }, { uid: true }).catch(() => [])) || []);
      const byThread = new Map();
      for await (const m of client.fetch(recent, { uid: true, envelope: true, flags: true, labels: true, threadId: true, internalDate: true, headers: ['list-unsubscribe'], source: { start: 0, maxLength: 6000 } }, { uid: true })) {
        const tid = String(m.threadId || m.uid);
        let snippet = '';
        try { const p = await simpleParser(m.source); snippet = (p.text || '').replace(/\s+/g, ' ').trim().slice(0, 180); } catch { /* partial message */ }
        const from = m.envelope?.from?.[0];
        const item = {
          uid: m.uid, at: new Date(m.internalDate || m.envelope?.date || Date.now()).toISOString(),
          from, to: m.envelope?.to?.[0], subject: m.envelope?.subject || '(no subject)',
          unread: !m.flags?.has('\\Seen'), cat: catUids.has(m.uid), gl: [...(m.labels || [])].map(String),
          unsubscribe: /list-unsubscribe/i.test(String(m.headers || '')), snippet,
        };
        const t = byThread.get(tid) || { id: tid, msgs: [] };
        t.msgs.push(item);
        byThread.set(tid, t);
      }
      const out = [];
      for (const t of byThread.values()) {
        t.msgs.sort((a, b) => new Date(a.at) - new Date(b.at));
        const last = t.msgs[t.msgs.length - 1];
        const other = t.msgs.map((x) => x.from).find((f) => addrOf(f) !== acct.user) || last.to;
        out.push({
          id: t.id,
          subject: t.msgs[0].subject,
          lastFrom: fmtAddr(last.from),
          fromName: nameOf(last.from),
          contact: nameOf(other),
          snippet: last.snippet,
          at: last.at,
          count: t.msgs.length,
          unread: t.msgs.some((x) => x.unread),
          labels: t.msgs.some((x) => x.cat) ? ['CATEGORY_PROMOTIONS'] : [],
          gl: [...new Set(t.msgs.flatMap((x) => x.gl || []))],
          unsubscribe: t.msgs.some((x) => x.unsubscribe),
        });
      }
      return out.sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 75);
    } finally { lock.release(); }
  });
}

// A whole thread (your replies included) from All Mail.
export async function imapThread(threadId) {
  return withClient(async (client, acct) => {
    const lock = await client.getMailboxLock(await allMailPath(client));
    try {
      const uids = (await client.search({ threadId: String(threadId) }, { uid: true })) || [];
      const msgs = [];
      for await (const m of client.fetch(uids.slice(-30), { uid: true, source: true, internalDate: true }, { uid: true })) {
        const p = await simpleParser(m.source);
        const from = p.from?.value?.[0];
        const full = (p.text || (p.html ? p.html.replace(/<[^>]+>/g, ' ') : '')).trim();
        msgs.push({
          id: String(m.uid),
          from: fmtAddr(from), fromName: nameOf(from), mine: addrOf(from) === acct.user,
          to: p.to?.text || '', subject: p.subject || '',
          messageId: p.messageId ? `<${p.messageId.replace(/^<|>$/g, '')}>` : '',
          references: Array.isArray(p.references) ? p.references.join(' ') : (p.references || ''),
          at: new Date(m.internalDate || p.date || Date.now()).toISOString(),
          text: (stripQuoted(full) || full).slice(0, 20000),
          html: typeof p.html === 'string' && p.html.length < 400000 ? p.html : '',
          attachments: [],
        });
      }
      msgs.sort((a, b) => new Date(a.at) - new Date(b.at));
      return { id: String(threadId), messages: msgs };
    } finally { lock.release(); }
  });
}

// Archive = remove the \Inbox label from every message in the thread. undo puts it back.
export async function imapArchive(threadIds, undo = false) {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock(await allMailPath(client));
    let failed = 0;
    try {
      for (const tid of threadIds) {
        try {
          const uids = (await client.search({ threadId: String(tid) }, { uid: true })) || [];
          if (!uids.length) continue;
          if (undo) await client.messageFlagsAdd(uids, ['\\Inbox'], { uid: true, useLabels: true });
          else await client.messageFlagsRemove(uids, ['\\Inbox'], { uid: true, useLabels: true });
        } catch { failed++; }
      }
    } finally { lock.release(); }
    return { ok: true, failed };
  });
}

// Move whole threads to Gmail's Trash (Gmail empties it after 30 days); undo brings them back to the inbox.
export async function imapTrash(threadIds, undo = false) {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock(await allMailPath(client));
    let failed = 0;
    try {
      for (const tid of threadIds) {
        try {
          const uids = (await client.search({ threadId: String(tid) }, { uid: true })) || [];
          if (!uids.length) continue;
          if (undo) { await client.messageFlagsRemove(uids, ['\\Trash'], { uid: true, useLabels: true }); await client.messageFlagsAdd(uids, ['\\Inbox'], { uid: true, useLabels: true }); }
          else await client.messageFlagsAdd(uids, ['\\Trash'], { uid: true, useLabels: true });
        } catch { failed++; }
      }
    } finally { lock.release(); }
    return { ok: true, failed };
  });
}

// Your own Gmail labels (folder names, minus Gmail's system ones).
// Unsubscribe info for a thread's newest message: { from, unsub, unsubPost }.
export async function imapUnsubInfo(threadId) {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock(await allMailPath(client));
    try {
      const uids = (await client.search({ threadId: String(threadId) }, { uid: true })) || [];
      if (!uids.length) return {};
      let out = {};
      for await (const m of client.fetch(uids.slice(-3), { uid: true, envelope: true, headers: ['list-unsubscribe', 'list-unsubscribe-post'] }, { uid: true })) {
        const h = String(m.headers || '');
        const get = (n) => (h.replace(/\r?\n[ \t]+/g, ' ').match(new RegExp(`^${n}:(.*)$`, 'im')) || [])[1]?.trim() || '';
        const from = addrOf(m.envelope?.from?.[0]);
        if (get('list-unsubscribe')) out = { from, name: nameOf(m.envelope?.from?.[0]), unsub: get('list-unsubscribe'), unsubPost: get('list-unsubscribe-post') };
        else if (!out.from) out = { from, name: nameOf(m.envelope?.from?.[0]) };
      }
      return out;
    } finally { lock.release(); }
  });
}
// Archive everything in the inbox from one sender. Returns how many.
export async function imapArchiveFrom(sender) {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = (await client.search({ gmraw: `from:${sender}` }, { uid: true })) || [];
      if (uids.length) await client.messageMove(uids, await allMailPath(client), { uid: true });
      return uids.length;
    } finally { lock.release(); }
  });
}

// How many emails each label has (for the Mail sidebar): { [path]: count }.
export async function imapLabelCounts(paths) {
  return withClient(async (client) => {
    const out = {};
    for (const p of paths) { try { const st = await client.status(p, { messages: true }); out[p] = st.messages || 0; } catch { out[p] = 0; } }
    return out;
  });
}

// Make a Gmail label (no-op if it exists).
export async function imapMakeLabel(name) {
  return withClient(async (client) => {
    const list = await client.list();
    if (list.some((b) => b.path === name)) return { ok: true, made: false };
    await client.mailboxCreate(name);
    return { ok: true, made: true };
  });
}

export async function imapLabels() {
  return withClient(async (client) => {
    const list = await client.list();
    return list.filter((b) => !b.specialUse && !/^\[Gmail\]|^INBOX$/i.test(b.path)).map((b) => b.path);
  });
}

// Add (or remove) one Gmail label on whole threads.
export async function imapTag(threadIds, name, remove = false) {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock(await allMailPath(client));
    let failed = 0;
    try {
      for (const tid of threadIds) {
        try {
          const uids = (await client.search({ threadId: String(tid) }, { uid: true })) || [];
          if (!uids.length) continue;
          if (remove) await client.messageFlagsRemove(uids, [name], { uid: true, useLabels: true });
          else await client.messageFlagsAdd(uids, [name], { uid: true, useLabels: true });
        } catch { failed++; }
      }
    } finally { lock.release(); }
    return { ok: true, failed };
  });
}

export async function imapSend({ to, subject, inReplyTo, references, content }) {
  const acct = personalAccount();
  if (!acct) throw Object.assign(new Error('Personal Gmail app password is not set on the Hub server.'), { status: 503, setup: true });
  const tx = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: acct.user, pass: acct.pass } });
  const info = await tx.sendMail({
    from: acct.user, to, subject: /^re:/i.test(subject || '') ? subject : `Re: ${subject || ''}`,
    text: content, ...(inReplyTo ? { inReplyTo, references: [references, inReplyTo].filter(Boolean).join(' ') } : {}),
  });
  return { ok: true, id: info.messageId };
}

// Gmail search over the personal account (X-GM-RAW): newest first, with each message's text.
// Used by the Material page's order scan (orders + "delivered" emails can land here too).
export async function imapSearch(gmraw, max = 60) {
  if (!personalAccount()) return [];
  return withClient(async (client) => {
    const lock = await client.getMailboxLock(await allMailPath(client));
    try {
      const uids = ((await client.search({ gmraw }, { uid: true })) || []).slice(-max);
      const out = [];
      if (!uids.length) return out;
      for await (const m of client.fetch(uids, { uid: true, envelope: true, internalDate: true, source: { start: 0, maxLength: 200000 } }, { uid: true })) {
        let text = '';
        try { const p = await simpleParser(m.source); text = p.text || (p.html ? String(p.html).replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&') : ''); } catch { /* partial */ }
        out.push({ id: `p${m.uid}`, subject: m.envelope?.subject || '', from: nameOf(m.envelope?.from?.[0]), at: new Date(m.internalDate || Date.now()).getTime(), text });
      }
      return out.sort((a, b) => b.at - a.at);
    } finally { lock.release(); }
  });
}
