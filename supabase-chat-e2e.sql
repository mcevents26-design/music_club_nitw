-- End-to-end encrypted band chats. Run once in the Supabase SQL Editor, after supabase-band-chat.sql. Safe to re-run.
--
-- Every browser makes its own key pair. The private half never leaves that browser. Each band has one secret
-- chat key, and the database only ever holds it encrypted for each device of each band member. Messages are
-- encrypted in the browser before they're saved, so the database, the dashboard and Supabase see only gibberish.
-- Messages sent before this stay readable as they were; the 4-week cleanup removes them over time.

-- one row per browser a member uses; anyone in the club may read public keys (that's what they're for)
create table if not exists member_keys (
  device_id   uuid primary key,
  member_name text not null references members(name) on delete cascade,
  pub         jsonb not null,
  created_at  timestamptz not null default now()
);
alter table member_keys enable row level security;
drop policy if exists "club reads keys" on member_keys;
create policy "club reads keys" on member_keys for select using ( (select name from me()) is not null );
drop policy if exists "add own key" on member_keys;
create policy "add own key" on member_keys for insert with check ( member_name = (select name from me()) );

-- the band's chat key, encrypted for one device
create table if not exists band_keys (
  band_id   bigint not null references bands(id) on delete cascade,
  device_id uuid   not null references member_keys(device_id) on delete cascade,
  sealed    text   not null,
  primary key (band_id, device_id)
);
alter table band_keys enable row level security;
drop policy if exists "band reads keys" on band_keys;
create policy "band reads keys" on band_keys for select
  using ( exists (select 1 from bands b where b.id = band_id and (select name from me()) = any(b.members)) );
-- a band member passes the existing key on to a bandmate's device. The very first key goes through
-- start_band_key() below, so two people can't each start a different key for one band.
drop policy if exists "band shares key" on band_keys;
create policy "band shares key" on band_keys for insert
  with check (
    exists (select 1 from bands b join member_keys k on k.device_id = band_keys.device_id
            where b.id = band_id and (select name from me()) = any(b.members) and k.member_name = any(b.members))
    and exists (select 1 from band_keys o where o.band_id = band_keys.band_id)
  );

-- the first key of a band: true if yours became the key, false if a bandmate got there first
create or replace function start_band_key(b bigint, dev uuid, sealed text) returns boolean as $$
declare me_name text := (select name from me());
begin
  if not exists (select 1 from bands where id = b and me_name = any(members))
     or not exists (select 1 from member_keys where device_id = dev and member_name = me_name) then
    raise exception 'not your band';
  end if;
  perform 1 from bands where id = b for update; -- one at a time per band
  if exists (select 1 from band_keys where band_id = b) then return false; end if;
  insert into band_keys (band_id, device_id, sealed) values (b, dev, start_band_key.sealed);
  return true;
end $$ language plpgsql security definer set search_path = public;
revoke execute on function start_band_key(bigint, uuid, text) from public, anon;
grant execute on function start_band_key(bigint, uuid, text) to authenticated;

-- encrypted text is longer than what was typed (the 2000-character limit is now checked in the browser)
alter table band_messages drop constraint if exists band_messages_body_check;
alter table band_messages add constraint band_messages_body_check check (char_length(btrim(body)) between 1 and 12000);
