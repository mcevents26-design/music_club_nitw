-- No-show marks and ended-slot lock for the Progress page. Run once in the Supabase SQL Editor, after supabase-goals.sql.
-- If you run it again later, run supabase-reviews.sql again after it: that file adds reviewers to is_slot_tracker().
-- Members can't read no_shows. Day managers and the tracker admin can.
-- Only that day's manager can add or remove a mark, and only through mark_no_show / unmark_no_show.
-- Not added to supabase_realtime on purpose: realtime doesn't apply RLS to DELETE events,
-- so an undo would send its week/day/slot to every subscribed member. The portal reloads marks instead.

create table if not exists no_shows (
  week       int  not null,
  day        text not null,
  slot       text not null,
  marked_by  text not null references members(name),
  created_at timestamptz not null default now(),
  primary key (week, day, slot)
);
alter table no_shows enable row level security;

-- who sees every day on the Progress page: any day manager, plus the tracker admin
create or replace function is_slot_tracker() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from day_managers m where m.manager = (select name from me()))
      or (select name from me()) = 'Chivukula Vydik'
$$;

drop policy if exists "trackers read no-shows" on no_shows;
create policy "trackers read no-shows" on no_shows for select using ( is_slot_tracker() );
-- no insert / update / delete policies: writes only go through the functions below

create or replace function mark_no_show(w int, d text, s text) returns void
language plpgsql security definer set search_path = public as $$
declare
  who text := (select name from me());
  b bookings;
  h int;
  ends timestamptz;
begin
  if who is null or not exists (select 1 from day_managers m where m.day = d and m.manager = who) then
    raise exception 'Only that day''s manager can mark a no-show';
  end if;
  select * into b from bookings where week = w and day = d and slot = s;
  if b.week is null or b.hold then raise exception 'There is no booking to mark'; end if;
  -- same hour rule as api/_slots.js
  h := split_part(s, '-', 1)::int;
  if s like '%*' or h < 9 then h := h + 12; end if;
  ends := (to_date(w::text, 'YYYYMMDD')
           + array_position(array['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'], d) - 1
           + make_interval(hours => h + 1)) at time zone 'Asia/Kolkata';
  if now() < ends then raise exception 'This slot has not ended yet'; end if;
  insert into no_shows (week, day, slot, marked_by) values (w, d, s, who)
  on conflict (week, day, slot) do nothing;
end $$;

create or replace function unmark_no_show(w int, d text, s text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from day_managers m where m.day = d and m.manager = (select name from me())) then
    raise exception 'Only that day''s manager can undo a no-show';
  end if;
  delete from no_shows where week = w and day = d and slot = s;
end $$;

-- a mark belongs to one booking: dropping it, moving it, or putting a different booking in that hour clears it.
-- A rename clears it only when a member does it (song merges run from the SQL Editor keep their marks)
create or replace function clear_no_show() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE'
     or (old.week, old.day, old.slot) is distinct from (new.week, new.day, new.slot)
     or old.booked_by is distinct from new.booked_by
     or (old.song is distinct from new.song and (select name from me()) is not null) then
    delete from no_shows where week = old.week and day = old.day and slot = old.slot;
  end if;
  return null;
end $$;
drop trigger if exists bookings_clear_no_show on bookings;
create trigger bookings_clear_no_show after update or delete on bookings
  for each row execute function clear_no_show();

-- once a slot has ended, only that day's manager can drop it or change its song, booker or goal.
-- Stops a booker erasing their own mark, or dodging "not wrapped up" by dropping the slot or clearing its goal.
-- close_slot still works: it changes only outcome and leftover
create or replace function lock_ended_booking() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  who text := (select name from me());
  h int;
  ends timestamptz;
begin
  -- server jobs, the SQL Editor, old relative-week rows and the day's manager pass
  if who is null or old.week < 10000
     or exists (select 1 from day_managers m where m.day = old.day and m.manager = who) then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  h := split_part(old.slot, '-', 1)::int;
  if old.slot like '%*' or h < 9 then h := h + 12; end if;
  ends := (to_date(old.week::text, 'YYYYMMDD')
           + array_position(array['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'], old.day) - 1
           + make_interval(hours => h + 1)) at time zone 'Asia/Kolkata';
  if now() >= ends and (tg_op = 'DELETE'
     or (old.week, old.day, old.slot, old.song, old.booked_by, old.goal)
        is distinct from (new.week, new.day, new.slot, new.song, new.booked_by, new.goal)) then
    raise exception 'This slot has ended. Ask the day''s manager to change it';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
drop trigger if exists bookings_lock_ended on bookings;
create trigger bookings_lock_ended before update or delete on bookings
  for each row execute function lock_ended_booking();

revoke execute on function is_slot_tracker() from public, anon;
revoke execute on function mark_no_show(int, text, text) from public, anon;
revoke execute on function unmark_no_show(int, text, text) from public, anon;
grant execute on function is_slot_tracker() to authenticated;
grant execute on function mark_no_show(int, text, text) to authenticated;
grant execute on function unmark_no_show(int, text, text) to authenticated;
