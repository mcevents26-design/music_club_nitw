# Architecture

A static site plus a few serverless functions, with Supabase holding all state. No servers to run, nothing to patch. Everything fits in free tiers.

## System overview

```mermaid
flowchart LR
  subgraph Browser["Member's browser / installed PWA"]
    Pages["HTML pages<br/>(React via support.js)"]
    DB["db.js<br/>data layer"]
    SW["sw.js<br/>service worker"]
  end

  subgraph Vercel
    Static["Static hosting<br/>+ rewrites (vercel.json)"]
    API["api/*.js<br/>serverless functions"]
    VCron["Vercel cron<br/>daily 07:00 IST"]
  end

  subgraph Supabase
    Auth["Auth<br/>Google OAuth + email OTP"]
    PG[("Postgres<br/>+ row-level security")]
  end

  GHA["GitHub Actions<br/>every 15 min"]
  SMTP["Gmail SMTP"]
  Push["Web Push services<br/>(FCM / APNs)"]
  GCal["Google Calendar API"]

  Pages --> Static
  Pages --> DB
  DB -- "anon key + user JWT" --> PG
  DB --> Auth
  Pages -- "fetch /api/*" --> API
  API -- "service role key" --> PG
  API --> SMTP
  API --> Push
  API --> GCal
  Push --> SW
  VCron -- "/api/todays-slots" --> API
  GHA -- "/api/notify-events" --> API
```

## Two keys, two trust levels

This is the most important design decision.

| Who | Key | Can do |
|---|---|---|
| Browser (`db.js`) | **anon** key, public in `supabase-config.js` | Only what Postgres row-level security allows for the signed-in user |
| `api/*` functions | **service role** key, Vercel env var only | Everything. So each function checks the caller's JWT and membership itself |

Reads and writes from the portal go **directly from the browser to Supabase**. The RLS policies (in `supabase-setup.md` and `supabase-*.sql`) are the real access control:

- Only people with a row in `members` see anything.
- You can only book, edit, or drop slots as yourself. That day's manager can edit any slot on their day.
- Minutes for the Tech or Core team are never sent to other teams. The server refuses the row, so there's nothing to find in page source.
- Push subscriptions are readable and writable only by their owner.

The functions in `api/` exist only for things the browser **can't** do safely: sending email, sending push, calling Google with the club's refresh token, and anything on a schedule.

## Data model

```mermaid
erDiagram
  members ||--o{ bookings : "booked_by"
  members ||--o| profiles : "member_name"
  members ||--o{ minutes : "author"
  members ||--o{ push_subs : "member_name"
  members ||--o{ day_managers : "manager"
  members ||--o| reviewers : "name"
  members ||--o{ reviews : "member, reviewer"
  songs ||--o{ bookings : "song_id"

  members {
    text name PK
    text email UK
    text team "Core | Tech | Core + Tech"
  }
  bookings {
    int week PK "Monday as YYYYMMDD"
    text day PK
    text slot PK "6-7, 9-10*, ..."
    text song
    text[] players
    bool notified
    bool hold "manager hold, not a jam"
    text goal "what the slot is for, max 200"
    text outcome "done | partly | missed"
    text leftover "what's still to do, max 200"
    bool wrap_notified "after-slot push sent"
  }
  minutes {
    bigint id PK
    date meeting_date
    text audience "Combined | Core | Tech"
  }
  events {
    bigint id PK
    date event_date
    time event_time "IST"
    bool all_members
    text[] participants
    text meet_link
    bool notified_1d
    bool notified_15m
  }
  songs {
    bigint id PK
    text name
    text name_key UK "song_key(name), dedupe"
  }
  day_managers {
    text day PK
    text manager
  }
  push_subs {
    text endpoint PK
    text member_name
    jsonb sub
  }
  no_shows {
    int week PK
    text day PK
    text slot PK
    text marked_by "that day's manager"
    timestamptz created_at
  }
  reviewers {
    text name PK "GenSecs"
  }
  reviews {
    bigint id PK
    text kind "wrap | noshow | stuck | checkin | semester"
    text member "a member or a song, never both"
    text song_key
    text[] slot_keys "the slots reviewed"
    text note "max 500"
    date semester "first day, semester notes only"
    text reviewer
  }
```

### Slot codes

Slots are stored as strings. Times are IST.

| Code | Means |
|---|---|
| `6-7`, `8-9` | hour < 9 → PM (18:00, 20:00) |
| `9-10`, `11-12` | hour ≥ 9 → AM |
| `9-10*`, `12-1*` | `*` = late night → +12 (21:00, 24:00) |

