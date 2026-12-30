-- Reviewers (GenSecs) and their reviews, for the Review tab. Run once in the Supabase SQL Editor, after supabase-no-shows.sql.
-- If supabase-no-shows.sql is ever run again, run this file again after it: both define is_slot_tracker().

create table if not exists reviewers (
  name text primary key references members(name) on delete cascade
);
alter table reviewers enable row level security;
-- no policies: change this list here in the SQL Editor. Names must match members.name exactly
insert into reviewers (name) values ('Niyati'), ('Jaeden'), ('Chivukula Vydik') on conflict (name) do nothing;

create or replace function is_reviewer() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from reviewers r where r.name = (select name from me()))
      or coalesce((select name from me()) = 'Chivukula Vydik', false)
$$;

-- reviewers also see no-show marks and every song on Progress
create or replace function is_slot_tracker() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from day_managers m where m.manager = (select name from me()))
      or is_reviewer()
$$;

-- one row per review, about a member or a song, never both
create table if not exists reviews (
  id         bigserial primary key,
  kind       text not null check (kind in ('wrap','noshow','stuck','checkin','semester')),
  member     text references members(name) on delete cascade,
  song_key   text,
  slot_keys  text[] not null default '{}',
  note       text check (char_length(note) <= 500),
  reviewer   text not null references members(name) on delete cascade,
  created_at timestamptz not null default now(),
  check (num_nonnulls(member, song_key) = 1)
);
-- first day of the semester a 'semester' note is about: notes are often written after it ends.
-- Added separately so this file also updates a reviews table made before the column existed
alter table reviews add column if not exists semester date;
alter table reviews drop constraint if exists reviews_semester_check;
alter table reviews add constraint reviews_semester_check check ((kind = 'semester') = (semester is not null));
alter table reviews enable row level security;
drop policy if exists "reviewers read reviews" on reviews;
create policy "reviewers read reviews" on reviews for select using ( is_reviewer() );
drop policy if exists "reviewers add reviews" on reviews;
create policy "reviewers add reviews" on reviews for insert
  with check ( is_reviewer() and reviewer = (select name from me()) );
drop policy if exists "reviewers undo own reviews" on reviews;
create policy "reviewers undo own reviews" on reviews for delete
  using ( is_reviewer() and reviewer = (select name from me()) );

revoke execute on function is_reviewer() from public, anon;
grant execute on function is_reviewer() to authenticated;

-- since 30 Oct 2026 Supabase gives new tables no API access by itself. Row-level security above still decides who sees what.
-- no_shows is here in case it was made after that date; granting twice does no harm
grant select on no_shows to authenticated, service_role;
grant select on reviewers to service_role;
grant select, insert, delete on reviews to authenticated;
grant usage on sequence reviews_id_seq to authenticated;
-- don't add reviews to supabase_realtime: deletes would reach every member
