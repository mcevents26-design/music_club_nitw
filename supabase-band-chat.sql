-- Band chats: one private chat per song, only the band can read it. Run once in the Supabase SQL Editor,
-- after supabase-songs.sql. Safe to re-run.
-- A chat is deleted (with its messages) once its song has had no slot booked for 4 weeks.

create table if not exists bands (
  id         bigserial primary key,
  song_id    bigint not null references songs(id) on delete cascade, -- two groups on one song = two chats
  members    text[] not null,
  created_by text not null references members(name),
  created_at timestamptz not null default now()
);

create table if not exists band_messages (
  id         bigserial primary key,
  band_id    bigint not null references bands(id) on delete cascade,
  author     text not null references members(name) on delete cascade,
  body       text not null check (char_length(btrim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index if not exists band_messages_band on band_messages (band_id, created_at);

-- RLS is the lock: someone outside the band gets zero rows, even with the anon key and a club login
alter table bands enable row level security;
alter table band_messages enable row level security;

drop policy if exists "band reads band" on bands;
create policy "band reads band" on bands for select
  using ( (select name from me()) = any(members) );

-- you start a chat for yourself plus real club members, 2 to 20 people
drop policy if exists "start band" on bands;
create policy "start band" on bands for insert
  with check (
    created_by = (select name from me())
    and created_by = any(members)
    and cardinality(members) between 2 and 20
    and members <@ (select array_agg(name) from members)
  );

drop policy if exists "band reads messages" on band_messages;
create policy "band reads messages" on band_messages for select
  using ( exists (select 1 from bands b where b.id = band_id and (select name from me()) = any(b.members)) );

-- you post only as yourself, only into your own band. No update/delete policy: messages can't be edited or faked later
drop policy if exists "band posts" on band_messages;
create policy "band posts" on band_messages for insert
  with check (
    author = (select name from me())
    and exists (select 1 from bands b where b.id = band_id and author = any(b.members))
  );

-- live messages (realtime respects the policies above)
do $$ begin alter publication supabase_realtime add table bands; exception when duplicate_object then null; end $$;
do $$ begin alter publication supabase_realtime add table band_messages; exception when duplicate_object then null; end $$;

-- Delete chats whose song has had no slot for 4 weeks. bookings.week is the Monday (YYYYMMDD),
-- so "week >= Monday 34 days ago" means a slot in the last 28 days or any time in the future.
-- Called by /api/notify-events (every 15 min) with the service role; nobody else may run it.
create or replace function prune_band_chats() returns int as $$
  with gone as (
    delete from bands b
    where b.created_at < now() - interval '28 days'
      and not exists (
        select 1 from bookings k
        where k.song_id = b.song_id
          and k.week >= to_char(now() - interval '34 days', 'YYYYMMDD')::int
      )
    returning 1
  )
  select count(*)::int from gone
$$ language sql security definer set search_path = public;
revoke execute on function prune_band_chats() from public, anon, authenticated;
grant execute on function prune_band_chats() to service_role;

-- Voice calls: the call setup messages travel over private realtime channels named "band-call:<band id>".
-- Only that band may listen or send on its channel. The audio itself goes phone-to-phone, never through Supabase.
drop policy if exists "band call listen" on realtime.messages;
create policy "band call listen" on realtime.messages for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and realtime.topic() like 'band-call:%'
    and exists (select 1 from public.bands b
                where b.id::text = split_part(realtime.topic(), ':', 2)
                  and (select name from public.me()) = any(b.members))
  );
drop policy if exists "band call send" on realtime.messages;
create policy "band call send" on realtime.messages for insert to authenticated
  with check (
    realtime.messages.extension = 'broadcast'
    and realtime.topic() like 'band-call:%'
    and exists (select 1 from public.bands b
                where b.id::text = split_part(realtime.topic(), ':', 2)
                  and (select name from public.me()) = any(b.members))
  );