`week` is the Monday of the week as `YYYYMMDD`. This logic is in `api/_slots.js` (`slotHour`, `slotStart`), shared by every function that needs it and covered by `test/slots.test.js`.

## Key flows

### Sign-in

```mermaid
sequenceDiagram
  actor U as Member
  participant P as Portal (db.js)
  participant A as /api/send-otp
  participant S as Supabase Auth
  participant M as Gmail SMTP

  alt Google
    U->>P: Sign in with Google
    P->>S: signInWithOAuth (hd=student.nitw.ac.in)
    S-->>P: session (JWT)
    P->>P: reject if email domain ≠ allowedDomain
  else Email code (also used to set / reset a password)
    U->>P: enter @student.nitw.ac.in email
    P->>A: POST email
    A->>A: validate institute domain
    A->>S: admin generate_link → email_otp
    A->>M: send branded OTP email
    U->>P: type code
    P->>S: verifyOtp → session (JWT)
  end
```

`/api/verify-otp` is the older stateless path: the code is bound to `email:otp:expiry` by an HMAC with `OTP_SECRET`, so no database is needed. It compares with `timingSafeEqual`.

### Creating an event

```mermaid
sequenceDiagram
  actor U as Member
  participant P as Portal
  participant CE as /api/create-event
  participant G as Google Calendar
  participant DB as Supabase
  participant NE as /api/notify-new-event

  U->>P: fill event form, click "Generate Meet"
  P->>CE: POST + Bearer JWT
  CE->>DB: verify JWT, check members row
  CE->>G: insert event with conferenceData
  G-->>CE: hangoutLink
  CE-->>P: meet_link
  P->>DB: insert events row (RLS)
  P->>NE: POST event details + Bearer JWT
  NE->>DB: verify JWT, check members row
  NE->>NE: keep only roster emails, escape text, accept meet_link only if https://meet.google.com/...
  NE-->>U: email (BCC) + push to invitees
```

### Slot goals

A song booking carries a `goal`. Once the slot has ended, anyone in it (booker or player) or that day's manager records an `outcome` and, unless it's `done`, the `leftover`. The leftover pre-fills the goal of the member's next booking of that song.

- **Closing** goes through the `close_slot` function (`supabase-goals.sql`), not a plain update: players can't update a booking they didn't make, and the function checks who is asking, that the slot has ended (same hour rule as `api/_slots.js`) and that the outcome is valid.
- **Rebook gate**: a new booking of a song is held until the member's last ended slot of it is closed. The booking form shows the close form and carries on. The portal scans every booking for this, not just this week and next, so Sunday's slot still counts on Monday. Manager moves, swaps and edits are never gated, and a member can't drop an ended, unclosed slot (that would dodge the gate). The day's manager can.
- **Writes**: `saveBooking` always writes `goal`, `outcome` and `leftover` (null when absent). It's an upsert, so a left-out column would keep the old row's value and a swap would leave a goal on the wrong song.
- Goals live on `bookings`, not `bands`, because band rows are pruned after 28 days. Bookings from before goals have none and are never prompted or gated.

### Progress page and slot tracking

**Why:** day managers need to see whether jam slots are being used well and nudge people early, without turning honest wrap-ups into a punishment. If marking "missed" got people flagged, everyone would mark Done.

