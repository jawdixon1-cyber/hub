import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Plus, Trash2, Video, GripVertical, Upload, Sparkles, Copy, Check } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAppStore } from '../store/AppStoreContext';
import { useAuth } from '../contexts/AuthContext';

// Social media: video ideas moving Idea → Filmed → Posted, run on the seminar's weekly system
// (Z's Seminar, Canva, Oct 2026): 2 job-site videos, 3 before/afters, 1 testimonial, stories 5+ days
// a week; pick filming jobs ahead with the hook written; one-sentence captions ending in the phone
// number; post to IG + FB + the local FB group and track views.
// Saved in the shared store (greenteam-socialIdeas), merged by id so two tabs can't wipe each other.


// The weekly cadence. Stories count days with at least one story posted.
const FORMATS = {
  story: { label: 'Story', goal: 5, note: 'days this week' },
  video: { label: 'Job video', goal: 2, note: 'at 2 job sites' },
  beforeafter: { label: 'Before/after', goal: 3, note: 'this week' },
  testimonial: { label: 'Testimonial', goal: 1, note: 'if you can get it' },
};

// Christmas lights season (Nov–Dec): the videos that bring in lights calls.
const LIGHTS_IDEAS = [
  { f: 'video', t: 'Day-to-night reveal: same angle, daylight then lights on' },
  { f: 'video', t: 'Install time-lapse: the whole roofline in 20 seconds' },
  { f: 'video', t: 'How we measure your house (lines on the photo)' },
  { f: 'video', t: 'Custom-cut C9s: cutting the wire to fit the roofline' },
  { f: 'beforeafter', t: 'Dark house vs lit house, street name in the caption' },
  { f: 'beforeafter', t: 'Mockup vs the real finished house' },
  { f: 'testimonial', t: "Client's reaction the first time the lights turn on" },
  { f: 'story', t: 'Crew on the roof: "lights going up in [neighborhood] today"' },
  { f: 'story', t: 'Truck and ladders in the driveway' },
  { f: 'story', t: "Lights boxed and labeled for tonight's job" },
  { f: 'story', t: "Drive-by of every house we've lit this year" },
];
const lightsSeason = () => { const m = new Date().getMonth(); return m === 10 || m === 11; };

const PLAYBOOK = [
  { f: 'story', t: 'Crew working: "leaves coming off in [neighborhood] today"' },
  { f: 'story', t: 'Finished job with the yard sign in the shot' },
  { f: 'story', t: 'Quick video of finished work with a call to action' },
  { f: 'story', t: 'Selfie with the crew at the job site' },
  { f: 'story', t: 'The driveway shot: truck, trailer, equipment' },
  { f: 'story', t: 'Business win: new wrap, new machine' },
  { f: 'story', t: "The client's dog, a frog, something fun" },
  { f: 'story', t: 'Happy holidays plus your seasonal service' },
  { f: 'video', t: 'Job walkthrough video' },
  { f: 'video', t: 'How we do it: the process start to finish' },
  { f: 'video', t: 'Time-lapse / video montage' },
  { f: 'video', t: "What neighborhood we're in this week" },
  { f: 'beforeafter', t: 'Before and after with the branded frame' },
  { f: 'beforeafter', t: 'Before and after slideshow' },
  { f: 'testimonial', t: 'Video testimonial: interview a happy client on camera' },
];

