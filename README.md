# Music Club NITW

[![CI](https://github.com/mcevents26-design/music_club_nitw/actions/workflows/ci.yml/badge.svg)](https://github.com/mcevents26-design/music_club_nitw/actions/workflows/ci.yml)
[![reminders](https://github.com/mcevents26-design/music_club_nitw/actions/workflows/reminders.yml/badge.svg)](https://github.com/mcevents26-design/music_club_nitw/actions/workflows/reminders.yml)

Website and member portal for the Music Club at NIT Warangal.
Live at **https://music-club-nitw.vercel.app**

- **Public site**: home, gallery, announcements.
- **Member portal** (`/portal`): sign in with an `@student.nitw.ac.in` account, book jam-room slots, see the club roster, post minutes of meetings, create events with auto-generated Google Meet links, and see their own MC Recap '26 slides.
- **Slot goals**: every song booking says what the slot is for. Afterwards someone in it records done, partly or missed and what's left, which becomes the next goal for that song. A song can't be rebooked until its last ended slot is wrapped up.
- **Progress**: goal history per song for every member. Day managers also get "Needs attention": slots not wrapped up, no-shows they marked, and songs stuck on unfinished goals, each with an editable message to the slot.
- **Band chats**: one private chat per song for the people playing it, with @-tags, voice calls (whole band or one bandmate) and message deletion. Messages are encrypted at rest; chats are removed after 4 weeks without a booked slot.
- **Notifications**: branded emails and phone push for new events, band calls, missed calls and @-tags, 1-day and 15-minute event reminders, jam-slot reminders 1 hour ahead (with the slot's goal), a "how did the slot go?" push after each slot with a goal, a daily "today's slots" digest, and direct messages from slot managers.
- **Installable** as a PWA, with a service worker for offline assets and push.

## Tech stack

| Layer | What |
|---|---|
| Frontend | Static HTML pages with React, rendered by a small bundled runtime (`support.js`). No build step. |
| Backend | Vercel serverless functions in `api/` (Node.js, CommonJS) |
| Database + auth | Supabase (Postgres with row-level security, Google OAuth, email OTP) |
| Email | Nodemailer over Gmail SMTP |
| Push | Web Push (VAPID) via `web-push` |
| Calendar | Google Calendar API (Meet links) |
| Voice calls | WebRTC in the browser (`voice.js`), signalling over Supabase Realtime |
| Scheduling | Vercel cron (daily digest) + GitHub Actions cron every 15 min (reminders) |

## Architecture

The site is plain static pages plus a few serverless functions. All data lives in Supabase. There are no servers to run, it has no build step, and everything fits in free tiers.

```mermaid
flowchart LR
  subgraph Browser["Browser / installed PWA"]
    Pages["HTML pages<br/>(React via support.js)"]
    DB["db.js<br/>data layer"]
    SW["sw.js<br/>service worker"]
  end

  subgraph Vercel
    Static["Static hosting<br/>+ rewrites"]
    API["api/*.js<br/>serverless functions"]
    VCron["Vercel cron<br/>daily 07:00 IST"]
  end

  subgraph Supabase
    Auth["Auth<br/>Google OAuth + email OTP"]
    PG[("Postgres<br/>+ row-level security")]
  end

  GHA["GitHub Actions<br/>every 15 min"]
  SMTP["Gmail SMTP"]
  Push["Web Push<br/>(FCM / APNs)"]
  GCal["Google Calendar"]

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

### Design decisions

| Decision | Why |
|---|---|
| **Browser talks to Supabase directly** with the public anon key | No API layer is needed for reads and writes. Postgres **row-level security** is the access control: non-members see nothing, you can only book as yourself, and Tech/Core minutes never reach the other team. |
| **The service role key is only in `api/`** (Vercel env) | Functions do what the browser can't safely do: send email and push, call Google with the club's token, run schedules. Each one checks the caller's JWT and roster membership itself. |
| **Chat messages only through `/api/band-chat`** | Messages are sealed with AES-256-GCM using `CHAT_KEY`, which lives only in Vercel. A database dump shows ciphertext. Browsers cannot write `band_messages` directly. |
| **Email first, push second** | `pushTo()` never throws and is skipped without VAPID keys, so a push failure can't block an email. |
| **Idempotent reminders** (`notified*` flags) | The GitHub cron can be late or fire twice without anyone getting a duplicate. |
| **GitHub Actions for the 15-min cron** | Vercel's Hobby plan only allows daily crons. |
| **No build step** | What's in the repo is what's deployed. Pages are self-contained HTML. |
| **Two-mode data layer** (`db.js`) | Leave `supabase-config.js` empty and the portal runs on `localStorage`, so you can work on the UI without a backend. |

### Request flow: creating an event

```mermaid
sequenceDiagram
  actor U as Member
  participant P as Portal
  participant CE as /api/create-event
  participant G as Google Calendar
  participant DB as Supabase
  participant NE as /api/notify-new-event

  U->>P: fill event form, "Generate Meet"
  P->>CE: POST + Bearer JWT
  CE->>DB: verify JWT, check roster
  CE->>G: insert event with Meet
  G-->>CE: hangoutLink
  CE-->>P: meet_link
  P->>DB: insert events row (RLS)
  P->>NE: POST + Bearer JWT
  NE->>DB: verify JWT, check roster
  NE-->>U: escaped email (roster only) + push
```

### Data model

```mermaid
erDiagram
  members ||--o{ bookings : "booked_by"
  members ||--o| profiles : "member_name"
  members ||--o{ minutes : "author"
  members ||--o{ push_subs : "member_name"
  members ||--o{ day_managers : "manager"
  songs ||--o{ bookings : "song_id"
  songs ||--o{ bands : "song_id"
  bands ||--o{ band_messages : "band_id"
  members {
    text name PK
    text email UK
    text team
  }
  bookings {
    int week PK
    text day PK
    text slot PK
    text song
    bool notified
  }
  events {
    bigint id PK
    date event_date
    bool notified_1d
    bool notified_15m
  }
```

The sign-in flow, slot-time encoding, service-worker caching and known limitations are in **[ARCHITECTURE.md](ARCHITECTURE.md)**.

## Project structure

```
├── Music Club NITW.dc.html   home page (served at /)
├── Member Portal.dc.html     member portal (served at /portal)
├── Gallery.dc.html           gallery
├── Announcements.dc.html     announcements
├── voice.js                  WebRTC band voice calls
├── db.js                     portal data layer: Supabase or local demo mode, same API
├── supabase-config.js        public Supabase URL + anon key
├── sw.js                     service worker: asset cache, push notifications
├── manifest.json             PWA manifest
├── support.js                generated React page runtime (do not edit)
├── image-slot.js             <image-slot> web component
├── rainGlass.js, RainGlass.jsx   WebGL rain-on-glass effect
├── private/recap/            per-member recap slides (served only via /api/recap)
├── oblivion/                 assets + scripts for the Oblivion event theme
├── api/                      serverless functions (see below)
├── supabase-*.sql            schema migrations, run in order in the Supabase SQL editor
├── supabase-setup.md         one-time backend setup guide
├── test/                     automated tests (node:test)
└── .github/workflows/        CI + reminder cron
```

### API endpoints

| Endpoint | Method | Auth | Purpose |
|---|---|---|---|
| `/api/send-otp` | POST | institute email | Email a one-time sign-in code |
| `/api/verify-otp` | POST | signed token | Verify a code (HMAC-signed, 10-min expiry) |
| `/api/create-event` | POST, DELETE | member JWT | Create a Google Calendar event with a Meet link; DELETE removes it after the portal event is deleted |
| `/api/notify-new-event` | POST | member JWT | Email + push everyone invited to a new event (roster addresses only) |
| `/api/slot-message` | POST | that day's manager | Message the people booked on a jam slot |
| `/api/band-chat` | GET / POST | band member JWT | Read, send and delete band chat messages (encrypted at rest); delete a whole chat |
| `/api/band-call` | POST | band member JWT | Ring the band or one bandmate, missed-call and @-tag notifications |
| `/api/recap` | GET | member JWT | The caller's own MC Recap '26 slides |
| `/api/notify-events` | GET | – | Send due reminders and "how did the slot go?" pushes, purge minutes > 4 months old. Pinged every 15 min. |
| `/api/todays-slots` | GET | `CRON_SECRET` | Morning digest to every member (Vercel cron, 07:00 IST) |

`api/_push.js` (web push), `api/_chatkey.js` (chat encryption) and `api/_slots.js` (jam slot times) are shared helpers; the underscore stops Vercel exposing them.

## Running locally

```bash
npm install
cp .env.example .env      # fill in the values
npx vercel dev            # serves the pages and api/ on http://localhost:3000
```

Without Supabase values in `supabase-config.js`, the portal runs in **local demo mode**: data lives in your browser only, so you can work on the UI with no backend.

### Environment variables

Set these in Vercel → Project → Settings → Environment Variables (and `.env` for local dev):

| Variable | Used by |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | all API functions (server-side only, never put the service key in the site) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | all email |
| `OTP_SECRET` | signing OTP tokens |
| `ALLOWED_ORIGIN` | CORS |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` | Meet link generation |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | phone push (optional, emails still go without it) |
| `CRON_SECRET` | protects `/api/todays-slots` |
| `CHAT_KEY` | band chat encryption (32 random bytes, base64). Keep a copy: losing or changing it makes every stored message unreadable. |

Full backend setup, including the Google OAuth and refresh-token steps, is in **[supabase-setup.md](supabase-setup.md)**.

## Testing

```bash
npm run check        # all three via Turbo (cached)
npm run lint         # ESLint
npm run typecheck    # TypeScript checks the JS in api/ (no build, no .ts files)
npm test             # node:test
```

[Turborepo](https://turborepo.com) runs the three tasks in parallel and caches them (`turbo.json`). An unchanged task finishes instantly on the next run. Tests use Node's built-in runner and never touch the network, Supabase, or SMTP.

| File | Covers |
|---|---|
| `test/api.test.js` | OTP sign/verify round-trip and tampering (wrong code, wrong email, expired, forged expiry, malformed tokens); institute-email gating; auth checks on every protected endpoint; cron secret enforcement; date validation and hour rollover; jam-slot time mapping; HTML escaping in emails; push being a safe no-op without keys |
| `test/notify.test.js` | Email endpoints run end-to-end against fake Supabase and SMTP: forged, missing and non-member tokens are refused; HTML in event titles, descriptions and slot goals is escaped; outside addresses can't be mailed; the event lead can't be spoofed; the after-slot push skips holds, goal-less, closed, running and stale slots and is flagged only after it's sent |
| `test/progress.test.js` | Progress page rules, run on the portal's own code: each flag's threshold and the exact slots behind it, a no-show slot never also counting as not wrapped up, one partly or missed slot never flagging, members seeing no flags or marks, only the day's manager getting Message |
| `test/slots.test.js` | Jam slot times: every slot code, IST to UTC, midnight slots rolling into the next day |
| `test/chatkey.test.js` | Chat encryption round trip, plain-text passthrough, tamper detection |
| `test/site.test.js` | `vercel.json` routes and crons point at real files; manifest and service-worker precache entries exist; every local `src`/`href` in every page resolves (catches broken asset links before deploy) |

## CI/CD

| Workflow | Trigger | Does |
|---|---|---|
| [`ci.yml`](.github/workflows/ci.yml) | push to `master`, every PR | `npm ci` + `turbo run lint typecheck test` on Node 22 and 24, then the **approval-gated** production deploy |
| [`reminders.yml`](.github/workflows/reminders.yml) | every 15 min | pings `/api/notify-events` (Vercel Hobby crons only run daily) |

```mermaid
flowchart LR
  Push["push to master"] --> Test["test<br/>Node 22 + 24"]
  Test -->|pass| Wait{{"waiting for<br/>owner approval"}}
  Wait -->|Approve| Deploy["vercel deploy --prod"]
  Wait -->|Reject| Stop["not deployed"]
  PR["pull request / other branch"] --> Test2["test"] & Preview["Vercel preview URL"]
```

**Nothing reaches production without the repo owner's approval.**

- Vercel's automatic deploy of `master` is turned off (`git.deploymentEnabled` in `vercel.json`).
- Production deploys only from the `deploy` job, which runs in the `release` GitHub environment. That environment requires approval from the owner and only accepts `master`.
- To release: **Actions → the run → Review deployments → Approve**. GitHub also emails the reviewer.
- Other branches still get automatic Vercel preview URLs for testing.

The deploy job needs three repository secrets: `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`.

## Contributing

1. Branch off `master`.
2. Make the change. If it adds a function in `api/`, add a test in `test/api.test.js`.
3. `npm test`, then open a PR. CI must pass before merge.
4. Schema changes go in a new `supabase-<name>.sql` file. Keep row-level security on for every table.