**Who sees what.** Every member gets a Progress tab: goal history (date, goal, outcome, what's left) for the songs they play in. There are no flags, counts or no-show marks. Day managers, reviewers (see Review tab) and the tracker admin (`TRACKER_ADMIN` in the portal, the same name in `is_reviewer()` in SQL) see every song and every day, plus **Needs attention** at the top. There are no scores, percentages, rankings or leaderboard.

**Flags** (`slotFlags()` in `review-stats.js`, covered by `test/progress.test.js`). They look only at slots that ended in the last 4 weeks and ignore holds. Each flag lists the exact slots behind it.

| Flag | When | Against |
|---|---|---|
| Not wrapped up | 2+ slots with a goal ended 24 h+ ago and nobody closed them | the booker |
| No-show | 1+ slot that day's manager marked "Didn't turn up" (any booking that isn't a hold) | the booker |
| Needs help | the song's last 3 closed slots were all partly or missed | the song, not a person |

One partly or missed slot is never a flag. A slot marked no-show counts only as a no-show, never also as not wrapped up. Practice and personal slots and bookings without a goal count only for no-shows.

**No-shows.** There is no member check-in. That day's manager marks an ended slot "Didn't turn up" (My day, which has a Last week view so Sunday can be marked on Monday, or the Progress history) and can undo it. An unmarked slot is unknown and is never shown as attended. Marks live in their own `no_shows` table, not on `bookings`, because every member can read `bookings`. RLS lets only trackers read it, and writes go only through `mark_no_show` / `unmark_no_show`, which check that the caller manages that day, the booking exists, isn't a hold and has ended. `no_shows` is deliberately **not** in the realtime publication: realtime doesn't apply RLS to DELETE events, so an undo would reach every subscribed member. The portal reloads marks when Progress or My day opens and after each mark or undo.

**Ended slots are locked** (`lock_ended_booking` trigger). Once a slot has ended, only that day's manager can drop it or change its hour, song, booker or goal. This stops a booker erasing their own no-show or dodging "not wrapped up" by dropping the slot or clearing its goal. Players, outcome and leftover can still change, so `close_slot` keeps working for the booker and players. Server jobs and the SQL Editor (no signed-in member) pass. The portal hides Edit and Drop on ended slots for everyone but that day's manager.

**A mark belongs to one booking** (`clear_no_show` trigger). Dropping the booking, moving it, changing its booker, or a member renaming its song clears the mark. A swap rewrites both hours, so both marks go. Song merges run from the SQL Editor keep their marks.

**Messages are never automatic.** Message on a flagged slot opens the existing slot message box with editable text, and only that day's manager can send it (`api/slot-message.js` checks). It goes to everyone on that slot, so the text is about the slot, not one person.

Not built: scores or penalties, member check-in, and automatic messages.

### Review tab

**Why:** the GenSecs review each member every semester. The tab gives them stats only. It never suggests questions, scores or ranks anyone, and never messages a member.

**Who sees it.** People in the `reviewers` table, plus the tracker admin. The portal asks the database (`is_reviewer()`) after sign-in and shows the tab only on a yes. Row-level security on `reviews` is the real check: only reviewers read them, and a reviewer can add and undo only their own. Reviewers also count as trackers on Progress, but marking a no-show, messaging and changing slots still belong to that day's manager. Local mode has no table, so there the tracker admin is the reviewer.

**One set of rules.** `review-stats.js` holds the booking rules (`notSong`, `songIdent`, `slotEnd`, `slotFlags`) and the Review counts. The portal loads it as a plain script before its own code and calls it, so Progress and Review use the same rules. It has no page or database code, so Node can `require()` it too.

**What counts.** A slot counts once it has ended. Manager holds and no-show slots never count. Practice and personal slots count for active members only. "Goals done" is Done out of wrapped-up slots, shown as "14 of 24". Song slots from before Slot Goals count as songs, and the page says goals weren't tracked for them. A slot belongs to the India date it starts on, so Monday's 12–1 AM slot is on Tuesday.

**Overview.** Today and the 6 days before, against the 7 before that. Then every song with a slot in the last 28 days:

| Status | When |
|---|---|
| Stuck | the song has the "needs help" flag; wins over the others |
| No recent slots | none in the last 14 days |
| On track | otherwise |

**Flags and Mark reviewed.** One card per flag from `slotFlags()`. Mark reviewed saves a `reviews` row with the flag's kind, its person or song, and its slot keys. The flag stays hidden, for every reviewer, while one saved review of the same kind and subject holds all its slots, so a new slot brings it back. Undo deletes the row. Progress still shows the flag to day managers.

**Monthly report.** `monthReport()` in `review-stats.js` compares a calendar month (India time) with the month before: counts, slots per week, songs that became stuck or went quiet, no-shows, goals done and, for the current month, slots coming up. "Became stuck" means stuck at the end of the month but not at its start. "Went quiet" means a slot in the month or the 14 days before it, but none in the month's last 14 days. Statuses are as of the end of the month, or now for the current one, using results as recorded today, because nothing stores when a slot was wrapped up. Download PDF is the browser's print with a print stylesheet.

**Monthly email.** On the 1st, `todays-slots` first emails everyone in `reviewers` last month's counts and a link (`/portal?review=2026-12`). `api/_monthly-report.js` reads the rows and calls the same `monthReport()`, so page and email can't disagree. It has no names, of members or songs. If anything can't be read, no report is sent, and the daily digest still goes out. It's a snapshot: the page changes if a slot is wrapped up later.

**Semesters.** `semesters()` works them out from `ACAD_EVENTS`: entries titled "End-Semester Exams" with tag `exam`. Exams ending within 30 days of each other close the same semester, on the latest end date, and the next one starts the day after. The first starts at the calendar's first date. With no later exam in the calendar, the last semester stays open. Add new dates to `ACAD_EVENTS` without removing old ones, or past semesters lose their edges. Bookings from before the calendar's first date appear in monthly pages only.

**People and the semester report.** A slot is 1 hour, counted once for each person on it, as booker or player. The semester report has one row per member, sorted by name. A member's page shows a month (against the month before) or a semester. "Slots they booked" lists results only for slots they booked themselves, including no-shows, which never count as hours. A song's result is its latest wrapped-up slot they were on. "Left over most often" groups the same words, ignoring case and punctuation, so "bridge" and "the bridge" stay apart. Local mode has no club list, so People shows whoever is on a booking.

**Semester notes** are `reviews` rows of kind `semester`, with `semester` set to its first day, so a note written after the exams still belongs to the right one. Other review notes show in the semester they were written in.

**Notes are private.** `reviews` is not in the realtime publication (same reason as `no_shows`), so the portal reloads it when the tab opens. In server mode, notes are never written to `localStorage` and are cleared on sign-out.

**Loading everything.** Supabase returns 1,000 rows at most per request. `allRows()` in `db.js` reads bookings, no-show marks and reviews page by page, sorted by primary key, until none are left. If any page fails the whole load fails, so stats are never built on part of the data. If no-show marks can't be loaded, trackers see an error, because those slots would otherwise be counted.

### Scheduled jobs

| Job | Trigger | Does |
|---|---|---|
| `notify-events` | GitHub Actions, every 15 min | Event reminders at ≤ 24 h and ≤ 15 min, jam-slot reminders at ≤ 60 min (with the goal), a "How did the slot go?" push 0–3 h after a slot with a goal ends and nobody has closed it (`wrap_notified`), deletes minutes older than 4 months. `notified*` flags make it idempotent, so a late or duplicate ping never double-sends. |
| `todays-slots` | Vercel cron `30 1 * * *` (07:00 IST) | One personal digest email per member, plus push for anyone playing today. On the 1st, also the GenSecs' monthly report. Refuses to run without `CRON_SECRET`. |

The 15-minute job runs on GitHub Actions because Vercel's Hobby plan only allows daily crons. GitHub can delay scheduled runs by a few minutes. The time windows in `notify-events` are wide enough that this doesn't matter.

## Notifications

Every notification is **email first, push second**. `pushTo()` in `api/_push.js` never throws. It returns 0 if VAPID keys are missing, and it deletes subscriptions that the push service reports as gone (404/410). A push failure can never block an email.

The service worker shows the push and, on tap, focuses an open portal tab or opens `/portal`.

## Frontend

- Each `*.dc.html` page is self-contained: markup, styles, and React components inline, rendered by `support.js` (a generated runtime, don't hand-edit). No bundler, no build step. What's in the repo is what's deployed.
- `db.js` is the only module that talks to Supabase. It has two modes behind one API. **Server mode** is used when `supabase-config.js` is filled in. **Local mode** uses `localStorage` for UI work with no backend.
- `sw.js` caches images and fonts cache-first. HTML, JS, and CSS go network-first so deploys show up right away. To force every visitor to drop cached assets, bump `CACHE`.

## Deployment and CI

```mermaid
flowchart LR
  Dev["git push / PR"] --> CI["GitHub Actions: ci.yml<br/>npm test on Node 22 and 24"]
  CI -->|master, tests pass| Gate{{"release environment:<br/>owner approves"}}
  Gate --> Prod["vercel deploy --prod"]
  Dev --> V["Vercel Git integration"]
  V -->|other branches| Prev["Preview URL"]
```

Vercel's automatic deploy of `master` is off (`vercel.json`). Production goes out only after the owner approves the `deploy` job.

The tests run offline (`node:test`, no extra dependencies). They cover API auth and validation, the OTP crypto, slot-time math, email HTML escaping, and broken-link and config checks across the whole static site.

## Known limitations

- `send-otp` has no rate limit of its own. It only sends to `@student.nitw.ac.in` addresses with fixed content, but someone could repeatedly trigger codes to one student's inbox. Add a per-email cooldown if that happens.
- `notify-events` is unauthenticated so the GitHub cron can ping it. The `notified*` flags make extra pings harmless.