const weekStart = () => { const d = new Date(); const day = (d.getDay() + 6) % 7; d.setDate(d.getDate() - day); d.setHours(0, 0, 0, 0); return d; };
const newId = () => `vid-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const dayLabel = (iso) => new Date(iso).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' });

export default function SocialMedia() {
  const ideas = useAppStore((s) => s.socialIdeas) || [];
  const setIdeas = useAppStore((s) => s.setSocialIdeas);
  const [draft, setDraft] = useState('');
  const [tab, setTab] = useState('calendar'); // calendar | queue | sent | ideas | results
  const [channel, setChannel] = useState(''); // '' = all channels, else accountId
  const [editId, setEditId] = useState(null);

  const topOrder = () => Math.min(0, ...ideas.filter((x) => typeof x.order === 'number').map((x) => x.order)) - 1;
  const add = (t = draft, f = 'story', extra = {}) => {
    const title = String(t).trim();
    if (!title) return null;
    const id = newId();
    setIdeas([{ id, title, script: '', link: '', status: 'idea', format: f, order: topOrder(), createdAt: new Date().toISOString(), ...extra }, ...ideas]);
    if (t === draft) setDraft('');
    return id;
  };
  const patch = (id, p) => setIdeas(ideas.map((i) => (i.id === id ? { ...i, ...p, updatedAt: new Date().toISOString() } : i)));
  const remove = (id) => { setIdeas(ideas.filter((i) => i.id !== id)); if (editId === id) setEditId(null); };
  // Upcoming Jobber jobs (next 7 days) to pick this week's filming jobs from.
  const { session } = useAuth();
  const token = session?.access_token || '';
  const [upcoming, setUpcoming] = useState({ loading: true, visits: [], error: null });
  useEffect(() => {
    if (!token) return;
    fetch('/api/plan-day?upcoming=1', { headers: { Authorization: `Bearer ${token}` } })
      .then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error || `Error ${r.status}`); return d; })
      .then((d) => setUpcoming({ loading: false, visits: d.visits || [], error: null }))
      .catch((e) => setUpcoming({ loading: false, visits: [], error: e.message }));
  }, [token]);
  const since = weekStart();
  const filming = ideas.filter((i) => i.jobDate && new Date(i.jobDate) >= since).sort((a, b) => new Date(a.jobDate) - new Date(b.jobDate));

  // Connected accounts + every post (scheduled / posted). Polls while something is waiting.
  const [social, setSocial] = useState({ accounts: [], posts: [], error: '', loading: true });
  const loadSocial = async () => {
    try {
      const r = await fetch('/api/app-state?key=social-post', { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      setSocial({ accounts: d.accounts || [], posts: d.posts || [], error: d.error || d.accountsError || '', loading: false });
    } catch (e) { setSocial((x) => ({ ...x, error: e.message, loading: false })); }
  };
  useEffect(() => { if (token) loadSocial(); }, [token]); // eslint-disable-line react-hooks/exhaustive-deps
  const waiting = social.posts.some((p) => p.status === 'working' || (p.status === 'scheduled' && new Date(p.at) - Date.now() < 30 * 60e3));
  useEffect(() => { if (!waiting) return undefined; const t = setInterval(loadSocial, 20000); return () => clearInterval(t); }, [waiting]); // eslint-disable-line react-hooks/exhaustive-deps
  const postIt = async (body) => {
    const r = await fetch('/api/app-state?key=social-post', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ action: 'create', ...body }) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
    await loadSocial();
    return d.post;
  };
  const cancelPost = async (id) => { await fetch('/api/app-state?key=social-post', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ action: 'cancel', id }) }); loadSocial(); };

  const editing = ideas.find((i) => i.id === editId) || null;
  const open = (id) => setEditId(id);
  const newPost = (extra = {}) => { const id = add('Untitled post', 'video', extra); if (id) open(id); };
  const shown = social.posts.filter((p) => !channel || p.targets.some((t) => t.accountId === channel));
  const queued = shown.filter((p) => p.status === 'scheduled' || p.status === 'working');
  const sent = shown.filter((p) => !['scheduled', 'working'].includes(p.status));
  const thumbOf = (p) => ideas.find((i) => i.id === p.ideaId)?.video?.url || p.videoUrl;

  const TABS = [['calendar', 'Calendar'], ['queue', `Queue${queued.length ? ` · ${queued.length}` : ''}`], ['sent', 'Sent'], ['ideas', 'Ideas'], ['results', 'Analytics']];
  return (
    <div className="md:flex md:h-[calc(100vh-50px)] bg-card">
      {/* Channels (Buffer / Hootsuite style) */}
      <aside className="md:w-60 shrink-0 border-b md:border-b-0 md:border-r border-card-border p-3 flex md:flex-col gap-1 overflow-x-auto">
        <p className="hidden md:block px-2 pb-1 text-[11px] font-black uppercase tracking-wider text-muted">Channels</p>
        <ChannelBtn on={!channel} onClick={() => setChannel('')} icon={<span className="h-8 w-8 rounded-full bg-surface-alt flex items-center justify-center text-sm">🌐</span>} name="All channels" n={social.posts.filter((p) => p.status === 'scheduled').length} />
        {social.accounts.map((a) => (
          <ChannelBtn key={a.platform + a.id} on={channel === a.id} onClick={() => setChannel(a.id)} name={a.name} sub={a.platform === 'facebook' ? 'Facebook Page' : 'Instagram'}
            icon={<Avatar a={a} />} n={social.posts.filter((p) => p.status === 'scheduled' && p.targets.some((t) => t.accountId === a.id)).length} />
        ))}
        {[['youtube', 'YouTube'], ['tiktok', 'TikTok']].map(([k, n]) => (
          <ChannelBtn key={k} disabled name={n} sub="Connect soon" icon={<span className="h-8 w-8 rounded-full bg-surface-alt flex items-center justify-center text-sm opacity-60">{PLAT_ICON[k]}</span>} />
        ))}
        {social.error && <p className="hidden md:block px-2 text-[11px] text-amber-400">{social.error}</p>}
      </aside>

      <main className="flex-1 min-w-0 flex flex-col">
        {/* Top bar: views + New post */}
        <div className="flex items-center gap-1 px-4 py-2.5 border-b border-card-border overflow-x-auto">
          {TABS.map(([k, label]) => (
            <button key={k} onClick={() => setTab(k)} className={`shrink-0 px-3 py-1.5 rounded-lg text-sm cursor-pointer ${tab === k ? 'bg-surface-alt font-black text-primary' : 'text-muted hover:text-primary'}`}>{label}</button>
          ))}
          <span className="flex-1" />
          <button onClick={() => newPost()} className="shrink-0 inline-flex items-center gap-1.5 rounded-xl bg-brand px-4 py-2 text-sm font-black text-black hover:brightness-110 cursor-pointer"><Plus size={16} /> New post</button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {tab === 'calendar' && <WeekCalendar posts={shown} ideas={ideas} accounts={social.accounts} thumbOf={thumbOf} onNew={(d) => newPost({ planAt: d.toISOString() })} onOpenIdea={open} />}
          {tab === 'queue' && <PostList title="Queue" empty="Nothing scheduled. Hit New post." posts={queued.sort((a, b) => new Date(a.at) - new Date(b.at))} accounts={social.accounts} thumbOf={thumbOf} onCancel={cancelPost} />}
          {tab === 'sent' && <PostList title="Sent" empty="Nothing sent from the Hub yet." posts={sent} accounts={social.accounts} thumbOf={thumbOf} />}
          {tab === 'ideas' && (
            <div className="p-4 sm:p-6">
              <div className="flex items-start gap-2 mb-4 max-w-2xl">
                <AutoText value={draft} onChange={setDraft} onEnter={() => add()} placeholder="Jot down a video idea…"
                  className="flex-1 min-w-0 bg-surface-alt border border-card-border rounded-xl px-3 py-2 text-sm text-primary outline-none focus:border-brand" />
                <button onClick={() => add()} disabled={!draft.trim()} className="rounded-xl bg-brand px-4 py-2 text-sm font-black text-black cursor-pointer disabled:opacity-40">Add idea</button>
              </div>
              <IdeasBoard ideas={ideas} posts={social.posts} onOpen={open} remove={remove} />
              <div className="grid lg:grid-cols-2 gap-4 mt-6">
                <StealIdeas onAdd={(t, f) => add(t, f)} />
                <FilmingJobs filming={filming} upcoming={upcoming} add={add} patch={patch} />
              </div>
            </div>
          )}
          {tab === 'results' && <ResultsTab social={social} />}
        </div>
      </main>

      {editing && <ComposerModal key={editing.id} idea={editing} patch={(p) => patch(editing.id, p)} remove={() => remove(editing.id)} social={social} postIt={postIt} onClose={() => setEditId(null)} />}
    </div>
  );
}

function Avatar({ a, size = 8 }) {
  const ring = a.platform === 'instagram' ? 'ring-pink-500' : 'ring-blue-500';
  return (
    <span className={`relative shrink-0 h-${size} w-${size}`}>
      {a.pic ? <img src={a.pic} alt="" className={`h-${size} w-${size} rounded-full object-cover ring-2 ${ring}`} /> : <span className={`h-${size} w-${size} rounded-full bg-surface-alt ring-2 ${ring} flex items-center justify-center text-xs font-black`}>{(a.name || '?').replace('@', '')[0]?.toUpperCase()}</span>}
      <span className="absolute -bottom-1 -right-1 text-[10px]">{PLAT_ICON[a.platform]}</span>
    </span>
  );
}
function ChannelBtn({ on, onClick, icon, name, sub, n, disabled }) {
  return (
    <button onClick={onClick} disabled={disabled} className={`shrink-0 flex items-center gap-2.5 rounded-xl px-2 py-1.5 text-left cursor-pointer disabled:cursor-default ${on ? 'bg-brand/15' : 'hover:bg-surface-alt'} ${disabled ? 'opacity-50' : ''}`}>
      {icon}
      <span className="min-w-0 flex-1 hidden md:block"><span className={`block text-sm truncate ${on ? 'font-black text-primary' : 'text-primary'}`}>{name}</span>{sub && <span className="block text-[11px] text-muted">{sub}</span>}</span>
      {n ? <span className="hidden md:block text-xs text-muted">{n}</span> : null}
    </button>
  );
}

// Week calendar (Later / Hootsuite planner): 7 day columns of post cards. Click a day to plan a post.
function WeekCalendar({ posts, ideas, accounts, thumbOf, onNew, onOpenIdea }) {
  const [offset, setOffset] = useState(0);
  const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - ((start.getDay() + 6) % 7) + offset * 7);
  const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(start); d.setDate(start.getDate() + i); return d; });
  const same = (a, b) => new Date(a).toDateString() === b.toDateString();
  const today = new Date().toDateString();
  return (
    <div className="p-4">
      <div className="flex items-center gap-2 mb-3">
        <button onClick={() => setOffset((o) => o - 1)} className="px-2 py-1 rounded-lg border border-card-border text-sm cursor-pointer">‹</button>
        <button onClick={() => setOffset(0)} className="px-3 py-1 rounded-lg border border-card-border text-sm font-bold cursor-pointer">Today</button>
        <button onClick={() => setOffset((o) => o + 1)} className="px-2 py-1 rounded-lg border border-card-border text-sm cursor-pointer">›</button>
        <p className="ml-2 text-lg font-black text-primary">{start.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })} – {days[6].toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</p>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-7 border border-card-border rounded-2xl overflow-hidden">
        {days.map((d) => {
          const dayPosts = posts.filter((p) => same(p.at, d)).sort((a, b) => new Date(a.at) - new Date(b.at));
          const films = ideas.filter((i) => i.jobDate && same(i.jobDate, d));
          const isToday = d.toDateString() === today;
          return (
            <div key={d.toISOString()} className="group min-h-[160px] md:min-h-[calc(100vh-220px)] border-b md:border-b-0 md:border-r last:border-r-0 border-card-border p-2 flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <p className={`text-xs font-bold ${isToday ? 'text-brand' : 'text-muted'}`}>{d.toLocaleDateString('en-US', { weekday: 'short' })} <span className={`ml-0.5 inline-flex h-6 w-6 items-center justify-center rounded-full ${isToday ? 'bg-brand text-black font-black' : 'text-primary'}`}>{d.getDate()}</span></p>
                <button onClick={() => onNew(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 18))} title="Plan a post this day" className="opacity-0 group-hover:opacity-100 text-muted hover:text-brand cursor-pointer"><Plus size={15} /></button>
              </div>
              {films.map((i) => <button key={i.id} onClick={() => onOpenIdea(i.id)} className="text-left rounded-lg bg-amber-500/15 px-2 py-1 text-[11px] font-bold text-amber-400 cursor-pointer">🎥 Film: {i.jobClient || i.title}</button>)}
              {dayPosts.map((p) => <PostCard key={p.id} p={p} accounts={accounts} thumb={thumbOf(p)} />)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const STATUS = { scheduled: ['Scheduled', 'bg-sky-500/15 text-sky-400'], working: ['Publishing…', 'bg-amber-500/15 text-amber-400'], posted: ['Published', 'bg-emerald-500/15 text-emerald-400'], tested: ['Test ✓ (hidden)', 'bg-violet-500/15 text-violet-400'], partly: ['Partly sent', 'bg-amber-500/15 text-amber-400'], failed: ['Failed', 'bg-rose-500/15 text-rose-400'] };
function PostCard({ p, accounts, thumb }) {
  const [label, cls] = STATUS[p.status] || [p.status, 'bg-surface-alt text-muted'];
  return (
    <div className="rounded-xl border border-card-border bg-surface-alt/50 overflow-hidden">
      {thumb && <video src={thumb} muted playsInline preload="metadata" className="w-full aspect-[4/5] object-cover bg-black" />}
      <div className="p-1.5">
        <div className="flex items-center gap-1">
          {p.targets.map((t) => { const a = accounts.find((x) => x.id === t.accountId); return a ? <Avatar key={t.accountId} a={a} size={5} /> : null; })}
          <span className="ml-auto text-[10px] text-muted">{new Date(p.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</span>
        </div>
        <p className="mt-1 text-[11px] text-primary line-clamp-2">{p.title}</p>
        <span className={`mt-1 inline-block rounded px-1.5 py-px text-[10px] font-bold ${cls}`}>{label}</span>
      </div>
    </div>
  );
}

// Queue / Sent (Buffer style): one row per post with thumbnail, channels, time, status.
function PostList({ title, empty, posts, accounts, thumbOf, onCancel }) {
  const dayOf = (p) => new Date(p.at).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  return (
    <div className="p-4 sm:p-6 max-w-3xl">
      <h1 className="text-xl font-black text-primary mb-3">{title}</h1>
      {!posts.length && <p className="text-sm text-muted">{empty}</p>}
      {posts.map((p, n) => {
        const head = n === 0 || dayOf(posts[n - 1]) !== dayOf(p) ? dayOf(p) : null;
        const [label, cls] = STATUS[p.status] || [p.status, ''];
        return (
          <div key={p.id}>
            {head && <p className="mt-4 mb-1.5 text-xs font-black text-muted">{head}</p>}
            <div className="flex gap-3 rounded-2xl border border-card-border p-3">
              {thumbOf(p) ? <video src={thumbOf(p)} muted playsInline preload="metadata" className="h-24 w-16 shrink-0 rounded-lg object-cover bg-black" /> : <div className="h-24 w-16 shrink-0 rounded-lg bg-surface-alt" />}
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-sm font-black text-primary">{new Date(p.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</span>
                  <span className={`rounded px-1.5 py-px text-[10px] font-bold ${cls}`}>{label}</span>
                  {onCancel && p.status === 'scheduled' && <button onClick={() => onCancel(p.id)} className="ml-auto text-xs text-muted hover:text-rose-400 cursor-pointer">Cancel</button>}
                </div>
                <p className="text-sm text-primary mt-0.5 line-clamp-2">{p.captions?.instagram || p.captions?.facebook || p.title}</p>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  {p.targets.map((t) => { const a = accounts.find((x) => x.id === t.accountId); return (
                    <span key={t.accountId} className="inline-flex items-center gap-1 text-[11px] text-secondary">{a && <Avatar a={a} size={4} />} {t.url ? <a href={t.url} target="_blank" rel="noopener noreferrer" className="underline">{t.status}</a> : t.status}{t.error && <span className="text-rose-400"> · {t.error}</span>}</span>
                  ); })}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Ideas board (Buffer "Create" space): columns by stage, filled in automatically.
function IdeasBoard({ ideas, posts, onOpen, remove }) {
  const stage = (i) => ((posts || []).some((p) => p.ideaId === i.id && p.status === 'posted') ? 'posted' : i.video ? 'ready' : i.script || i.hook ? 'scripted' : 'idea');
  const COLS = [['idea', '💡 Ideas'], ['scripted', '✍️ Scripted'], ['ready', '🎬 Ready to post'], ['posted', '✅ Posted']];
  const open = ideas.filter((i) => (i.status || 'idea') === 'idea');
  return (
    <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-3">
      {COLS.map(([k, label]) => {
        const items = open.filter((i) => stage(i) === k);
        return (
          <div key={k} className="rounded-2xl bg-surface-alt/50 p-2">
            <p className="px-1 pb-2 text-xs font-black text-muted">{label} · {items.length}</p>
            <div className="space-y-2">
              {items.map((i) => (
                <div key={i.id} className="group rounded-xl border border-card-border bg-card p-2.5 hover:border-brand">
                  <button onClick={() => onOpen(i.id)} className="w-full text-left cursor-pointer">
                    {i.video && <video src={i.video.url} muted playsInline preload="metadata" className="mb-2 w-full aspect-video rounded-lg object-cover bg-black" />}
                    <p className="text-sm font-bold text-primary line-clamp-3">{i.title}</p>
                    {i.hook && <p className="mt-1 text-[11px] text-muted line-clamp-2">“{i.hook}”</p>}
                  </button>
                  <div className="mt-1 flex justify-end"><button onClick={() => remove(i.id)} className="opacity-0 group-hover:opacity-100 text-muted hover:text-rose-400 cursor-pointer"><Trash2 size={13} /></button></div>
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Composer (Buffer / Hootsuite): channels on top, one caption with per-network tabs, media, AI assistant;
// live phone preview on the right; Schedule / Post now / Test at the bottom.
function ComposerModal({ idea, patch, remove, social, postIt, onClose }) {
  const [picked, setPicked] = useState({});
  const on = (a) => picked[a.id] ?? true;
  const chosen = social.accounts.filter(on);
  const [net, setNet] = useState('all'); // caption tab
  const [preview, setPreview] = useState('instagram');
  const [when, setWhen] = useState(() => (idea.planAt ? toLocalInput(idea.planAt) : ''));
  const [busy, setBusy] = useState(''); const [err, setErr] = useState(''); const [done, setDone] = useState('');
  const [ai, setAi] = useState(false); const [more, setMore] = useState(false);
  const caps = idea.captions || {};
  const base = idea.caption ?? caps.instagram ?? '';
  const capOf = (k) => (k === 'all' ? base : caps[k] ?? base);
  const setCap = (k, v) => (k === 'all' ? patch({ caption: v }) : patch({ captions: { ...caps, [k]: v } }));
  const go = async (mode) => {
    setErr(''); setDone(''); setBusy(mode === 'test' ? 'Testing…' : mode === 'schedule' ? 'Scheduling…' : 'Publishing…');
    try {
      const p = await postIt({ ideaId: idea.id, title: idea.title, videoUrl: idea.video?.url, test: mode === 'test',
        captions: { facebook: capOf('facebook'), instagram: capOf('instagram'), tiktok: capOf('tiktok'), youtube: capOf('youtube') },
        targets: chosen.map((a) => ({ platform: a.platform, accountId: a.id })), at: mode === 'schedule' && when ? new Date(when).toISOString() : '' });
      setDone(mode === 'test' ? `Test: ${p.targets.map((t) => `${t.platform} ${t.status}${t.error ? ` (${t.error})` : ''}`).join(' · ')}` : mode === 'schedule' ? 'Scheduled ✓' : `Sent: ${p.targets.map((t) => `${t.platform} ${t.status}`).join(' · ')}`);
    } catch (e) { setErr(e.message); }
    setBusy('');
  };
  const NETS = [['all', 'All'], ['instagram', '📸 Instagram'], ['facebook', '📘 Facebook'], ['tiktok', '🎵 TikTok'], ['youtube', '▶️ YouTube']];
  const ready = idea.video?.url && chosen.length;
  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-stretch sm:items-center justify-center sm:p-6" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="bg-card w-full max-w-6xl sm:rounded-3xl shadow-2xl flex flex-col max-h-screen sm:max-h-[92vh] overflow-hidden">
        <div className="flex items-center gap-3 px-5 py-3 border-b border-card-border">
          <p className="text-lg font-black text-primary">Create post</p>
          <span className="flex-1" />
          <button onClick={() => { if (window.confirm('Delete this post?')) { remove(); onClose(); } }} className="text-muted hover:text-rose-400 cursor-pointer" title="Delete"><Trash2 size={16} /></button>
          <button onClick={onClose} className="text-muted hover:text-primary text-xl leading-none cursor-pointer" title="Close (saved as a draft)">✕</button>
        </div>
        <div className="flex-1 min-h-0 grid lg:grid-cols-[1fr_380px] overflow-hidden">
          {/* Editor */}
          <div className="overflow-y-auto p-5 space-y-4">
            <div>
              <p className="text-xs font-bold text-muted mb-1.5">Post to</p>
              <div className="flex flex-wrap gap-2">
                {social.accounts.map((a) => (
                  <button key={a.id} onClick={() => setPicked((p) => ({ ...p, [a.id]: !on(a) }))} title={a.name}
                    className={`flex items-center gap-2 rounded-full border pl-1 pr-3 py-1 cursor-pointer ${on(a) ? 'border-brand bg-brand/10' : 'border-card-border opacity-50'}`}>
                    <Avatar a={a} size={7} /><span className="text-xs font-bold text-primary">{a.name}</span>
                  </button>
                ))}
                {!social.accounts.length && <p className="text-xs text-amber-400">{social.error || 'No channels connected.'}</p>}
              </div>
            </div>
            <input value={idea.title} onChange={(e) => patch({ title: e.target.value })} placeholder="Internal name (only you see this)"
              className="w-full bg-transparent text-sm font-bold text-muted outline-none" />
            <div className="rounded-2xl border border-card-border">
              <div className="flex gap-1 px-2 pt-2 overflow-x-auto">
                {NETS.map(([k, l]) => (
                  <button key={k} onClick={() => setNet(k)} className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-bold cursor-pointer ${net === k ? 'bg-surface-alt text-primary' : 'text-muted'}`}>{l}{k !== 'all' && caps[k] != null ? ' •' : ''}</button>
                ))}
              </div>
              <textarea value={capOf(net)} onChange={(e) => setCap(net, e.target.value)} rows={6}
                placeholder={net === 'all' ? 'Write your caption… (or let ✨ AI write it)' : `Custom ${net} caption (blank = use All)`}
                className="w-full resize-y bg-transparent px-3 py-2 text-sm text-primary outline-none" />
              <div className="flex items-center gap-3 px-3 pb-2 text-xs text-muted">
                <button onClick={() => setAi((x) => !x)} className="inline-flex items-center gap-1 font-bold text-brand cursor-pointer"><Sparkles size={13} /> AI Assistant</button>
                <span className="ml-auto">{capOf(net).length} chars</span>
              </div>
            </div>
            {ai && <div className="rounded-2xl bg-surface-alt/50 p-3"><HooksBox idea={idea} patch={(p) => patch(p.captions ? { ...p, caption: p.captions.instagram || base } : p)} /></div>}
            <div className="grid sm:grid-cols-[180px_1fr] gap-4">
              <VideoBox idea={idea} patch={patch} big />
              <div>
                <button onClick={() => setMore((x) => !x)} className="text-xs font-bold text-muted hover:text-primary cursor-pointer">{more ? '▾' : '▸'} Script, shot list & inspiration</button>
                {more && (
                  <div className="mt-2 space-y-2">
                    <input value={idea.link || ''} onChange={(e) => patch({ link: e.target.value.trim() })} placeholder="Inspiration link"
                      className="w-full bg-surface-alt rounded-xl px-3 py-2 text-sm text-primary outline-none" />
                    <ScriptBox idea={idea} onChange={(script) => patch({ script })} />
                    <ClipList clips={idea.clips || []}
                      onAdd={(t) => patch({ clips: [...(idea.clips || []), { id: `c-${Date.now().toString(36)}`, text: t, done: false }] })}
                      onToggle={(c) => patch({ clips: (idea.clips || []).map((x) => (x.id === c.id ? { ...x, done: !x.done } : x)) })}
                      onRemove={(c) => patch({ clips: (idea.clips || []).filter((x) => x.id !== c.id) })} />
                  </div>
                )}
              </div>
            </div>
          </div>
          {/* Live preview */}
          <div className="hidden lg:flex flex-col border-l border-card-border bg-surface-alt/40 p-4 overflow-y-auto">
            <div className="flex gap-1 mb-3">
              {['instagram', 'facebook'].map((k) => <button key={k} onClick={() => setPreview(k)} className={`rounded-lg px-2.5 py-1 text-xs font-bold cursor-pointer ${preview === k ? 'bg-card text-primary' : 'text-muted'}`}>{PLAT_ICON[k]} {k === 'instagram' ? 'Reel' : 'Facebook'}</button>)}
            </div>
            <PhonePreview idea={idea} account={social.accounts.find((a) => a.platform === preview)} caption={capOf(preview)} kind={preview} />
          </div>
        </div>
        {/* Footer */}
        <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-t border-card-border">
          {err && <p className="w-full text-xs text-rose-400">{err}</p>}
          {done && <p className="w-full text-xs text-emerald-400">{done}</p>}
          <button onClick={onClose} className="rounded-xl px-3 py-2 text-sm font-bold text-muted hover:text-primary cursor-pointer">Save draft</button>
          <button onClick={() => go('test')} disabled={!ready || !!busy} title="Facebook: unpublished. Instagram: processed, not published. Nobody sees it." className="rounded-xl border border-card-border px-3 py-2 text-sm font-bold text-primary cursor-pointer disabled:opacity-40">🧪 Test (hidden)</button>
          <span className="flex-1" />
          {!idea.video?.url && <span className="text-xs text-muted">Add a video to post</span>}
          <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className="rounded-xl border border-card-border bg-surface-alt px-2 py-2 text-xs text-primary" />
          <button onClick={() => go('schedule')} disabled={!ready || !when || !!busy} className="rounded-xl border border-brand px-4 py-2 text-sm font-black text-primary cursor-pointer disabled:opacity-40">Schedule</button>
          <button onClick={() => go('now')} disabled={!ready || !!busy} className="rounded-xl bg-brand px-5 py-2 text-sm font-black text-black cursor-pointer disabled:opacity-40">{busy || 'Publish now'}</button>
        </div>
      </div>
    </div>
  );
}
const toLocalInput = (iso) => { const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

// Phone mock of how the post will look.
function PhonePreview({ idea, account, caption, kind }) {
  const name = (account?.name || 'heyjudeslawncare').replace('@', '');
  return (
    <div className="mx-auto w-[260px] rounded-[2.2rem] border-[6px] border-black bg-black overflow-hidden shadow-xl">
      <div className="relative aspect-[9/16] bg-neutral-900">
        {idea.video?.url ? <video src={idea.video.url} autoPlay muted loop playsInline className="absolute inset-0 h-full w-full object-cover" /> : <div className="absolute inset-0 flex items-center justify-center text-xs text-neutral-500">Video preview</div>}
        <div className="absolute inset-x-0 bottom-0 p-3 bg-gradient-to-t from-black/80 to-transparent text-white">
          <div className="flex items-center gap-2">
            {account ? <Avatar a={account} size={6} /> : <span className="h-6 w-6 rounded-full bg-neutral-700" />}
            <span className="text-xs font-bold">{kind === 'facebook' ? account?.name || "Hey Jude's Lawn Care" : name}</span>
            {kind === 'instagram' && <span className="rounded border border-white/60 px-1.5 text-[10px]">Follow</span>}
          </div>
          <p className="mt-1.5 text-[11px] leading-snug line-clamp-3">{caption || <span className="opacity-60">Your caption…</span>}</p>
        </div>
        <div className="absolute right-2 bottom-24 flex flex-col items-center gap-3 text-white text-[10px]"><span>♡</span><span>💬</span><span>↗</span></div>
      </div>
    </div>
  );
}

// Analytics (Sprout style): every past video with its numbers + Claude's read on what's working.
function ResultsTab({ social }) {
  const [vids, setVids] = useState(null); const [err, setErr] = useState('');
  const [sort, setSort] = useState('views');
  const [an, setAn] = useState(null); const [busy, setBusy] = useState(false);
  const call = async (opts = {}) => {
    const { data } = await supabase.auth.getSession();
    const r = await fetch(`/api/app-state?key=social-post${opts.body ? '' : '&past=1'}`, { method: opts.body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data?.session?.access_token || ''}` }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const d = await r.json(); if (!r.ok) throw new Error(d.error || `Error ${r.status}`); return d;
  };
  useEffect(() => { call().then((d) => setVids(d.videos || [])).catch((e) => { setErr(e.message); setVids([]); }); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const analyze = async () => { setBusy(true); setErr(''); try { setAn((await call({ body: { action: 'analyze' } })).analysis); } catch (e) { setErr(e.message); } setBusy(false); };
  const list = (vids || []).slice().sort((a, b) => (sort === 'date' ? new Date(b.date) - new Date(a.date) : (b[sort] ?? -1) - (a[sort] ?? -1)));
  const sum = (k) => (vids || []).reduce((t, v) => t + (v[k] || 0), 0);
  const COLS = [['views', 'Views'], ['reach', 'Reach'], ['likes', 'Likes'], ['comments', 'Comments'], ['shares', 'Shares'], ['saves', 'Saves'], ['avgWatch', 'Avg watch']];
  return (
    <div className="p-4 sm:p-6">
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <h1 className="text-xl font-black text-primary">Analytics</h1>
        <span className="text-sm text-muted">{vids ? `${vids.length} posts across ${social.accounts.length} channels` : 'Loading your past posts…'}</span>
        <span className="flex-1" />
        <button onClick={analyze} disabled={busy || !vids?.length} className="inline-flex items-center gap-1.5 rounded-xl bg-brand px-4 py-2 text-sm font-black text-black cursor-pointer disabled:opacity-40"><Sparkles size={15} /> {busy ? 'Claude is watching… (~30s)' : 'Analyze with Claude'}</button>
      </div>
      {err && <p className="mb-3 text-sm text-rose-400">{err}</p>}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-4">
        {[['Total views', sum('views')], ['Likes', sum('likes')], ['Comments', sum('comments')], ['Shares', sum('shares')]].map(([k, v]) => (
          <div key={k} className="rounded-2xl border border-card-border p-3"><p className="text-xs text-muted">{k}</p><p className="text-2xl font-black text-primary">{vids ? v.toLocaleString() : '—'}</p></div>
        ))}
      </div>
      {an && (
        <div className="mb-5 rounded-2xl border border-brand/40 bg-brand/5 p-4">
          <p className="text-sm text-primary">{an.summary}</p>
          <div className="mt-3 grid md:grid-cols-2 gap-4">
            <div><p className="text-xs font-black text-emerald-400 mb-1">✅ What's working</p>{an.working.map((x) => <p key={x} className="text-sm text-primary py-0.5">• {x}</p>)}</div>
            <div><p className="text-xs font-black text-rose-400 mb-1">❌ What's not</p>{an.not_working.map((x) => <p key={x} className="text-sm text-primary py-0.5">• {x}</p>)}</div>
          </div>
          <p className="mt-3 text-xs font-black text-muted mb-1">🎬 Make these next</p>
          {an.next_videos.map((v) => <p key={v.title} className="text-sm text-primary py-0.5"><b>{v.title}</b>: “{v.hook}” <span className="text-muted">({v.why})</span></p>)}
        </div>
      )}
      <div className="rounded-2xl border border-card-border overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="text-left text-xs text-muted border-b border-card-border">
            <th className="p-2">Post</th>
            <th className="p-2 cursor-pointer" onClick={() => setSort('date')}>Date{sort === 'date' ? ' ▾' : ''}</th>
            {COLS.map(([k, l]) => <th key={k} className="p-2 text-right cursor-pointer whitespace-nowrap" onClick={() => setSort(k)}>{l}{sort === k ? ' ▾' : ''}</th>)}
          </tr></thead>
          <tbody>
            {list.map((v) => (
              <tr key={v.platform + v.id} className="border-b border-card-border/60 hover:bg-surface-alt/50">
                <td className="p-2"><a href={v.url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 min-w-[240px]">
                  {v.thumb ? <img src={v.thumb} alt="" className="h-12 w-9 rounded object-cover bg-black shrink-0" /> : <span className="h-12 w-9 rounded bg-surface-alt shrink-0" />}
                  <span className="min-w-0"><span className="block text-[11px] text-muted">{PLAT_ICON[v.platform]} {v.kind}</span><span className="text-primary line-clamp-2">{v.caption || '(no caption)'}</span></span>
                </a></td>
                <td className="p-2 text-muted whitespace-nowrap">{new Date(v.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' })}</td>
                {COLS.map(([k]) => <td key={k} className="p-2 text-right text-primary">{v[k] == null ? '—' : k === 'avgWatch' ? `${v[k]}s` : v[k].toLocaleString()}</td>)}
              </tr>
            ))}
            {vids && !vids.length && <tr><td colSpan={9} className="p-4 text-sm text-muted">No past posts found.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function StealIdeas({ onAdd }) {
  const [show, setShow] = useState(false);
  return (
    <section className="rounded-2xl border border-card-border p-4">
      <button onClick={() => setShow((v) => !v)} className="w-full flex items-center justify-between cursor-pointer">
        <p className="text-sm font-black text-primary">Video ideas to steal</p>
        <span className="text-xs font-bold text-muted">{show ? 'Hide' : 'Show'}</span>
      </button>
      {show && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {[...(lightsSeason() ? LIGHTS_IDEAS : []), ...PLAYBOOK].map((p) => (
            <button key={p.t} onClick={() => onAdd(p.t, p.f)} className="text-xs text-left text-primary bg-surface-alt hover:bg-brand/15 px-2.5 py-1.5 rounded-xl cursor-pointer">+ {p.t}</button>
          ))}
        </div>
      )}
    </section>
  );
}

function FilmingJobs({ filming, upcoming, add, patch }) {
  const [pick, setPick] = useState(false);
  return (
    <section className="rounded-2xl border border-card-border p-4">
      <div className="flex items-center justify-between mb-2">
        <p className="text-sm font-black text-primary">Filming jobs this week</p>
        <button onClick={() => setPick((v) => !v)} className="text-xs font-black text-brand cursor-pointer">{pick ? 'Done' : '+ Pick a job'}</button>
      </div>
      {filming.map((i) => (
        <div key={i.id} className="py-1.5">
          <p className="text-sm font-bold text-primary">{dayLabel(i.jobDate)} · {i.jobClient || i.title}</p>
          <input value={i.hook || ''} onChange={(e) => patch(i.id, { hook: e.target.value })} placeholder="Write the hook before you get there…"
            className="w-full mt-1 bg-surface-alt rounded-xl px-3 py-1.5 text-sm text-primary outline-none focus:ring-1 focus:ring-brand" />
        </div>
      ))}
      {!filming.length && !pick && <p className="text-xs text-muted">Pick 2 jobs to film this week. Someone else holds the phone.</p>}
      {pick && (
        <div className="mt-2 max-h-64 overflow-y-auto border-t border-card-border pt-2">
          {upcoming.loading && <p className="text-xs text-muted">Loading your Jobber week…</p>}
          {upcoming.error && <p className="text-xs text-rose-400">{upcoming.error}</p>}
          {upcoming.visits.filter((v) => !filming.some((i) => i.jobVisitId === v.id)).map((v) => (
            <button key={v.id} onClick={() => add(`Job walkthrough: ${v.client || v.title}`, 'video', { jobDate: v.start, jobClient: v.client || v.title, jobVisitId: v.id })}
              className="w-full text-left flex items-center gap-2 px-2 py-1.5 rounded-xl hover:bg-surface-alt cursor-pointer">
              <span className="w-24 shrink-0 text-xs font-bold text-muted">{dayLabel(v.start)}</span>
              <span className="flex-1 text-sm text-primary truncate">{v.client || v.title}</span>
              <span className="text-xs font-black text-brand">🎥 Film</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

// Script for one video: just a box to write it in.
function ScriptBox({ idea, onChange }) {
  return (
    <div>
      <span className="text-[11px] font-black uppercase tracking-wider text-muted">Script</span>
      <AutoText value={idea.script || ''} onChange={onChange} minRows={4}
        placeholder="Hook, shots, what to say…"
        className="mt-1 w-full bg-surface-alt rounded-xl px-3 py-2 text-sm text-primary outline-none focus:ring-1 focus:ring-brand" />
    </div>
  );
}

// Text box that grows to fit what's typed (wraps instead of running off the side).
// onEnter: Enter submits, Shift+Enter adds a new line.
function AutoText({ value, onChange, onEnter, minRows = 1, className = '', placeholder }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return (
    <textarea ref={ref} value={value} rows={minRows} placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => { if (onEnter && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onEnter(); } }}
      className={`${className} resize-none overflow-hidden`} />
  );
}

// Clips to get for one idea: a quick checklist of shots to grab.
function ClipList({ clips, onAdd, onToggle, onRemove }) {
  const [v, setV] = useState('');
  const submit = () => { if (v.trim()) { onAdd(v.trim()); setV(''); } };
  return (
    <div>
      <span className="text-[11px] font-black uppercase tracking-wider text-muted">Clips to get</span>
      {clips.map((c) => (
        <div key={c.id} className="flex items-start gap-2 py-1 group">
          <button onClick={() => onToggle(c)} className={`mt-0.5 shrink-0 w-5 h-5 rounded-md border-2 flex items-center justify-center cursor-pointer ${c.done ? 'bg-brand border-brand' : 'border-card-border hover:border-brand'}`}>
            {c.done && <span className="text-black text-xs font-black">✓</span>}
          </button>
          <p className={`flex-1 text-sm whitespace-pre-wrap break-words ${c.done ? 'text-tertiary line-through' : 'text-primary'}`}>{c.text}</p>
          <button onClick={() => onRemove(c)} title="Delete" className="shrink-0 sm:opacity-0 sm:group-hover:opacity-100 p-0.5 text-muted hover:text-rose-400 cursor-pointer"><Trash2 size={13} /></button>
        </div>
      ))}
      <div className="flex items-start gap-1.5">
        <Plus size={14} className="text-muted shrink-0 mt-2" />
        <AutoText value={v} onChange={setV} onEnter={submit} placeholder="Add a clip to get…"
          className="flex-1 bg-transparent text-sm text-primary outline-none placeholder:text-muted py-1.5" />
      </div>
    </div>
  );
}

// Owner API call for the social studio.
async function socialApi(body) {
  const { data } = await supabase.auth.getSession();
  const r = await fetch('/api/app-state?key=social-ai', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data?.session?.access_token || ''}` }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
  return d;
}

// The finished video for this idea: upload once, post it everywhere later. (Max 50 MB per file for now.)
function VideoBox({ idea, patch, big }) {
  const [busy, setBusy] = useState('');
  const pick = async (file) => {
    if (!file) return;
    if (file.size > 50 * 1024 * 1024) { setBusy(`Too big (${Math.round(file.size / 1048576)} MB). Max is 50 MB: export at 1080p, or trim it.`); return; }
    setBusy('Uploading…');
    try {
      const u = await socialApi({ action: 'upload-url', name: file.name });
      const { error } = await supabase.storage.from('social-videos').uploadToSignedUrl(u.path, u.token, file, { contentType: file.type || 'video/mp4' });
      if (error) throw error;
      patch({ video: { url: u.url, path: u.path, name: file.name, mb: Math.round(file.size / 104857.6) / 10, at: new Date().toISOString() }, status: idea.status === 'idea' || !idea.status ? 'idea' : idea.status });
      setBusy('');
    } catch (e) { setBusy(`Upload failed: ${e.message}`); }
  };
  return (
    <div>
      <span className="text-[11px] font-black uppercase tracking-wider text-muted">Video</span>
      {big ? (
        idea.video ? (
          <div className="mt-1">
            <video src={idea.video.url} controls playsInline className="w-full aspect-[9/16] rounded-3xl bg-black object-contain" />
            <div className="mt-2 flex items-center gap-3 text-xs text-muted">
              <span className="truncate flex-1">{idea.video.name} · {idea.video.mb} MB</span>
              <label className="text-brand font-bold cursor-pointer">Replace<input type="file" accept="video/*" className="hidden" onChange={(e) => pick(e.target.files?.[0])} /></label>
              <button onClick={() => patch({ video: null })} className="hover:text-rose-400 cursor-pointer">Remove</button>
            </div>
          </div>
        ) : (
          <label className="mt-1 flex flex-col items-center justify-center gap-2 w-full aspect-[9/16] rounded-3xl border-2 border-dashed border-card-border text-muted hover:border-brand hover:text-brand cursor-pointer"
            onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); pick(e.dataTransfer.files?.[0]); }}>
            <Upload size={28} /><span className="text-sm font-bold">Drop or tap to upload</span><span className="text-[11px]">MP4 · vertical · up to 50 MB</span>
            <input type="file" accept="video/*" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
          </label>
        )
      ) : idea.video ? (
        <div className="mt-1 flex items-start gap-3">
          <video src={idea.video.url} controls playsInline className="w-40 max-h-72 rounded-xl bg-black" />
          <div className="text-xs text-muted space-y-1">
            <p className="text-primary font-bold break-all">{idea.video.name}</p>
            <p>{idea.video.mb} MB</p>
            <label className="inline-block text-brand font-bold cursor-pointer">Replace<input type="file" accept="video/*" className="hidden" onChange={(e) => pick(e.target.files?.[0])} /></label>
            <button onClick={() => patch({ video: null })} className="block text-muted hover:text-rose-400 cursor-pointer">Remove</button>
          </div>
        </div>
      ) : (
        <label className="mt-1 flex items-center justify-center gap-2 rounded-xl border-2 border-dashed border-card-border px-3 py-4 text-sm font-bold text-muted hover:border-brand hover:text-brand cursor-pointer">
          <Upload size={16} /> Upload the video
          <input type="file" accept="video/*" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
        </label>
      )}
      {busy && <p className="mt-1 text-xs text-amber-400">{busy}</p>}
    </div>
  );
}

