alter table bookings add column if not exists goal text check (char_length(goal) <= 200);
alter table bookings add column if not exists outcome text check (outcome in ('done','partly','missed'));
alter table bookings add column if not exists leftover text check (char_length(leftover) <= 200);
alter table bookings add column if not exists wrap_notified boolean not null default false;

create or replace function close_slot(w int, d text, s text, result text, remaining text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  who text := (select name from me());
  b bookings;
  h int;
  ends timestamptz;
begin
  select * into b from bookings where week = w and day = d and slot = s for update;
  if who is null or b.week is null
     or not (who = b.booked_by or who = any(b.players)
             or exists (select 1 from day_managers m where m.day = d and m.manager = who)) then
    raise exception 'Not your slot';
  end if;
  if b.hold or b.goal is null then raise exception 'This slot has no goal'; end if;
  -- same hour rule as api/_slots.js
  h := split_part(s, '-', 1)::int;
  if s like '%*' or h < 9 then h := h + 12; end if;
  ends := (to_date(w::text, 'YYYYMMDD')
           + array_position(array['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'], d) - 1
           + make_interval(hours => h + 1)) at time zone 'Asia/Kolkata';
  if now() < ends then raise exception 'This slot has not ended yet'; end if;
  if result is null or result not in ('done','partly','missed') then raise exception 'Pick an outcome'; end if;
  if result <> 'done' and coalesce(btrim(remaining), '') = '' then raise exception 'Say what is left'; end if;
  update bookings set outcome = result,
    leftover = case when result = 'done' then null else btrim(remaining) end
  where week = w and day = d and slot = s;
end $$;
revoke execute on function close_slot(int, text, text, text, text) from public, anon;
grant execute on function close_slot(int, text, text, text, text) to authenticated;
