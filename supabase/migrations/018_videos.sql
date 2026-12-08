-- ── Videos ─────────────────────────────────────────────────────────────
-- One row per Instagram post, filled by the social sync (lib/social.js refreshVideos).
-- Before this, the numbers only lived in the app_state 'social-stats' snapshot.
--   account   = which Instagram it came from: 'clients' (@heyjudeslawncare) or 'teach' (Jude's teaching account)
--   hook_type = what kind of hook the video opens with (desire, contradiction, proof…); set by hand or by Claude, never by the sync
-- Run once in the Supabase SQL editor. Safe to run again.

create table if not exists public.videos (
  id text primary key,                         -- Instagram media id
  org_id uuid,
  platform text not null default 'instagram',
  ig_user text,                                -- e.g. @heyjudeslawncare
  kind text,                                   -- Reel / Video / Carousel / Photo
  posted_at timestamptz,
  caption text,
  url text,
  thumb text,
  views integer,
  reach integer,
  likes integer,
  comments integer,
  shares integer,
  saves integer,
  avg_watch numeric(6,1),                      -- seconds
  synced_at timestamptz not null default now()
);

alter table public.videos add column if not exists account text;
alter table public.videos add column if not exists hook_type text;

-- Everything already in the table came from the client account.
update public.videos set account = 'clients' where account is null;
alter table public.videos alter column account set default 'clients';
alter table public.videos alter column account set not null;
alter table public.videos drop constraint if exists videos_account_check;
alter table public.videos add constraint videos_account_check check (account in ('clients', 'teach'));

create index if not exists idx_videos_account_posted on public.videos (account, posted_at desc);

-- Fill from the last saved snapshot so the table isn't empty before the next sync. All of it is the client account.
insert into public.videos (id, org_id, platform, ig_user, kind, posted_at, caption, url, thumb, views, reach, likes, comments, shares, saves, avg_watch, account)
select v->>'id', s.org_id, 'instagram', v->>'account', v->>'kind', (v->>'date')::timestamptz, v->>'caption', v->>'url', v->>'thumb',
       (v->>'views')::int, (v->>'reach')::int, (v->>'likes')::int, (v->>'comments')::int, (v->>'shares')::int, (v->>'saves')::int,
       (v->>'avgWatch')::numeric, 'clients'
from public.app_state s, jsonb_array_elements(s.value->'videos') v
where s.key = 'social-stats' and v->>'platform' = 'instagram' and v->>'id' is not null
on conflict (id) do nothing;

-- Server-only (service role). Same org isolation as the other tables for signed-in reads.
alter table public.videos enable row level security;
drop policy if exists videos_org_isolation on public.videos;
create policy videos_org_isolation on public.videos
  using (org_id in (select org_id from public.org_members where user_id = auth.uid()))
  with check (org_id in (select org_id from public.org_members where user_id = auth.uid()));