// Claude writes 5 hooks (different styles, scored) + a caption for each platform. Tap a hook to use it.
const PLATFORMS = [['instagram', 'Instagram'], ['facebook', 'Facebook'], ['tiktok', 'TikTok'], ['youtube_title', 'YouTube title'], ['youtube', 'YouTube description']];
function HooksBox({ idea, patch }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState('');
  const go = async () => {
    setBusy(true); setErr('');
    try {
      const d = await socialApi({ action: 'hooks', title: idea.title, script: idea.script, format: idea.format });
      patch({ hooks: d.hooks || [], captions: d.captions || {}, hook: idea.hook || d.hooks?.slice().sort((a, b) => b.score - a.score)[0]?.text || '' });
    } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  const copy = (k, t) => { navigator.clipboard?.writeText(t); setCopied(k); setTimeout(() => setCopied(''), 1200); };
  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-black uppercase tracking-wider text-muted">Hook + captions</span>
        <button onClick={go} disabled={busy} className="inline-flex items-center gap-1 text-xs font-black text-brand cursor-pointer disabled:opacity-50">
          <Sparkles size={13} /> {busy ? 'Writing…' : idea.hooks?.length ? 'Write new ones' : 'Write with Claude'}
        </button>
      </div>
      <input value={idea.hook || ''} onChange={(e) => patch({ hook: e.target.value })} placeholder="The hook (first 2 seconds)…"
        className="mt-1 w-full bg-surface-alt rounded-xl px-3 py-2 text-sm font-bold text-primary outline-none focus:ring-1 focus:ring-brand" />
      {err && <p className="mt-1 text-xs text-rose-400">{err}</p>}
      {(idea.hooks || []).length > 0 && (
        <div className="mt-2 space-y-1">
          {idea.hooks.slice().sort((a, b) => b.score - a.score).map((h) => (
            <button key={h.text} onClick={() => patch({ hook: h.text })}
              className={`w-full text-left rounded-xl px-3 py-2 border cursor-pointer ${idea.hook === h.text ? 'border-brand bg-brand/10' : 'border-card-border hover:bg-surface-alt'}`}>
              <p className="text-sm text-primary"><b className="text-brand mr-1">{h.score}/10</b>{h.text}</p>
              <p className="text-[11px] text-muted">{h.style} · {h.why}</p>
            </button>
          ))}
        </div>
      )}
      {idea.captions && (
        <div className="mt-2 space-y-1.5">
          {PLATFORMS.map(([k, label]) => idea.captions[k] && (
            <div key={k} className="rounded-xl bg-surface-alt px-3 py-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-black uppercase tracking-wider text-muted">{label}</span>
                <button onClick={() => copy(k, idea.captions[k])} className="text-muted hover:text-primary cursor-pointer">{copied === k ? <Check size={13} /> : <Copy size={13} />}</button>
              </div>
              <textarea value={idea.captions[k]} onChange={(e) => patch({ captions: { ...idea.captions, [k]: e.target.value } })} rows={2}
                className="mt-0.5 w-full resize-y bg-transparent text-sm text-primary outline-none" />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const PLAT_ICON = { facebook: '📘', instagram: '📸', youtube: '▶️', tiktok: '🎵' };

function PostRow({ p, accounts, onCancel }) {
  const when = new Date(p.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const label = { tested: '🧪 Test passed (hidden)', posted: '✅ Posted', processing: '⏳ Processing', queued: '🗓 Scheduled', retry: '🔁 Retrying', failed: '❌ Failed' };
  return (
    <div className="mt-2 rounded-lg bg-surface-alt px-2.5 py-1.5 text-xs">
      <div className="flex items-center justify-between gap-2"><span className="font-bold text-primary truncate">{p.test ? '🧪 TEST · ' : ''}{p.title || 'Video'} · {when}</span>
        {onCancel && p.status === 'scheduled' && <button onClick={() => onCancel(p.id)} className="text-muted hover:text-rose-400 cursor-pointer">Cancel</button>}</div>
      {p.targets.map((t) => { const a = accounts.find((x) => x.id === t.accountId); return (
        <p key={t.platform + t.accountId} className="text-secondary">
          {PLAT_ICON[t.platform]} {a?.name || t.platform}: {label[t.status] || t.status}
          {t.url && <> · <a href={t.url} target="_blank" rel="noopener noreferrer" className="text-brand underline">view</a></>}
          {t.error && <span className="text-rose-400"> · {t.error}</span>}
        </p>
      ); })}
    </div>
  );
}

