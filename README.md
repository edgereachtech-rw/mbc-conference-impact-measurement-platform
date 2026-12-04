# MBC Impact Intelligence Platform

A platform that follows each conference delegate from a pre-conference baseline, through the
conference days (check-ins, session feedback, Transfer Planning), to 30/60/90/180-day follow-ups,
so M.Bryan can measure what delegates actually applied after the event.

First pilot: ITTEC 2026, 12-13 November 2026, Lagos (hybrid). Production go-live: 7 November 2026.
The platform is event-agnostic: every record belongs to an event and event-specific values live in
the database, not in code, so future M.Bryan events reuse it.

The product backlog in [docs/backlog.md](docs/backlog.md) is the source of truth for stories,
acceptance criteria and the question bank. Engineering rules live in [CLAUDE.md](CLAUDE.md).

## Stack

- TypeScript everywhere, Node.js 24 LTS, pnpm workspaces
- `apps/web`: Next.js (App Router) + Tailwind CSS, built with `output: "standalone"`
- `apps/api`: Express 5 REST API (`/api/v1` from the next increment) with Zod validation and Prisma
- Worker: pg-boss job runner, shipped as a second entry point of `apps/api` (see below)
- `packages/shared`: Zod schemas, types and definitions shared by web, api and worker
- PostgreSQL 16, SMTP relay, Docker Compose

## Prerequisites

- Node.js 24 (see `.nvmrc`; `nvm use` picks it up)
- pnpm 10 (`npm install -g pnpm@10.18.3`, or `corepack enable pnpm` where permitted)
- PostgreSQL 16 only when you run the worker or Prisma migrations. The API, the web app and all
  current tests run without a database.

## Running locally

```bash
pnpm install          # installs all workspaces, builds packages/shared, installs git hooks
cp .env.example .env  # then set DATABASE_URL to the compose database (DB_* values in deploy/.env)
cp .env apps/api/.env && cp .env apps/web/.env  # each app loads the .env in its own folder
pnpm dev              # runs shared (tsc --watch), api (tsx watch) and web (next dev) in parallel
```

| URL                           | What                                       |
| ----------------------------- | ------------------------------------------ |
| http://localhost:33333        | Web app (Next.js)                          |
| http://localhost:44444/health | API health check: `{ status: "ok", time }` |

To run the worker (needs PostgreSQL reachable at `DATABASE_URL`):

```bash
pnpm --filter @mbc/api dev:worker   # logs "MBC Impact Intelligence Platform worker ready"
```

### Quality checks

```bash
pnpm lint        # ESLint + Prettier check across the repo
pnpm typecheck   # tsc --noEmit in every workspace (web first runs `next typegen`)
pnpm test        # Vitest in every workspace
pnpm build       # shared -> api (tsc) and web (next build, standalone output)
```

A Husky pre-commit hook runs lint-staged (ESLint fix + Prettier) on staged files.

### Database (Prisma 7)

Prisma lives in `apps/api`. The connection string comes from `DATABASE_URL`, read by
[apps/api/prisma.config.ts](apps/api/prisma.config.ts); without it `prisma generate` still works
but any command that connects fails. The generated client is written to `apps/api/src/generated`
(git-ignored) by `prisma generate`, which the api `build`, `typecheck` and `test` scripts run first.

```bash
pnpm --filter @mbc/api db:migrate   # prisma migrate dev: create and apply migrations locally
pnpm --filter @mbc/api db:deploy    # prisma migrate deploy: apply committed migrations (CI, servers)
pnpm --filter @mbc/api db:seed      # idempotent: ITTEC 2026 event, categories, ADMIN_EMAIL admin,
                                    # plus 10 test delegates when SEED_TEST_DELEGATES=true
pnpm --filter @mbc/api db:seed:demo # development only, idempotent: one complete demo event
```

Demo event for development (`db:seed:demo`, added 2026-11-06): creates `demo-conference-2026`, an
active hybrid event two weeks ahead with two dates, a two-day programme with feedback enabled on
the talks, the pre-conference assessment open now, the end-of-conference evaluation scheduled for
the last afternoon, follow-up waves 1 to 3 scheduled and the longer-term wave drafted, every stage
carrying its ITTEC question set, the two daily reflections as drafts, and 24 active, 2 pending,
1 cancelled and 4 test delegates whose addresses are under `demo.example.com` and who can sign in
(the mail reaches Mailpit). When the API is running it also saves ten delegates' pre-conference
answers through the real API, eight submitted and two drafts, so reports have data. It refuses to
run with `NODE_ENV=production`, never touches other events, and a second run only adds what is
missing. `API_URL` names the API (default `http://127.0.0.1:44444`); `SKIP_RESPONSES=true` leaves
the answers out.

Identity migration gate (Increment 1b, backlog D6.1 and D9): `pnpm --filter @mbc/api identity:backfill --dry-run`
classifies every registration and delegate account, verifies invariants H1 to H5 and rolls back
without writing a report; without `--dry-run` it commits and then writes one durable
`migration.identity_backfill` audit row (counts and ids only, exit code 0 only for a reported pass).
Runs are serialised by an advisory lock and numbered by `identity_backfill_run_seq`; the import
gate reads the report of the highest run number and stays closed while any run has no report.
Run it with the API stopped (sign-ins during a run fail H5). Imports stay disabled in this increment.

Database tests (`apps/api/src/db/*.test.ts` and `src/seed.test.ts`) run only when `DATABASE_URL`
points at a migrated database; otherwise they are skipped. Quick local database:

```bash
docker run -d --name mbc-dev-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=mbc_impact_test \
  -p 127.0.0.1:5433:5432 postgres:16.15-alpine3.23
export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/mbc_impact_test
pnpm --filter @mbc/api db:deploy && pnpm test
```

Schema conventions: UUID keys from `gen_random_uuid()`, snake_case tables, timestamps in UTC.
Three rules live as SQL inside the migration because the Prisma schema language cannot express
them: case-insensitive unique emails on `user_account`, one email per event for delegates not
marked `duplicate`, and the trigger that makes `audit_log` append-only. Services write audit rows
with `audit()` from [apps/api/src/lib/audit.ts](apps/api/src/lib/audit.ts) inside the same
transaction as the change they describe.

### Email

Outgoing mail goes through `apps/api/src/mail`: a `Mailer` interface, the Nodemailer SMTP
implementation (relay on servers, Mailpit locally with `MAIL_TRANSPORT=mailpit`) and an
in-memory mailer for tests. Templates (`invitation`, `magic-link`, `test-delivery`) share one
layout that renders HTML and plain text from the same content, using the brand tokens.

```bash
pnpm mail:test you@example.com                       # sends the delivery test, prints the SMTP response
pnpm mail:test you@example.com --template invitation
pnpm email:screenshots                               # renders what is in Mailpit to docs/screenshots/
```

DNS records, relay configuration, bounce handling and the deliverability checklist are in
[docs/email-setup.md](docs/email-setup.md).

## Folder map

```
.
├── apps/
│   ├── api/                  Express API + worker (one package, two entry points)
│   │   ├── prisma/schema.prisma
│   │   ├── prisma.config.ts  Prisma 7 config: schema path, migrations path, DATABASE_URL
│   │   └── src/
│   │       ├── app.ts        createApp(): Express app without a bound port (used by tests)
│   │       ├── server.ts     API entry point: listens on PORT (default 4000)
│   │       └── worker.ts     Worker entry point: boots pg-boss and logs "worker ready"
│   └── web/                  Next.js App Router app (mobile-first)
│       └── src/app/          layout.tsx, page.tsx, globals.css, page.test.tsx
├── packages/
│   └── shared/               @mbc/shared: Zod schemas, types, APP_NAME (built to dist/)
├── docs/                     Backlog and workplan (source of truth)
├── eslint.config.mjs         Single flat ESLint config for all workspaces
├── tsconfig.base.json        Shared compiler options; each workspace extends it
├── pnpm-workspace.yaml       Workspace globs and allowed dependency build scripts
└── .env.example              Documented environment variables (never commit .env)
```

## Design notes

**Why the worker lives inside `apps/api`.** The backlog describes the worker as "same codebase/image
as api". Keeping it as a second entry point (`src/worker.ts` next to `src/server.ts`) means one
`package.json`, one `tsconfig`, one Prisma client, one test suite and, later, one Dockerfile whose
command is either `node dist/server.js` or `node dist/worker.js`. A separate `apps/worker` package
would duplicate all of that for no benefit while the worker only shares code with the API.

**Why `packages/shared` is built to `dist/`.** The API is compiled with plain `tsc` to run on Node
without a bundler, so it consumes shared as ordinary compiled ESM with type declarations. A
`postinstall` script builds shared once after `pnpm install`, `pnpm build` rebuilds it first
(pnpm runs workspace scripts in dependency order) and `pnpm dev` keeps it rebuilding with
`tsc --watch`.

**Version choices.** TypeScript stays on 5.9 because typescript-eslint does not yet support the
7.x line. Prisma is pinned to 7.10.1 because 8 is still a release candidate. ESLint 10 is in use;
the Next.js ESLint plugins declare peer support only up to ESLint 9 but run correctly, so pnpm
prints peer warnings at install time that can be ignored until those plugins update.

## Design foundation (apps/web)

Signed-in screens (admin console and delegate area) share one console system in
`apps/web/src/components/console/` (shell, page header, panels, state panels, buttons); see
`docs/design-tokens.md`, "Console system". Public pages keep the ITTEC event identity.

The web app carries the ITTEC brand extracted from the live conference website. The full token
table, contrast results and asset notes are in [docs/design-tokens.md](docs/design-tokens.md).

- Tokens live in `apps/web/src/app/globals.css` as `--brand-*` CSS variables, exposed to Tailwind
  (`bg-brand-primary`, `shadow-card`, `min-h-tap`, ...) and mapped onto the shadcn/ui variables.
- Fonts: Poppins (body, headings) and Oswald (buttons, labels, hero) via `next/font`.
- shadcn/ui components are in `apps/web/src/components/ui` (Base UI primitives, 44px tap targets).
  Add more with `pnpm dlx shadcn@4.23.0 add <name>` from `apps/web`, then re-check sizes.
- App shell: `components/layout/site-header.tsx` and `site-footer.tsx`; event facts come from
  `apps/web/src/config/event.ts` until E1 moves them to the database.
- Reusable building blocks in `apps/web/src/components`: PageContainer, SectionHeading,
  FormSection, StickyActionBar, SaveStatus, StepProgress, RatingGroup, EmptyState, ErrorState.
- PWA: `app/manifest.ts` serves `/manifest.webmanifest`; icons are generated from the logo in
  `public/icons`.
- Screenshots: `pnpm build && pnpm screenshots` writes 360/768/1280px captures of `/`, `/signin`,
  `/account` and `/admin` to `docs/screenshots/`.

## Authentication and access control (Increment 1)

There is no public registration: delegate records come only from registration files an admin
imports per event (backlog E2, design note after E3), and a person keeps one platform identity
across events. Sign-in is for those imported identities and for staff accounts created by an admin.
Registration imports carry registration data only; attendance is recorded inside the platform as
its own workflow and is never derived from an imported file.
The import, identity linking and the delegate "My Events" view are the next increments (backlog
D10); the sign-in flow below is what Increment 1 delivered. A delegate who changes email contacts
the M.Bryan admin, who verifies the request under a policy still to be approved (backlog OQ-29),
updates the existing identity, revokes its sessions and outstanding links, and audits the change
(backlog E2-12); no new identity is created and the new address must verify before it signs in.

Passwordless sign-in lives in `apps/api/src/auth` and `apps/api/src/routes`:

- `POST /api/v1/auth/magic-link` emails a single-use link and a 6-digit code to a registered
  delegate (`registration_status` active in a non-archived event) or to an active staff account.
  The Increment 1 code also accepts `test` registrations; the requirements (backlog OQ-27, decided
  2026-10-29) confine that to development and staging, so Increment 1b removes it for production. The response is always `202` so addresses cannot be enumerated; unknown,
  cancelled and inactive addresses receive nothing. Rate limits (code defaults): 3 requests per
  email per 15 minutes; 10 link requests and 20 failed verifications per client address per hour.
  Production values are set in `deploy/.env` (`AUTH_RATE_LIMIT_PER_IP`, `AUTH_VERIFY_LIMIT_PER_IP`)
  and remain conditional on the confirmed venue headcount and network layout, because physical
  delegates share the venue's egress address; see the sizing note in `deploy/.env.example`.
- `POST /api/v1/auth/verify` takes `{ token }` or `{ email, code }`, consumes the token once
  (expiry `MAGIC_LINK_TTL_MINUTES`, default 15), links the registration to the account on first
  use, and sets the `mbc_session` cookie (HttpOnly, SameSite=Lax, Secure outside development,
  host-only, `SESSION_TTL_DAYS` absolute and `SESSION_IDLE_DAYS` idle lifetime).
- `GET /api/v1/auth/me` returns the signed-in user; `POST /api/v1/auth/sign-out` revokes the
  server-side session. Deactivating an account revokes all of its sessions.
- Authorization is server-side: `requireAuth`, `requireRole(...)` and `requireDelegate` in
  `apps/api/src/auth/middleware.ts`, with the pure rules in `auth/policies.ts` (delegates read
  only the records of their own identity; admins read any and correct records with an audit
  entry; only admins manage staff, and `admin` is the only account an admin can create). The
  `analyst`, `support` and `speaker` roles are retired (backlog D8 item 7; speaker removed
  2026-11-02 on request, so there is no speaker account and no speaker-facing screen): an account still carrying one cannot request a link, cannot verify, holds no usable
  session (`/auth/me` answers 401) and cannot be assigned; the enum values remain until no
  account carries them, and the identity backfill report lists such accounts. State-changing
  requests must carry an `Origin` matching `APP_URL` or `AUTH_ALLOWED_ORIGINS`.
- Eligibility is identity-based (backlog D8 items 1 to 4): a link or code is issued, and a
  verification succeeds, only when the address is the _current_ address of a platform identity
  that holds a registration with status active in a non-archived event (or the address belongs to
  an active staff account). Historical and provisional addresses never authenticate, even with a
  link issued before the change. Registrations with status `test` qualify only with
  `AUTH_ALLOW_TEST_REGISTRATIONS=true`, which production refuses to start with. The first
  verification links the account to the identity once; later events need no sign-in action, and
  `signed_up_at` is set per event record on the first sign-in while that record exists. The
  session principal carries the identity and every eligible record it owns, so a delegate can
  read only those. Run the identity backfill before this version serves an existing database.
- Only hashes of tokens, codes and session identifiers are stored; sign-in audit rows record who,
  when and a hashed IP, never a token or an email address.

Web: `/signin` (email, then code entry), `/signin/verify?token=…` (the emailed link; the token is
exchanged with a POST so mail scanners cannot consume it), `/account` (gated). In development the
Next dev server proxies `/api/*` to the API when `API_PROXY_URL` is set. In the Docker stacks the
API has an origin of its own instead (`API_PUBLIC_URL`), so the browser calls it directly and the
API answers CORS for the web origin.

## My Events, invitations and delegate accounts (Increments 1b and 1c)

- `GET /api/v1/me/events` and `GET /api/v1/me/events/:eventId` (backlog E3-10, D7): the events
  with a registration linked to the session's identity, resolved on the server, ordered upcoming
  first (soonest first) then past (most recent first); each carries the caller's own registration
  (status, attendance format, capacity, organisation, job title, country, first sign-in) and
  `attendance: not_recorded` until an attendance record exists (E6). Another identity's event id
  answers 404, staff accounts 403, an unlinked delegate account an empty list. Pending OQ-25,
  cancelled registrations, archived events and unpublished (draft) events are left out
  (`MY_EVENTS_VISIBILITY` in
  `apps/api/src/routes/me-events.ts`). `/account` renders this list.
- `POST /api/v1/events/:eventId/invitations` (E3-1, admin only; body `{ delegateIds? }`): sends
  the invitation email to every eligible registration of the event (or the listed ones) with a
  single-use link `/signin?invite=<token>` that pre-fills the email on the normal sign-in page;
  resending revokes the earlier link; the first sign-in marks the invitation accepted;
  `invitation.sent` / `invitation.send_failed` are audited without addresses. Requires
  `INVITATION_TTL_DAYS`. `GET /api/v1/auth/invitations/:token` resolves a link for the sign-in page
  without consuming it.
- `PATCH /api/v1/delegate-accounts/:accountId` (E2-13, admin only; body `{ status, reason }`):
  deactivation revokes every session at once, reactivation only clears the status; success writes
  `identity.account_status_changed`, a refusal (unknown or staff account, no change)
  `identity.account_status_refused`, a failure after acceptance `identity.account_status_failed`.
- `PATCH /api/v1/delegates/:id` (E2-4, E2-5) now also accepts `capacity` and `registrationStatus`
  (`active`, `pending` or `cancelled`; `duplicate` and `test` are never set this way; pending cannot
  sign in and is hidden from My Events), audited with old and new
  values.

## Event creation and configuration (backlog E1, brief of 2026-10-30)

Admin-only, from the console: `/admin/events/new` creates an event (profile plus at least one
date); `/admin/events/:eventId` carries the sections Event profile, Event dates, Sessions and
schedule, Assessment configuration, Review and publication, above the delegates and messages.

- Profile (`POST /api/v1/events`, `PATCH /api/v1/events/:id`): name, unique code generated from
  the name at creation (the slug, numbered when the name is already taken, never edited),
  description, type, organiser, format, time zone; optional theme, website, image URL, additional
  information. A venue is required for in-person and hybrid events.
- Dates (`PUT /api/v1/events/:id/dates`): picked one by one on a calendar, consecutive or not,
  stored as `event_date` rows; duplicates and empty lists are refused; `starts_on`/`ends_on`
  are derived from the earliest and latest date (OQ-30). Removing a date that still has
  sessions answers 409 `dates_have_sessions` with the counts.
- Sessions (`POST/PATCH/DELETE /api/v1/events/:id/sessions[/:sessionId]`): optional; must sit
  on a selected date (422 `date_not_in_event`); end after start; times are wall-clock in the
  event time zone. The schedule groups by date and keeps empty dates visible.
- Assessment stages (`PUT /api/v1/events/:id/assessments/:stage`): `pre_conference`,
  `during_conference`, `follow_up`, each with enabled, opens at, closes at, target, status,
  validated independently; windows are entered in the event time zone and stored as instants.
- Publication (`POST /api/v1/events/:id/status`): draft, active (published), archived.
  Publishing requires at least one date and the venue rule; archived events refuse changes
  (409 `event_archived`). `GET /api/v1/events/:id` serves the full configuration.
- Migration `20261031090000_event_setup` adds the profile columns and the `event_date`,
  `event_session` and `assessment_stage_config` tables, and backfills existing events with
  one date per day of their start-to-end range and three disabled stages.

## Assessment questions and answers (backlog E1-4, groundwork for E5, E11, E12)

Every enabled assessment stage carries questions that delegates answer (decided 2026-10-30).

- Admin (`/admin/events/:id`, Assessment configuration, "Manage questions"): per stage, a
  question list with order, type (short answer, long answer, single choice, multiple choice,
  rating scale, yes or no, number, date), required flag, measurement area and help text, plus
  suggested questions per measurement area of the brief. Routes:
  `GET/POST /api/v1/events/:id/assessments/:stage/questions`, `PATCH/DELETE .../questions/:qid`,
  `PUT .../questions/order`. Questions are versioned: editing a question that already has
  answers retires that version and creates version + 1 under the same `question_key`; deleting
  an answered question retires it. Every answer points at the exact version it answered.
- Sections (2026-10-30): questions can be grouped into titled sections with an optional
  introduction (`POST/PATCH/DELETE .../assessments/:stage/sections[/:sid]`, `PUT
.../sections/order`; a question carries `sectionId`, null for the untitled first group).
  Delegates see an open stage one section per step with Previous, Next, Save draft and a final
  Submit; a missing required answer sends them back to its section. Deleting a section keeps its
  questions and moves them to the first group. Migration `20261031150000_assessment_sections`.
- Rules: an enabled stage with no questions cannot be scheduled or opened (422
  `stage_without_questions`) and blocks publishing the event; the publish checklist says so.
- The delegate event page (`/account/events/:id`, 2026-10-31) is arranged in tabs in journey
  order: Overview (event facts, registration, journey), Assessments, Attendance, Daily
  reflections, Session feedback, Transfer plan. A link with a hash such as `#transfer-plan` (the
  reminder email) opens that tab; choosing a tab writes the hash so a reload keeps it.
- The Assessments tab shows one tab per enabled stage (with its state: open, submitted, closed,
  opens later), the stage still open to answer first; inside a stage, sections are shown one at a
  time with section buttons and Previous / Next, while answering and read-only alike.
- Delegate (`/account/events/:id`, "Assessments" tab): `GET /api/v1/me/events/:id/assessments`
  lists the enabled stages as upcoming, open or closed for the signed-in delegate's own
  registration; `PUT /api/v1/me/events/:id/assessments/:stage` saves a draft or submits
  (`submit: true`) after validating each answer against its question type and requiring every
  required question; a stage is answerable only when open and inside its window, and only until
  it is submitted (409 `already_submitted`). Answers never enter the audit log; `assessment.saved`
  and `assessment.submitted` record stage, registration id and counts.
- Question format for the pre-conference assessment and beyond (2026-10-30, backlog E5): a
  single-choice option may carry a score (averaged in reports; a blank score means "Not
  applicable" and is never counted as a low rating) and at most one option may be marked
  correct, which makes the question a knowledge question worth one point. A knowledge answer is
  scored when it is saved (`assessment_answer.correct`, `score` 1 or 0), the delegate sees at
  once whether it was right and which option was, and it cannot be changed afterwards (422
  `answers_invalid`, "cannot be changed"); the web form saves it the moment it is chosen.
  Delegates never receive `correct` or option scores. A multiple-choice option may be exclusive
  ("None of the above": cannot be combined with others) or "Other, please specify" (text
  required); the stored value is `{ selected, other }`.
- Marking belongs to the section (decided 2026-10-30): a section is "Not marked", "Rating
  scale" (stored as `scored`; renamed 2026-10-30 because "scored" read like marks) or
  "Knowledge questions" (`assessment_section.marking`, `POST/PATCH
.../sections` `{ marking }`). The API serves option scores only for questions in a scored
  section and the correct answer only for questions in a knowledge section, so a question moved
  out of a marked section becomes a plain choice and its marks stay inert until it is moved back.
  The builder shows the Score or Correct column according to the question's section, the
  section header shows the marking and the point total, and a single-choice question in a
  knowledge section without a correct tick is flagged. Questions outside a section are never
  marked. Migration `20261031200000_section_marking`.
- ITTEC content: the pre-conference questions of the pilot
  (`apps/api/src/assessments/ittec-pre-conference.ts`, from docs/full_platform_requirement.md
  section 7: expectations, seven practice statements, five knowledge questions with
  "I am not sure", seven confidence statements, tools in use) are data, not behaviour:
  `db:seed` loads them once into the ITTEC event's empty pre-conference stage. Other events
  share the format and enter their own questions. (Removed 2026-10-30 on request: the "Load
  example questions" button, "Repeat from another stage", the question role and the suggested
  question dropdown. Pairing pre and post answers for the final assessment is to be decided
  with that stage.)
- Stage summary (`GET .../assessments/:stage/summary`, shown on the stage card): invited
  (active registrations of the event), started, submitted, response rate, knowledge average
  (score out of the number of knowledge questions and percentage, over delegates who answered
  every knowledge question in a submitted response) and per-statement averages of scored
  single-choice questions, unscored options excluded.
- Builder additions: option table (label, code, score and correct for single choice; "only" and
  "text" for multiple choice), presets (frequency, confidence, quality), copy options from
  another question, paste a list. Delegate form: exclusive ticks clear the others, "Other"
  opens a text box.
- ITTEC window (decided 2026-10-30, set on the stage card, not in code): opens with the
  invitation, by 7 November 2026; closes at the start of Day 1, 12 November 2026, Africa/Lagos.
- Stage window (2026-10-30): `stageWindowState` in `@mbc/shared` decides what delegates see
  and both sides use it. Draft or disabled: hidden. Closed: closed whatever the dates.
  Scheduled or open: "Opens later" before "available from", closed after the deadline, open in
  between; a scheduled stage therefore opens by itself at its opening time and nobody has to
  change the status. The stage card prints the current state ("Open to delegates until …",
  "Delegates see "Opens later" until …") next to the stored status.
- Non-completers (E5-9, 2026-10-30): `GET .../assessments/:stage/non-completers` lists the
  eligible registrations without a submitted response (name, email, organisation, signed up,
  started). The stage page shows them under "Not yet submitted (n)" with "Email these
  delegates", which opens the message composer (E2-14) with those delegates selected.
- Sections submitted separately (decided 2026-10-30): `PUT .../assessments/:stage` takes
  `submitSection` (a section id, or `general` for the questions outside any section). The
  section's required questions must be answered; its answers then lock (422 `answers_invalid`,
  "already submitted", on any change) and a second submission of it is 409
  `already_submitted`. The response's `submittedAt` is set once every section with questions
  is submitted (`submit: true` still submits them all at once). Section submissions live in
  `assessment_section_submission` (migration `20261031210000_section_submissions`) and are
  served to the delegate as `response.submittedSections`. Audit: `assessment.section_submitted`.
- Delegate flow (2026-10-30): one section per step with a "Submit section" button (or "Submit
  answers" when the stage has one group); a review popup lists the section's answers under its
  title before anything is sent, and a thank-you popup follows (the final one lists every
  section). Missing required answers raise a highlighted banner and highlight the questions.
  Submitted sections are marked and read-only; the whole stage is read-only, section by
  section, once submitted. The builder's section and question forms are popups too
  (`components/console/dialog.tsx`: bottom sheet on phones, centred box on wider screens).
- Admin view of responses (2026-10-30): `GET .../assessments/:stage/responses` lists every
  delegate who started or submitted with sections submitted out of total; `GET
.../responses/:delegateId` returns the full response, section by section (title, submission
  time, each question with its answer as text, correct flag and weight), audited as
  `assessment.response_viewed` without the answers. Shown on the stage page's Submissions tab
  with a "View" popup per delegate. The CSV export prefixes each column with its section title.
  A delegate who submits a knowledge section sees their mark at once as a percentage
  (2026-11-07; narrowed to knowledge sections on 2026-11-08): `response.sectionMarks` on the
  delegate's assessment view, one entry per submitted knowledge section (one point per knowledge
  question, computed by `sectionMarkOf` in `packages/shared`), shown in the submission popup
  and on the section. When the section repeats one of another stage (or is repeated by one), the
  popup shows the delegate's marks on both side by side with the change in points, instead of
  this mark alone (2026-11-20; `pairedMarks` in `packages/shared`, from the delegate's own
  assessment list). A rating-scale section is averaged in the reports and never marked for the
  delegate. Since 2026-11-10 a knowledge answer's feedback says only right or wrong (the
  correct answer never reaches the delegate, so the question can be asked again later), and a
  knowledge section asks its questions in a random order fixed per delegate (`stableShuffle`
  seeded by delegate and section), so the order never changes between visits. Since 2026-12-01 a
  knowledge answer is saved with the rest, may change until its section is submitted, and is never
  called right or wrong to the delegate, in place of the immediate result and lock described above.
- Session feedback (task of 2026-10-31; backlog E8): a questionnaire per session, reached by the
  session's link or QR code, answered after the session by delegates recorded as attending it
  (session attendance, E6), one response per delegate, recorded once (2026-11-07: no updating;
  the popup confirms the submission and the session is then no longer shown to the delegate,
  whose answers are not served back). Tables:
  `event_session.feedback_code` (the link/QR code, kept across disable/enable),
  `feedback_opened_at` (when the organisers opened the form by pressing Start, which since
  2026-11-07 is the gate: delegates answer from then on) and `feedback_closed_at` (when they
  closed it; migration `20261107105000_session_feedback_open_close` renamed the old deadline
  column, keeping a past deadline as the closing time and clearing a future one). The window
  is `disabled`, `pending` (enabled, link and QR code ready, not started), `open` or `closed`;
  nothing closes on the clock, the five minutes are encouragement only. A closed session is
  gone for the delegate: left out of their list and of the dashboard count, and its link shows
  only that it is closed, without the questions or the answers they gave (the organisers keep
  those);
  `session_feedback_question` (rating Excellent/Good/Fair/Poor or written answer, required
  flag, versioned after answers); `session_feedback_response` (unique per delegate and session,
  revision, first submitted and last updated); `session_feedback_answer`;
  `session_feedback_revision` (earlier answers kept on every update). Migration
  `20261031240000_session_feedback`. Admin routes under `/api/v1/events/:id/feedback`: list;
  `sessions/:sid` PATCH `{ enabled }` (enabling creates the code and, for an event without
  questions, the standard five); `sessions/:sid/open` (opens the form, or reopens a closed one;
  audited `feedback.opened`); `sessions/:sid/close` (409 `feedback_not_open` unless open; audited
  `feedback.closed`); questions POST/PATCH/DELETE and `questions/order`; `sessions/:sid/dashboard`
  (submission count = latest per delegate, rating distribution per question with percentages
  over that question's valid answers, written answers; `?anonymised=true` leaves delegate names
  out, which is how results are shared with a speaker now that the speaker role is gone; viewing
  audited); `sessions/:sid/export.csv` (same figures, same
  `anonymised` switch, audited). Delegate routes: `GET /me/feedback/:code` (the session,
  speaker, questions, own submission without its answers, attendance eligibility),
  `PUT /me/feedback/:code` (create, once; 403 `not_attended`, 409 `feedback_not_open` while
  pending, 409 `feedback_closed`, 409 `already_submitted`, 422 `answers_invalid`; never
  touches attendance), `GET /me/events/:id/feedback` (the delegate's sessions still waiting for
  feedback: open right now and not yet answered; a session not started, closed or answered is
  not listed, and its link shows no questions). Screens:
  the event page's "Session feedback" tab (enable, link and QR code, Start, Close, Reopen, questions, dashboard with the anonymised view, export) and the page `/feedback/:code`
  (sign-in first, then the form; the delegate's event page lists their sessions too).
- End-of-conference evaluation (task of 2026-10-31; backlog E11): a fourth assessment stage,
  `end_of_conference`, between the during-conference stage and the follow-ups (migrations
  `20261031260000_end_of_conference_stage`, which adds the enum value on its own because
  PostgreSQL cannot use a new enum value in the transaction that adds it, and
  `20261031261000_end_of_conference_sections`, which gives every existing event the stage,
  disabled). Built on the stage machinery with three additions that any stage can use:
  (1) a section's **audience** (`assessment_section.audience`: every delegate, in-person only,
  online only) filters what a delegate sees and must answer by the format on their
  registration; (2) **repeated sections** (`POST .../sections/mirror { sourceSectionId }`): the
  section of another stage is copied with its marking and questions, each copy carrying
  `source_question_key`, so the two stages' answers pair per delegate; repeated and built-in
  questions keep their wording, type and options (409 `locked_question`; required, help text
  and section may change); (3) **built-in blocks** (`POST .../sections/builtin { kind }`):
  `expectations` shows the delegate's own pre-event "what you hoped to learn" answer (the
  event's first reference question, set under Transfer plans) and asks how far it was provided
  (Fully / Partly / Not yet sure / Not at all / No longer applicable) plus an explanation; a
  delegate without one is asked to record it now ("Recorded after the conference" help text,
  "Prefer not to answer" allowed) and then whether it was met (Met / Partly met / Not yet met /
  Not met / No longer applicable); each delegate sees only their branch, and a declined
  expectation waives the "met" question; `readiness` asks readiness to apply, the plan status
  (filled in from the Transfer Plan: submitted = Yes, draft with an action = Started, else No;
  the delegate may change it) and the support needed. `GET /me/events/:id/assessments` adds
  `context` (reference answers and plan status) and leaves out hidden sections and branches;
  `PUT` refuses answers to them. Reports: `GET .../assessments/:stage/paired` (per repeated
  section: knowledge = delegates who answered every question at both stages, averages in
  percent, change in percentage points; rating scales = per statement, "Not applicable" and
  unanswered excluded, labelled self-reported; never two different groups) and the stage summary's
  new `distributions` (every single-choice question: count and share per option, "Not
  applicable" included). Screens: the stage page gains a "Paired results" tab and, under
  Questions, "Repeat a section", "Add built-in block", a "Shown to" choice per section and
  locked-wording markers; the Submissions tab lists the distributions. The ITTEC evaluation
  (Appendix A6 wording: experience ratings, in-person and online sections, the repeated
  knowledge and confidence sections, learning gained, unresolved needs, readiness, expectations
  and value) is seeded once as the ITTEC event's own data by `db:seed`.
- Individual Transfer Plans (task of 2026-10-31; backlog E9, E10, E12-8 to 12-12): one
  continuous plan per delegate per event, created on first access, saved as a draft in any
  session of type Transfer Planning, submitted once the **last** planning session in the schedule
  has started (at any time when the event has none), then kept open after the event for changes and
  progress. Which session that is has no setting (task of 2026-11-02): it is the latest
  Transfer Planning session by date and start time, worked out from the schedule. A per-session
  "final" flag used to override it; it was removed because a session later than the closing one
  would be the wrong answer anyway, and because nothing stopped an admin ticking it on two
  sessions, where the earlier one won and submission opened a day early. The schedule marks the
  resolved session "Plans submitted here" so an admin can see it, and `submissionSessionId` in
  `apps/web/src/lib/events.ts` resolves it the same way the API does. Migration
  `20261102100000_drop_transfer_planning_final` drops the column. Tables:
  `transfer_plan` (status draft/submitted, `version` bumped on every save so a save carrying an
  older version is refused with 409 `stale_plan`, `submitted_snapshot` = the plan exactly as
  submitted), `transfer_plan_action` (order, first-priority flag, the 13 per-action fields of
  Appendix A5, latest progress status, and since 2026-11-11 the action's own reminder:
  frequency, start and end dates, time, weekdays, next reminder time),
  `transfer_plan_progress` (every status change with its
  note, evidence, results, challenges and new target date: Appendix B statuses; applied,
  applied consistently, completed, changed and no longer applicable require a note),
  `transfer_plan_reminder_log` (one row per reminder attempt) and `event_reference_question`
  (the pre-conference questions the event shows back beside the plan, as many as the admin
  ticks, in question order; the first is the expectation the end-of-conference evaluation asks
  about; the ITTEC seed picks the two pilot prompts once, an admin can change the list;
  migration `20261031270000_reference_question_list`). `event_session.transfer_planning_final` marks the final session. Migration
  `20261031250000_transfer_plans`. Delegate routes: `GET /me/events/:id/transfer-plan` (the
  plan, the planning sessions, whether submission is open, the reference answers, reminder
  attempts), `PUT` (replace the actions, keep ids, one first priority, each action's reminder
  preference), `POST .../submit` (`{ version }`; open at any time since 2026-11-08; 422
  `plan_empty` without an action, 409 `already_submitted`). Admin routes: `GET
/events/:id/transfer-plans` (every plan
  with actions counted once in their latest status, plus the sessions), `GET
.../transfer-plans/:delegateId` (current plan, the snapshot, references, audit history,
  reminders; viewing audited), `GET/PUT /events/:id/reference-questions`. The worker runs
  `transfer-plan-reminders` every 15 minutes (`apps/api/src/reminders/transfer-plans.ts`):
  every due action of an active event gets its own branded reminder naming the action, its
  first step and target date, with a link to the plan; the next time is moved before sending so
  a restart never sends twice; each attempt is logged on the action. Screens: "Your transfer
  plan" on the delegate's event page (actions with the grouped fields, first priority, "Not yet
  known"/"Not applicable" shortcuts for measure and baseline, a reminder per action, review
  popup before submitting, stale-save warning with reload) and the event page's "Transfer
  plans" tab (counts, sessions, reference
  questions, searchable list with status and action-status filters, CSV export, one plan in full
  with "Current" and "As submitted" views and its history).
- Transfer support (brief 11.7; backlog E13; task of 2026-11-07): table `support_request`
  (migration `20261107194000_support_requests`): event, delegate, source (`follow_up` or
  `delegate`), the follow-up answer it came from (unique per answer), the planned action it
  concerns, the request, the barrier, status `open` or `addressed`, the action taken, who
  addressed it and when. Since 2026-11-09 an item has a `kind`, support or barrier, and a follow-up question carries
  an explicit `support_flag` (none / support requested / barrier; migration
  `20261109002500_support_flags`, which also set the flag on existing follow-up questions from
  the word their area used). Items are raised three ways: a delegate's "Need support to apply
  your plan?" box on the plan page (`POST /me/events/:id/support-requests`, `GET` lists their
  own with status); and, when a follow-up section is submitted, a support request from every
  answered question flagged "support requested" (with the answer to the section's question
  flagged "barrier" beside it) and a barrier item from every answered question flagged "barrier"
  (`apps/api/src/support/requests.ts`). The seeded 30/60/90-day sets carry the flags; the
  30-day set no longer seeds "Have you started the action…", which the status step answers.
  Organisers: `GET /events/:id/support-requests` (both kinds, open/addressed counts per kind,
  barriers as written grouped by wording), `PATCH .../:requestId` `{ status, actionTaken }` on
  either kind (addressing stamps who and when, reopening clears them; audited
  `support_request.updated`), shown on the event settings "Support" tab with filters by kind and
  status. The journey reports `supportRequests.state` as `ok` once the
  delegate has one.
- Transfer Planning visibility (2026-11-08; migration `*_transfer_plan_visibility`): Event →
  Transfer Planning → "Transfer Planning for delegates" sets shown (default), hidden, or hidden
  until a date and time in the event's time zone (`event.transfer_plan_visibility`,
  `transfer_plan_shown_from`; `transferPlanVisible()` in `packages/shared`). Hidden means: no
  "Transfer plans" tab on the delegate's event page (`myEvent.transferPlan.visible`), no plan
  step in "Also waiting for you" (`journey.transferPlanHidden`), the delegate plan routes answer
  409 `transfer_plan_hidden`, the follow-ups show no plan and skip the action-status step, and
  plan reminders pause (their schedule stands and resumes at the next interval once shown).
  Plans and their data are untouched; the organisers' pages are unaffected.
- Hide on close, reopen with the same data (2026-11-08). Daily reflections: "Close" hides the
  reflection from delegates and keeps every question and answer; "Publish again" shows it as it
  was (a deadline already behind us is cleared on the way back; audit
  `reflection.republished`). Session feedback: "Close feedback" hides the session from the
  delegates' list and journey, keeps the answers, link and QR code, and "Reopen feedback" opens
  it again (unchanged). Assessment stages: setting the status back to Open after Closed brings
  the same questions and answers back; a deadline that has already passed is refused with 422
  `deadline_passed`, and the stage card clears it for the admin when they choose Open.
- Progress through the follow-ups and from the plan page (rules of 2026-11-08; migration
  `20261108001700_follow_up_progress`; plan page again since 2026-11-09): each 30, 60, 90-day
  and longer-term follow-up first asks where every action of the Transfer Plan stands,
  with one current status per action (not yet started, started, in progress, applied, applied
  consistently, completed, changed, no longer applicable; definitions and examples in
  `actionProgressDefinitions`). "Changed" and "no longer applicable" need a brief explanation;
  "applied" and "applied consistently" an example and the date an application occurred;
  "completed" what was completed and when. The statuses go to
  `PUT /me/events/:eventId/assessments/follow_up/plan-progress?wave=n` (one record per action
  per wave in `transfer_plan_progress`, replaceable until the wave is submitted, kept as history
  afterwards); a wave's sections cannot be submitted before they are in (422
  `plan_progress_missing`). From 2026-11-09 to 2026-11-11 the delegate could also record a
  status from the plan page ("Update status", `POST .../actions/:actionId/progress`); **decision
  2026-11-11: the plan page records no status**, the route and dialog left, and only the
  follow-ups record where an action stands (entries recorded in between keep reading "Plan
  page"). The plan page and the organisers' plan detail show the whole history under the action
  with where each entry came from; the
  organisers' list and the reports count each action once, in its latest status. Started, in progress and completed are not application. The delegate support
  panel left the plan page the same day: support needs are collected by the follow-up questions
  whose area names support (brief 11.7), and the organisers' Support tab stays.
- Business measures (spec of 2026-11-08; migration `20261107232000_business_measures`): per
  planned action the delegate first answers "Can you identify a business measure for this
  action?" (identified / not yet known / not applicable, `transfer_plan_action.measure_status`;
  "identified" needs at least one measure, and the other two are answers, never missing values).
  Since 2026-11-08 the question is asked on the action card, under the action's other questions,
  and saved with the plan (`PUT .../transfer-plans/:planId`, `actions[].measureStatus`); the
  "Add a measure" button appears only when the answer is yes. A measure (sections A
  and B of the spec) has a name, why it matters, how it is measured, a type (quantitative with a
  unit and a direction of improvement, or qualitative), an explicit baseline state (known / not
  yet known) and target state (set / not yet known / not applicable) with values and dates.
  Actual results (sections C and D) are dated records in `transfer_plan_measure_result` (the
  readings table renamed): value, date, how it was obtained, what it tells, final or not, source
  type (plus a description when "other"), other influencing factors, self-reported or supported.
  Earlier results are kept, each with the measure's name, kind and unit as they were, and the
  measure carries a copy of the latest for lists and reports. Evidence may name the measure it
  supports (`transfer_plan_evidence.measure_id`). Since 2026-11-08 the evidence types are
  exactly the five the brief names (an example of what I did differently, a completed work
  product or process, a manager's or stakeholder's confirmation, a relevant organisational
  measure, a case example; migration `20261108211500_evidence_types_brief` folded the earlier
  "process", "customer feedback" and "other" rows into the nearest of them), and each item says
  whether it is self-reported or supported by another source. Routes: `PUT …/actions/:id/measures` (choice plus definitions); every save is audited.
  **Decision 2026-11-09: no actual results are recorded.** The "Record a result" button, its
  dialog and the results route left; what happened is told by the evidence and the follow-ups.
  The result records and the measure's latest-result columns stay in the schema, empty, until a
  decision to drop them. Admin: Event →
  Transfer Planning → "Business measures" shows overview tiles, a register with one row per
  measure (and one per action without a measure), the detail of a measure with every result in
  date order and its evidence, and filters for no result / result / updated results / supported
  vs self-reported / not yet known / not applicable. File attachments on evidence are not built:
  the platform stores no files (decision of 2026-11-04).
- Planned action form (spec of 2026-11-08): each action has a short **title**
  (`transfer_plan_action.title`, migration `20261107230000_transfer_plan_action_title`) and the
  card is laid out as the spec has it: "Action identification" (title, priority learning, "What
  specifically will you do differently?", and "Is this your first priority action?" as a
  first/other choice that moves the first priority) and "Workplace application" (opportunity,
  first step, start and target dates, stakeholders, support, barriers, expected result), with the
  spec's labels in `planActionFieldLabels`. The target date cannot be earlier than the start
  date (shared refinement, server-validated). Removing an action asks first. Drafts save with
  anything missing; submission waits for every action's title, priority learning and action
  (`actionSubmissionGaps`; 422 `plan_incomplete` with the gaps by action; the form lists them
  under the submit button). The measure, baseline, evidence description and review date columns
  stay in the data but left the card: measures and evidence have their own records.
- Additional waves of an assessment (task of 2026-11-21): on the Assessment configuration tab
  each assessment has "Add another wave" under its last wave (`POST
/events/:id/assessments/:stage/waves`, the next `wave` number, created disabled, as a draft
  and empty; at most `MAX_ASSESSMENT_ROUNDS`, 10; not for the follow-ups, which keep their own
  schedule). A wave is a stage row of its own, so it has its own questions, window, status,
  title, confirmation, submissions and downloads, and every admin call names it with `?wave=`
  (the question builder now always does). Until it is named it is called "Pre-training
  assessment (wave 2)" (`waveLabelOf` in `packages/shared`), on the delegate's tabs and
  dashboard too. "Repeat a section" lists every other wave, this assessment's first wave
  included, so a wave's answers pair with wave 1 in its Paired results. "Remove this wave"
  (`DELETE .../waves/:wave`, after a confirmation) deletes an added wave with its questions
  and sections while nobody has answered it (409 `wave_has_responses`); wave 1 is the
  assessment itself and stays (409 `first_wave`). The event reports read wave 1 of each
  assessment; the other waves report on their own pages. Both actions are audited. Renamed from "rounds" to "waves" on 2026-11-22; the stored rows were already waves, so nothing was converted.
- Submissions as documents (task of 2026-11-21): every assessment (and each follow-up round),
  the session feedback and the Transfer Plans download as a designed PDF or Word document, built
  once as blocks (`apps/api/src/export/submissions.ts`) and laid out by the same PDF and Word
  writers as the reports, which gained a cover, headline figures, a delegate band, section labels
  and question-answer rows. Each document: a cover (what it is, the event, when generated), the
  totals, then one block per delegate in name order (name, job, organisation, department, batch,
  format, submitted at) with every question exactly as asked and the answer beside it. A skipped
  question says "No answer"; one never asked (another format's section, a follow-up question
  whose condition was not met) is left out. Knowledge answers are marked correct or incorrect,
  with the section's mark; ratings carry their scale's end labels. Session feedback goes session
  by session; the Transfer Plans print every plan question of each action, its reminder, measures,
  evidence and each follow-up's record, or for the checklist-and-commitment form the training,
  the ticks, the commitment and the updates in the form's own words. Routes (admins only,
  audited): `GET /events/:id/assessments/:stage/responses.pdf|docx` (`?wave=`), `GET
/events/:id/feedback/submissions.pdf|docx` (`?session=` for one), `GET
/events/:id/transfer-plans/submissions.pdf|docx` (submitted and completed; `?drafts=true` adds
  drafts). Every page says it contains personal data. Buttons: the stage page's Submissions tab,
  each feedback session card and an "All sessions' feedback" line, and the Transfer plans list.
  The other tabs followed the same day (2026-11-21), each with a "PDF / Word" bar at its top
  (`DocumentDownloads`): **Daily reflections** (`GET /events/:id/reflections/submissions.pdf|docx`,
  `?day=` for one day; day by day, every delegate's answers, then who has not submitted),
  **Support** (`GET /events/:id/support-requests/submissions.pdf|docx`; open first, then
  addressed; who asked, what for, the barrier, what was done and by whom), **Attendance**
  (`GET /events/:id/attendance/register.pdf|docx`; a table per date of every delegate expected
  that day, by batch, with status, how and when recorded) and **Delegates** (`GET
/events/:id/delegates/register.pdf|docx`; the list by batch with organisation, role,
  department, format and registration). Admins only, each download audited
  (`reflection.exported`, `support_request.exported`, `attendance.exported`,
  `delegate.list_exported`). Attendance and Delegates also download as Excel and CSV (2026-12-01,
  `register.xlsx|csv`): one row per delegate and day, or per delegate, with email, phone and batch;
  a hybrid event's workbook has its in-person and online summary on a second sheet. The Support tab no longer renders its list twice.
- Every download per batch (2026-11-22): on an event in batches, the event page's Delegates,
  Attendance, Daily reflections, Session feedback, Transfer plans and Support tabs, and each
  assessment's Submissions tab, show "Downloads and lists for: All batches / Batch n"
  (`DownloadBatchPicker`, one choice per page); every PDF, Word, Excel and CSV download there,
  and the Transfer plans list with its Excel export, then covers that batch's delegates only
  (`?batch=<id>`, checked by `batchScopeOf` in `apps/api/src/lib/batch-scope.ts`: a batch of
  another event is 404, never everyone). The reflections, session feedback and attendance
  downloads also keep to the batch's own day. Each document names its batch on the cover, and the
  assessment responses spreadsheet gains a Batch column. The event reports already had their
  own batch filter. No migration. With "All batches" chosen on an event in batches, the
  downloads read batch by batch (2026-11-22): the assessment, Transfer Plan and support documents
  open each batch on a new page with its name and count, delegates without a batch last under
  "Every day (no batch)" (`inBatchOrder`, `batchHeadings`); the reflections, session feedback and
  attendance documents, which go day by day, name each day's batches in its heading; the
  assessment responses spreadsheet and the commitments CSV list rows batch by batch, then by name.
- Checklist and commitment, a second plan mode as a template (task of 2026-11-20, from a line
  managers' training programme brief; migration `20261120183500_commitment_plan_mode`). An
  event chooses on the Transfer plans tab ("What delegates plan with", `transferPlanMode`
  `full` | `commitment` on the event PATCH) between the full Transfer Plan and a form that asks a
  line manager to name a training (required short text), tick the actions they plan to take
  (groups of tick boxes, any group may stay empty) and commit to one of the ticked actions with
  three answers (what, by what date, what will show it), then whether they want a reminder
  (yes with a date, or no). "Save my commitment" saves and submits in one go, with the
  organisers' confirmation; the manager can change it afterwards. Server rules: an event not
  in this mode refuses the route (409 `wrong_plan_mode`), at least one tick, the commitment
  among the ticks, only actions of the event's own checklist (422). It is stored as the
  delegate's one plan (`transfer_plan.training_name`, `transfer_plan.checklist` = the ticked
  keys and the committed one) with one action (title and priority learning = the checklist
  action, action = what, `target_on` = by when, `evidence` = what will show it), so the
  follow-ups, reminders, reports and the organisers' plan pages serve it unchanged. Route `PUT
/me/events/:id/transfer-plans/:planId/commitment` (`commitmentSaveSchema`); the delegate's
  plan view carries `mode` and `template`. **The wording is a template per event**
  (`event.transfer_plan_template`, `checklistTemplateSchema`; null = `DEFAULT_CHECKLIST_TEMPLATE`
  in `packages/shared`, the brief's wording): the form's name, the instruction, the training
  question, the tick-box heading and hint, the groups with their actions (keys name the actions
  in saved checklists and exports, so a renamed action keeps its ticks), the commitment heading,
  hint and three questions, the reminder question and date label, the button, the confirmation,
  and the follow-up's introduction, status question, its three answers and update question. The
  organisers edit all of it on the Transfer plans tab (`TransferPlanModeSetting`), add or
  remove groups and actions, and can reset to the default. **A reminder once** (2026-11-20):
  `reminder_frequency` gains `once`, on the start date at the chosen time, never again; the
  usual reminder email carries the commitment, its target date and the link to update progress,
  and goes only while the action is still open. **The follow-ups** ask the commitment's status
  with three answers in the template's words (recorded as the plan statuses `applied`,
  `started` and `not_started`; "done" is dated the day of the update) and one required update,
  no date; `context.plan.commitment` on the delegate's assessment list carries the wording.
  **Position in the journey** (`transferPlanPosition` `last` | `before_closing`): the plan's tab,
  the dashboard's "What to do next" and the delegate's event view (`transferPlan.mode`,
  `position`, `title`; the journey's `transferPlanMode`, `transferPlanPosition`,
  `transferPlanTitle`) put it last or before the end-of-event evaluation and the follow-ups. The
  organisers' plan list shows the training named and the ticks, and **the export by name**
  (`GET /events/:id/transfer-plans/commitments.csv`, admins only, audited
  `transfer_plan.exported`) gives one row per delegate with batch and department, the training,
  one column per checklist action (Yes when ticked), the commitment, its date, what will show
  it, the reminder day and each follow-up's status and update. The welcome pack and the
  invitation emails are unchanged. Nothing stored for an event in the full mode changes.
- One Transfer Plan per delegate, reminders per action and completion (task of 2026-11-06,
  revised 2026-11-11; backlog E9-2, E10-1 to E10-5, E10-8, E10-9): the plan is created on first
  access and every delegate route takes its id (`/me/events/:id/transfer-plans/:planId...`).
  Between 2026-11-06 and 2026-11-11 a delegate could add further plans
  (`POST /me/events/:id/transfer-plans`); **decision 2026-11-11: one plan per delegate and
  event, no other is created**, the route left, `sequence` stays at 1 and the organisers' list
  shows one row per delegate. (Decision 2026-11-07 (evening) had already taken "Start another
  plan" off the delegate's page: section 9 of the brief, one Individual Transfer Plan, begun on
  Day 1, reopened on Day 2 and submitted when the delegate is ready; "more" means more actions
  in that plan, with one first priority among them. A per-day model built earlier that day was
  taken out the same evening before it reached any database but the test one; its two migrations
  were deleted rather than reversed.) **Reminders belong to each action (decision 2026-11-11)**:
  on every action card the delegate sets frequency none / daily / every other day / twice a week
  (two chosen weekdays) / weekly / every two weeks / monthly, a time of day in the event's
  timezone, a start date and an end date (`transfer_plan_action.reminder_*` and
  `next_reminder_at`; migration `20261111080000_reminders_per_action` moves the plan-level
  preference onto the unfinished actions and drops the plan columns). A reminder only reminds:
  the email names the action, its first step and target date, asks for nothing, carries no form,
  and says the delegate can go to the platform to update where the action stands, its measures
  and evidence whenever they wish. No reminder is sent for an action recorded as completed,
  applied or applied consistently, nor for a completed plan. `nextReminderAfter` in
  `packages/shared` works the next send out from the start date (so a weekly reminder keeps its
  weekday), never after the end date; the worker job sends what is due every 15 minutes and logs
  each attempt against the action (`transfer_plan_reminder_log.action_id`); the "last days"
  variant and the skipped occurrences of 2026-11-09 are gone. A submitted plan is **completed**
  (`POST .../complete`) only when
  every written action has a result (a measure with an actual value, or results on a progress
  record) and at least one evidence record; `planCompletionGaps` lists what is missing and the
  delegate page shows it. Completion freezes the plan (saves, progress, measures and evidence are
  refused with 409 `plan_completed`), stops its reminders, is audited as `transfer_plan.completed`
  and emails every active admin (`renderTransferPlanCompleted`: delegate, plan name, action
  count, link; never the plan's text). Reports count delegates, not plans. The organisers' list
  shows one row per delegate with the plan's name and how many actions carry a reminder; the
  detail takes `?plan=<id>` and otherwise shows the delegate's plan.
  Migration `20261106200223_transfer_plans_many_and_reminder_window` adds `sequence`, `title`,
  `completed_at`, `reminder_end_on`, `reminder_time`, `reminder_days` and the status
  `completed`, and replaces the one-plan-per-delegate key with (event, delegate, sequence).
- Impact assessment and sustainability after completion (task of 2026-11-06, second part;
  replaces the first cut's "result required to complete"): completing a plan proves application,
  not impact. `POST .../complete` now needs every written action recorded as applied, applied
  consistently or completed, with evidence (`planCompletionGaps`); an action marked no longer
  applicable is left out. The delegate says at the same time whether a measurable improvement has
  been seen (`improvement: seen | not_yet`, plus a note); since 2026-11-09 "seen" stands on the
  evidence recorded on the actions and is labelled self-reported (no result is recorded). The plan's
  `outcome` becomes `applied` (no measurable improvement yet) or `impact_demonstrated`; the
  platform never promotes a plan on its own. An impact check (`transfer_plan_impact_check`) falls
  due `IMPACT_CHECK_DAYS` (90) later: the worker emails the delegate once
  (`renderImpactCheck`, logged with kind `impact_check`), and the delegate answers on the plan
  page (`POST .../impact-checks/:checkId`): from `applied`, "not yet" or "improved" (evidence
  required, outcome to `impact_demonstrated`); from `impact_demonstrated`, "sustained" (evidence
  required, outcome to `sustained_impact`) or "faded". A further check is scheduled while the
  question is open, up to `IMPACT_CHECK_ROUNDS` (3). The completion email to admins carries the
  reported outcome; the organisers' list and detail show it; the event report's transfer section
  aggregates per delegate at the furthest point any of their plans reached (completed, applied
  with no improvement yet, impact demonstrated, sustained impact) with checks waiting and
  answered. Migration `20261106210930_transfer_plan_outcome_and_impact_checks`.
- Batches (decision 2026-11-19): one event, several days, each batch of delegates on one day.
  `event_batch` (name, `event_date_id`, order; unique name per event) and
  `delegate.batch_id` (nullable, set null when the batch goes; migration
  `20261119211500_event_batches`). A delegate in a batch has that day alone: the attendance
  tab's per-date lists, counts and closure (`onDate` in `routes/attendance.ts`), their own
  check-in codes (`GET /me/events/:id/attendance`), their overall attendance and journey, the
  welcome pack (one code) and their reflections; a delegate in no batch keeps every day.
  Assessments, questions, emails and the follow-up timing stay the event's (the invitation goes
  to every batch at once, at or after each batch's own due day). Routes (admin):
  `GET/POST /events/:id/batches`, `PATCH/DELETE /events/:id/batches/:batchId` (audited
  `event.batch_*`; each answers with the event detail, which now carries `batches`);
  `PUT /events/:id/dates` refuses to remove a day with batches (`dates_have_batches`).
  Delegates join a batch by hand (`batchId` on the add form and the record's `PATCH`,
  `batch_not_in_event` for another event's batch), or a whole import file at once
  (`batchId` on the preview request, stored on `import_run`, applied on commit to every
  delegate the file touched, part of the fingerprint). The delegates list filters by
  `?batch=` and shows the batch; reports take `?batch=` and say "in batch X" in the
  population line. Screens: "Batches" under the Event dates tab, the Batch column and filter on
  Delegates, the Batch field on the add and edit forms, the batch choice on the import mapping
  step, the Batch filter on Reports, and "Your day" on the delegate's event overview.
- Wording follows the kind of event (decision 2026-11-19): `event_type` gains `webinar`
  (migration `20261119151500_event_type_webinar`), and every screen and email that said
  "conference" now says the event's own word (`eventTypeNouns` / `eventNounOf` in
  `@mbc/shared`; "event" for the unnamed kind). Stage titles come from
  `stageLabelsFor(eventType)` ("Pre-training assessment", "End-of-webinar evaluation",
  "Post-training follow-up") and the lower-case names from `stageNamesFor`; the web's old
  `stageLabels` is the conference default for screens outside an event. The delegate event
  page wraps its panels in `EventWordingProvider` (`apps/web/src/lib/event-wording.tsx`,
  hooks `useEventNoun` / `useStageLabels`), `MyEvent`, the journey and the report event
  carry `eventType`, and email branding carries `eventNoun`. ITTEC's own question wording is
  content, not code, and is untouched.
- Every email the platform sends for an event is the organisers' to word (decision 2026-11-19):
  the Welcome pack, the account invitation, the follow-up invitation and reminder, the transfer
  plan reminder, the session feedback request and the two impact checks (`emailKinds` in
  `@mbc/shared`). Each keeps its structure, its facts and its button; the organisers set the
  subject, the title, the introduction (paragraphs), the closing notes (one per line) and the
  button label, with per-recipient placeholders such as `{{firstName}}` and kind-specific ones
  (`emailKindInfo`); a placeholder the kind does not know is refused (`unknown_placeholder`).
  Since later the same day the organisers may also write the **whole content** (`body`: the
  admin-message markdown subset with the kind's placeholders and `{{link}}` for the button's
  address) and set the **look** inside the frame (`style`: accent, text and heading colours,
  alignment, text size; `emailStyleSchema`); the frame (header, logo, footer), the title, the
  button and the welcome pack's check-in codes stay. The editor offers "Edit the parts" or "Write
  the whole email" per kind, plus the styling controls. Migration
  `20261119174700_email_body_and_style`. The editor's fields start from the real wording (the organisers' where set, else the
  platform's), and a field left reading as the platform's is stored as null, so the platform's
  words stay in force. Stored in `event_email_template` (migration `20261119151600_email_wording_and_dashboard_note`),
  one row per event and kind, null fields meaning the platform's wording. Routes (admin):
  `GET /events/:id/emails` (every kind with its defaults, the stored wording and a preview from
  sample values), `PUT /events/:id/emails/:kind` (audited as `event.email_wording_changed`;
  all blank deletes the row), `POST .../:kind/preview` (unsaved wording). Senders load the
  wording with `emailCustomisationFor` (`apps/api/src/mail/customisation.ts`) and the
  templates apply it through `wordingOf` (`templates/layout.ts`), returning `parts` with the
  defaults. Screen: the event page's "Emails" tab. The magic link, the delivery test and the
  staff notice on a completed plan are not per event and stay fixed.
- The welcome pack tells a returning delegate about their account (2026-11-19): when the same
  identity is registered for an earlier, non-draft event, the pack adds that they already have an
  account from that event, sign in with the same address, their earlier events stay on the
  dashboard and this one starts fresh. The line is the platform's, not editable, because it
  states a fact about the account; `returningFromFor` in `routes/onboarding.ts` finds it in
  one query per batch.
- The dashboard's "How this works" note was built and then withdrawn the same day (decision
  2026-11-19, "remove for now"): the screen shows no note. The account flag and route that
  recorded its closing (`user_account.dashboard_note_dismissed_at`, `POST
/me/dashboard-note/dismiss`, `dashboardNoteDismissedAt` on the session user) stay in place
  for when it returns; the component lives in git history
  (`apps/web/src/components/account/how-it-works-note.tsx`, commit 6d2415c).
- Each assessment's own title and description (2026-11-20): `assessment_stage_config.title`
  and `description` (migration `20261120125600_assessment_stage_title`), set from the pencil
  on the stage card of the Assessment configuration tab, in a popup that saves them with the
  stage's current window and status (blank keeps the platform's wording for the event's kind) and carried by the stage view, the delegate's view and the journey. `stageTitleOf` in
  `@mbc/shared` resolves the name everywhere: the organisers' title, else the wave's name,
  else "Pre-training assessment" and the like; the description replaces the platform's purpose
  line on the delegate's card and the stage page. The delegate's event page no longer repeats an
  assessment's heading above its card.
- The platform's own emails carry its name (decision 2026-11-23): the sign-in email ("Sign in
  to MBC Impact Intelligence Platform (IIP)") and the account invitation ("Your MBC Impact
  Intelligence Platform (IIP) invitation", whose body still says which event the delegate is
  registered for, from that event) use `genericBranding` and `PLATFORM_NAME` in
  `apps/api/src/mail/branding.ts`. They used to take the name of the latest active event on the
  platform, so a delegate of one event could be told they were signing in to, or registered for,
  another. `loadEventBranding` and the `MAIL_EVENT_NAME` setting are gone. Emails about one event
  (welcome pack, reminders, follow-ups, feedback) keep that event's name.
- Start dates that pass (2026-12-02): an action still "Not yet started" after its planned start
  date (`startDatePassed` in packages/shared) is flagged on the delegate's plan with "Choose a new
  date", and appears as a next step on their dashboard. The status itself is still recorded only in
  the follow-ups (decision 2026-11-11). On the start day, from 09:00 in the event's timezone, the
  reminder job sends one email (kind `action_start`, editable on the Emails tab) that asks for
  nothing; `transfer_plan_action.start_notice_for` holds the date it was sent for, so a new date
  gets its own email and a date already past when it was saved gets none. The organisers' Transfer
  plans tab counts and filters these actions, and the Excel export has a "Start dates passed"
  column. The tab itself is split into Plans, Measures and results, Follow-ups and Settings; a
  plan's actions open one at a time.
- Branding and contact per event (2026-12-01): the event's "Branding and contact" tab sets its
  contact and reply addresses, sender name and address, logo (a link to an https PNG or JPG; the
  platform stores no files), email header and button colours, social pages and resource links.
  They are one JSON column, `event.branding` (`eventBrandingSchema` in packages/shared), served and
  saved by `GET`/`PUT /events/:eventId/branding` (admins; every save is audited). A blank field
  keeps the platform's setting. A sender address must be `MAIL_FROM`'s or one listed in
  `MAIL_ALLOWED_SENDERS`; one later taken off that list is not used. Delegates see the contact,
  logo and links on the event page (`MyEvent.branding`), never the sender settings. The sign-in
  email stays the platform's entirely; the account invitation keeps the platform's name and look
  but answers to the event's contact. The organiser named in emails, attendance cards and downloads
  is the event's own (`organiserOf`); `MAIL_ORGANISER_NAME` stands in where it has none.
- The commitment's own reminder (2026-11-22): on an event with the checklist and commitment
  form, the reminder a delegate asked for is a "Commitment reminder" (email kind
  `commitment_reminder`, `renderCommitmentReminder`), not the Transfer Plan reminder: it names
  the training, the commitment, what they will do, the due date and what will show it is done,
  says it is the only reminder and asks for nothing (progress is asked in the follow-ups only), and
  its button reads "View my commitment". Its words are edited on
  the Emails tab like the others (placeholders `trainingName`, `commitment`, `dueDate`). Events
  with the full Transfer Plan keep the "Transfer plan reminder". No migration.
- The submit button's words per assessment (2026-11-22): "Submit button text" on the same
  Confirmation editor (`confirmation.submitLabel`, up to 40 characters, stored with the
  confirmation settings, no migration) replaces "Submit answers" / "Submit section" on the
  delegate's form; blank keeps the platform's words.
- Submission confirmation per assessment (decision 2026-11-19): the popup a delegate sees once
  every section of an assessment is submitted carries the organisers' own title, message and
  closing line, and a look (colour family green/accent/ink, centred or left, check icon on or
  off, tinted panel), stored as JSON in `assessment_stage_config.confirmation` (migration
  `20261119144500_assessment_confirmation`; `assessmentConfirmationSchema` in `@mbc/shared`,
  blanks mean the platform's wording). `PUT /events/:id/assessments/:stage/confirmation?wave=`
  sets it (admin, audited as `event.assessment_confirmation_configured`); the stage page has a
  "Confirmation" tab with the fields and a live preview, and the delegate's view of the stage
  carries `confirmation`. The section-by-section popup keeps its wording and takes the styling.
  `apps/web/src/components/account/submission-confirmation.tsx` renders both the real popup and
  the preview.
- Word limit on text questions (decision 2026-11-19): a short- or long-answer question may carry
  `assessment_question.max_words` (`maxWords`, 1 to 5,000; set in the builder as "Maximum words",
  blank for none; refused on other types). The delegate's long-answer field shows a live
  "12 of 150 words" count, and the form and `PUT` both refuse an answer over the limit
  ("Keep your answer to 150 words"); the 500 and 5,000 character limits still apply. Words are
  runs of non-space characters (`countWords` in `@mbc/shared`). Migration
  `20261119142000_long_text_max_words`.
- Conditional questions within one assessment (decision 2026-11-19, backlog E4-5): a question
  can be asked only when an earlier question of the same assessment is answered in a chosen way.
  `assessment_question.conditional_question_key` names the controlling question (an earlier
  yes/no, single-choice or multiple-choice question of the same stage; `condition_not_earlier`,
  `condition_not_choice`) and `conditional_values` the answers that reveal it
  (`condition_value_invalid` for a value the controlling question cannot take); a multiple-choice
  control reveals it when any selected value is among them. Migration
  `20261119120000_conditional_assessment_questions`. One rule decides what was asked
  (`askedQuestionIds` in `@mbc/shared`): the delegate form shows a conditional question only
  while the controlling answer matches, and hidden questions are neither required nor sent, so an
  answer typed before the controlling answer changed stays out of the submission; `PUT` applies
  the same rule, so a hidden branch's stale answers are dropped on save and never required. The
  builder's "Display this question based on an answer" controls set it, and the question list says
  "Asked only when “…” is answered Yes". Reports keep the figure's denominator as those who
  answered, and add `askedWhen` (the condition in words) and `asked` (how many delegates
  reached it) to the text, choice and statement figures, so a small count reads as a small branch;
  the organisers' view of one delegate's response leaves out the questions that delegate was
  never asked.
- QR codes for every delegate action (task of 2026-11-06): the admin event page has a "QR codes"
  tab (`ActionQrCodes`) with one code per action: each day's reflection (its own tab and code per
  day since 2026-11-07, target `reflection-<activity id>`), each session's feedback
  (its existing `/feedback/:code` link), the transfer plan, and every enabled assessment with
  questions (the end-of-conference evaluation among them). Codes are shown on screen with their
  name under each, printed ("Print all") or downloaded as PNG; the downloaded file has the name
  drawn under the code (`apps/web/src/lib/qr-image.ts`, also used by the session feedback link
  dialog), so a saved or cut-out square still says what it is for. They carry `/go/:eventId/:target` on the web origin
  (`apps/web/src/lib/deep-links.ts` names the targets); that page signs the delegate in if need
  be, applies the consent gate, and redirects to `/account/events/:eventId#<tab>`, so a scan
  lands on the one section with nothing to navigate. The event page still decides what the
  delegate may see: a code for a closed assessment lands on it in its read-only state.
- One tab per conference day's reflection (task of 2026-11-07): the delegate event page shows
  "Day 1 reflection", "Day 2 reflection" and so on as separate tabs in journey order, each the
  landing place of that day's QR code; `#reflections` remains an alias that lands on the open
  day. The reflections list is loaded once by the page (`useMyReflections`) and each tab shows
  one activity (`ReflectionsPanel` with `activityId`).
- One Transfer plans tab, the plans as tabs inside it (task of 2026-11-07): the delegate event
  page keeps a single "Transfer plans" tab, last of all since 2026-11-20 (after every assessment
  and follow-up, as on the dashboard's "What to do next" list); within it a second strip
  names each plan as the delegate named it ("Plan 1", "Coaching rollout") with its status or a
  waiting impact check, and the chosen plan's page sits beneath (`TransferPlansTabs`). Since
  2026-11-11 there is one plan, so the strip has one entry. The address names the chosen plan
  (`#transfer-plan-<id>`) so a reload keeps it; plain `#transfer-plan` (reminder emails, the
  dashboard, the QR code) lands on the plan to act on: the first not completed, else the latest.
  The plan list is loaded once by the page (`useMyTransferPlans`) and each plan page shows one
  plan (`TransferPlanPanel` with `planId`).
- Transfer plan page, usability pass (task of 2026-11-07, after a review of whether a delegate
  could use it unaided): an action card opens with a one-line steer and only the action and its
  first step; the why, when and who, and the expected change, sit in two folded groups. The
  three later-stage questions, "Did it happen?" (progress), "What changed?" (measures) and
  "What shows it?" (evidence), sit in one "Record what happened" checklist on every saved action
  (evening of 2026-11-07): numbered in order, each with where it stands ("Now: Started", "2
  measures, 1 with a result", "No evidence yet"), a tick once answered well enough to count,
  and the one button that answers it; the progress history, measures and evidence are listed
  beneath. The
  completion gap list carries a button per gap that opens the right dialog on that action, and
  each action's reminder block says it only reminds and sends nothing until the start date.
  Since 2026-11-11 "Add a measure" and "Add evidence" are offered on an action before the plan
  is saved: the plan is saved first, then the dialog opens on the stored action.
- Session feedback follows the day's attendance (task of 2026-11-07): a delegate may answer a
  session's feedback when their attendance record for that session's date is attended or
  partial. A per-session check-in is no longer required; session attendance stays a separate
  record for the programme. The admin counts ("checked in that day"), the invitation chasers and
  the export label follow the same rule.
- Session feedback questions belong to the event (task of 2026-11-07): one set, recorded once
  under "Feedback questions" on the admin Session feedback tab, that every session's feedback
  form follows. Enabling feedback on a session no longer copies the questions onto it; the
  standard five are created for the event when its first session is enabled, and editing,
  reordering, versioning and retiring happen once (`/events/:eventId/feedback/questions...`).
  The list (`GET /events/:eventId/feedback`) returns `{ questions, sessions }`, each session's
  view still carrying the shared set so delegate forms and dashboards read as before. Migration
  `20261106220208_event_level_feedback_questions` makes `session_id` nullable, builds the
  event's set from the earliest per-session copy of each question, re-points existing answers
  to it by order, deletes the per-session copies and retires any that still hold answers.
- Business measures and evidence on Transfer Plans (task of 2026-10-31; backlog E14-1 to E14-5,
  E16-6): each planned action of the delegate's existing plan can carry any number of measures
  and any number of evidence records; saving either bumps the plan's `version` like every other
  change (409 `stale_plan` on an old version) and never creates a second plan, and the snapshot
  taken at submission is untouched. Tables, both cascading from `transfer_plan_action`:
  `transfer_plan_measure` (order; `status` identified / not_yet_known / not_applicable, the
  last two needing no value; `kind` quantitative / qualitative; the measure's name, why it
  matters, `unit`, `direction` of improvement higher / lower / target / unspecified; baseline,
  target and actual values as text with their own dates; information source; other influencing
  factors; `support` self_reported / supported for the actual result) with
  `transfer_plan_measure_reading` (append-only: every earlier actual result with its date, source
  and support, written when a result is replaced, so history survives updates), and
  `transfer_plan_evidence` (order; `type` example / work_product / confirmation /
  organisational_measure / case_example / other; description, the only required field; date;
  `support` self_reported / supported; who or what supports it; `reference`, a link or document
  name the delegate chooses to give). Migration `20261031280000_transfer_plan_measures`.
  Interpretation (`compareMeasure` and `summariseMeasures` in `packages/shared`): a
  quantitative measure's values must be plain numbers, validated on the server, and are read
  with the unit and the delegate's direction of improvement, so a lower error rate or a shorter
  turnaround time counts as "improved" and an increase is never assumed to be positive; "closer
  to the target" compares distances; a qualitative measure, a missing number, an unstated
  direction or a result dated before its baseline is "not comparable". An action's measures
  summarise to one of: no measure recorded, not yet known, not applicable, identified with no
  values, baseline but no result, actual result recorded. Classification: a result and an
  evidence record are each "self-reported" or "supported by another source"; the platform never
  calls either independently verified, and no attachment is taken (see below), so nothing can be
  mistaken for verification. Delegate routes: `PUT
/me/events/:id/transfer-plan/actions/:actionId/measures` and `.../evidence` (`{ version,
measures | evidence }`, the list replaced with ids kept; own actions only, 404 otherwise;
  audited as counts). Admin routes: `GET /events/:id/transfer-plans` now counts each plan's
  actions by measure summary and its evidence by support; `GET
/events/:id/transfer-plans/measures` returns one row per planned action with its measures and
  evidence counts, and evidence text only with `?evidence=true`, which is audited
  (`transfer_plan.evidence_exported`); the per-delegate detail carries both lists. Screens:
  "Measures and evidence" under each saved action on the delegate's plan (two popups, both
  with the confidentiality notice; a measure can be "not yet known" or "not applicable", values
  can be numbers with a unit or words; the buttons wait for unsaved plan edits to be saved) and,
  on the event page's "Transfer plans" tab, an "Actions with a result" tile, a measures column,
  the counts in the plans CSV, measures and evidence in the plan popup, and a "Measures and
  evidence" panel (one row per action, filter by summary, CSV export; evidence text appears in
  the table and the export only after "Load evidence text"). Not built: file attachments.
  Backlog E14-3 makes upload conditional on type and size limits and virus scanning, and the
  retention policy for uploaded files (OQ-22) is still unapproved, so evidence is described in
  words with an optional text reference; the cut list in the backlog names this upload as the
  first thing to drop.
- Event dashboards and reports (task of 2026-11-01; backlog E15, E16): one builder
  (`apps/api/src/reports/build.ts`) reads the existing records and produces one report document;
  the dashboard page and every report render that same document, so a figure can never differ
  between them. Nothing is stored and no data-entry workflow was added: the sources are the
  registrations, the platform accounts and first sign-ins, the attendance records, the assessment
  configurations and responses (every stage the event configured), the Daily Learning Reflections,
  the session feedback, the Individual Transfer Plans with their actions, progress, measures and
  evidence, and the reminder logs. Six sections, each optional per report (backlog E16-8):
  **delegate participation** (registered, platform accounts, signed in, attended, assessed — four
  different figures, each with its own denominator; by attendance format; by event date; every
  stage's completion and response rate; session-feedback response rates against the delegates
  recorded as attending; and the definitions in words), **expectations and baseline** (the event's
  reference questions first, then its other questions, the baseline knowledge average over
  delegates who answered every knowledge question, and the self-reported confidence and practice
  statements), **conference experience and learning** (experience ratings split by the audience
  each section addresses — all, in-person, online — written feedback, the reflections by the
  event's own configured dates and titles, session feedback per session, knowledge before and
  after, and the paired comparisons of every mirrored section), **expectations assessed at the
  end** (how far pre-event expectations were met, kept apart from expectations first recorded
  after the event, with "prefer not to answer" counted separately), **Transfer Planning and
  application** (plans started, submitted, incomplete and empty as four different states, the
  completion rate against delegates recorded as attending, actions by status, support needs,
  barriers, overdue targets and reviews, reminder preferences and delivery, applied actions and
  applied delegates, the follow-up stage with delegates who have not answered counted apart from
  those who answered and report no progress, and the measure and evidence counts), and
  **expectations and results** (progress against delegate expectations at follow-up, each measure
  read in its own unit and stated direction of improvement, how each result is supported, the
  evidence records and the other factors delegates named). Every figure carries its count, its
  denominator and its definition; a figure nobody could answer yet is a **state**, never a zero
  (`not_configured`, `not_yet_available`, `no_response`, `not_applicable`, `not_yet_known`,
  `incomplete`, `no_progress`, `no_evidence`, `not_collected`, `withheld`). Self-reported
  information is labelled as such, nothing is called independently verified, and no business
  result is attributed to the event. Nothing is ITTEC-specific: dates, sessions, stages and
  questions are whatever the event configured, and an event with one date or none works the same.
  **Five report kinds.** `dashboard`, `conference` (immediate conference report) and
  `follow_up` are internal. `organisation` (one nominating organisation, scoped to its nominees)
  and `sponsor` are external: `apps/api/src/reports/audience.ts` reduces them to aggregates,
  withholding every delegate reference, written answer, individual plan action, measure row and
  evidence example while keeping its count, and both need an approval before they can be
  downloaded. **Approval (backlog E16-4, E16-5):** `event_report_approval` records which kind,
  which scope and which sections M.Bryan approved, by whom and when; a later approval supersedes
  the earlier one and either can be withdrawn. An export of an external report whose approved
  sections do not cover the sections shown is refused with 409 `approval_required`. The platform
  never publishes, emails or sends a report anywhere: an approved report is a file the organisers
  share themselves. Migration `20261031290000_report_approvals`. Routes (admin only):
  `GET /events/:id/reports/:kind` with `?sections=`, `?format=`, `?organisation=`, `?from=`,
  `?to=` (the period applies to progress records, measure results, evidence and follow-up
  responses; participation and event-time results cover the whole event),
  `GET /events/:id/reports/organisations`, `POST .../approve`, `POST .../revoke`, and
  `GET .../export.md` or `.csv` (Markdown document or one row per figure with its denominator
  and definition). Viewing an external report, approving, withdrawing and every export are
  audited with counts only. Delegate route: `GET /me/events/:id/journey`, resolved from the
  signed-in session and taking no delegate id, so nobody can read another delegate's journey.
  Screens: the event dashboard at `/admin/events/:id/dashboard` (the whole document with the
  filters, then the event's own panels: registrations by status, messages, and a way into each
  assessment stage), a "Reports" tab on the event page for the other four kinds with the approval
  controls and the downloads, and the journey strip on the delegate's event overview (where they stand
  in the journey, with a link to each open step; the "My journey" tab was removed 2026-11-06). Not
  built: support requests (backlog E13) and nominating organisation expectations are not collected
  by the platform, so both report as `not_collected` rather than as zero; PDF and DOCX rendering
  (E16-7) and the full data export (E16-9) are untouched. **Every report is also reachable in
  one place** at `/admin/reports` (task of 2026-11-02): choose any event, then any of the five
  reports for it, with the same workspace, approval controls and downloads as the event's own
  Reports tab. The page opens on the event that is running, and says so when no event exists yet.
- Signing in is the front door (task of 2026-11-02). `/` renders the sign-in page itself: the
  marketing landing page was removed, and so were the bar above it and the footer below it, so
  the page carries its own contact and copyright line. `/signin` serves the same panel rather
  than redirecting, because invitation emails carry `/signin?invite=` and every protected page
  redirects with `?next=` (since 2026-11-10 the exact address asked for, path and query:
  `apps/web/src/proxy.ts` sends a visitor without a session cookie to sign-in by a real HTTP
  redirect, which the browser follows with the `#tab` part kept, and the sign-in form adds that
  part to `next`, so a code or emailed link brings the visitor back to that tab; a layout that
  still finds no valid session redirects with the address from the `x-mbc-path` header the
  proxy sets); both routes share
  `resolveSignIn` (session check, invitation lookup)
  and `SignInPanel`. The root layout renders the header and footer only for a signed-in session,
  so the console and delegate areas are unchanged and a visitor sees the sign-in page alone.
- Staff accounts at `/admin/staff` (backlog E3-9, screen built 2026-11-02 on the existing API):
  an admin adds another admin **by email address alone** — there is no password to set, and the
  new admin signs in with the same one-time link everyone else uses. The platform emails nothing
  automatically, which the screen says, so whoever adds the account tells the person. **Admin is
  the only staff role** (the speaker role was removed on 2026-11-02, see below), so the screen
  offers no role to choose or change; accounts are deactivated and reactivated, and the API ends
  that person's sessions on the change, so it takes effect at once. An admin can never deactivate
  their own account (refused by the API, and the screen never offers it), accounts are never
  deleted so the audit trail holds, and `staff.created` and `staff.updated` record every change.
  Delegate accounts are not shown: they come from the event's registrations.
- Delegate onboarding (task of 2026-11-03): the pack an admin sends, and the card a delegate
  shares.
  - **The pack** is one email per delegate: what the platform is for, what happens before, during
    and after, their check-in codes for each event day as inline images, and a pointer to their
    card. `POST /events/:id/onboarding/send` with `scope` `not_yet_sent` (the default), `all` or
    `selected`; `GET /events/:id/onboarding` reports eligible, sent, waiting and failed. An admin
    presses the button on the event's **Delegates** tab — **nothing sends on an import**, because a
    wrong file would otherwise reach real inboxes. Each attempt is a row in `onboarding_send`
    (migration `20261103300000_onboarding_send`), so a resend is history rather than an overwrite
    and "who is waiting" is a delegate with no sent row. 250 a pass; the audit entry carries the
    scope and counts, never an address.
  - **The check-in codes in the email are the same ones the platform shows on screen.** The
    attendance token is a keyed hash of the delegate and the date (`attendanceToken`), so it is
    derived rather than stored: sending the pack mints nothing, invalidates nothing, and a resend
    carries identical codes. They travel as inline PNGs (new `attachments` on `MailMessage`, with
    a `cid`), so a delegate can show one at the door with no signal and no sign-in. The pack says
    plainly that an organiser checks them in and that holding a code is not attendance.
  - **The card** ("I WILL BE ATTENDING") is drawn as SVG at `GET /me/events/:id/badge.svg`, from
    the delegate's own registration: the event logo, the dates and venue, their name, and
    `nominatingOrganisation` as the sponsor line — omitted when there is none. A delegate can only
    fetch their own, for an event they are registered for. The delegate's event page showed it with
    a download button until 2026-11-07, when the card and its download were removed from the page
    by decision; the route stays for the welcome pack.
  - **The event logo is fetched and inlined as a data URI**, not linked: a linked image taints the
    canvas (so the PNG export fails), does not render in mail, and tells the logo's host whenever
    anyone opens the card. That URL is admin-supplied, so the fetch is treated as hostile input —
    https only, public addresses only (private, loopback, link-local, CGNAT and IPv4-mapped IPv6
    ranges all refused), image content types only, 2 MB cap, 4 s timeout, and every redirect hop
    re-checked. A logo that fails any of it is simply left out and the card falls back to type.
- The Transfer Plan post-conference follow-ups (backlog E12; built 2026-11-03, reshaped
  2026-11-09). They are not a further assessment: each follow-up asks the delegate where every
  action of their Transfer Plan stands and what they have applied. They run in **waves**, each a
  row of the `follow_up` stage (`assessment_stage_config.wave`, key (event, stage, wave),
  migration `20261103200000_followup_waves`), so the question engine, versioning, drafts,
  section-by-section submission, reports and the delegate journey all serve a wave with no second
  form engine. Every URL that addressed a stage still works: the wave is an optional `?wave=` and
  defaults to 1.
  - **Windows** (E12-1; decision 2026-11-09): `POST /events/:id/assessments/follow-ups` creates
    the waves asked for, each with a default window in the event's zone: the 30-day follow-up
    covers days 1 to 30 after the last day, the 60-day one days 31 to 60, the 90-day one days 61
    to 90, and the longer-term one day 91 onwards with no end (`defaultWaveWindow`). The windows
    are a default: the organisers set when each follow-up starts and ends on its card (the
    stage's own PUT with `?wave=`). Waves are created **drafts and empty**: creating a schedule
    emails nobody, and an enabled wave with no questions cannot be opened. Repeating the request
    adds nothing and changes nothing. `GET` returns each wave with its questions, invitations
    sent and submissions (E12-13).
  - **Sent by the organisers, by hand or at a time they set** (decision 2026-11-09, later the
    same day): nothing about a follow-up is sent until the organisers decide. On the Transfer
    plans tab each wave has "Schedule the sending" (`PUT
/events/:id/assessments/follow-ups/:wave/schedule` `{ inviteAt }`, migration
    `20261109075500_follow_up_invite_at`; the worker job `follow-up-invitations`, every five
    minutes, sends the invitation once the time has passed and the wave is enabled, scheduled or
    open with questions, stamping `invites_sent_at` first so it never sends twice; **in an event
    with batches** (2026-11-20) each batch's delegates are invited as many days before the
    scheduled time as their batch day comes before the event's last day (`batchInviteAt`), so
    every batch hears 30 days after its own day, the wave opens with the first batch and is
    stamped sent with the last; "Send the invitation" by hand still reaches everyone), "Send the
    invitation" (`POST
/events/:id/assessments/follow-ups/:wave/invitations`: every eligible delegate not yet
    invited, once, idempotent through `assessment_invitation`) and "Remind those who have not
    answered" (`.../reminders`: every invited delegate without a submission, one more reminder
    each click). A draft, disabled, closed or question-less wave cannot be sent (409
    `follow_up_not_ready`). **A delegate sees a follow-up only once sent it:** `GET
/me/events/:id/assessments` and the journey list it only with a sent invitation, and the
    answer and status routes refuse otherwise (409 `not_invited`).
  - **Reminders** (decision 2026-11-09, revised 2026-11-11): the delegate's Transfer Plan
    reminders carry no follow-up and ask for nothing. Since 2026-11-11 each action has its own
    reminder, which names the action and says the delegate can go to the platform to update it;
    it is never sent for an action recorded as completed, applied or applied consistently, and
    stops at the action's end date. (Between 2026-11-09 and 2026-11-11 one reminder per plan
    listed every action with its status and age and skipped an occurrence when every status was
    fresh.)
  - **Questions** (E12-4 to E12-6): ITTEC's approved Appendix A7 wording is seeded by `db:seed`
    as that event's own editable data, 7 questions per wave. Another event enters its own.
    **Not seeded:** the proposed application-rate question (Appendix A7 marks it _confirm with
    M.Bryan_) and the longer-term wave's questions, which M.Bryan has still to supply (E12-7).
  - **The plans, shown not asked** (E12-2, E12-3): a wave shows every open plan of the delegate
    (not completed ones; 2026-11-09, before that only the latest plan) and their pre-conference
    "do differently" answer above its questions, then asks one status per written action across
    those plans (see "Progress through the follow-ups"), then its questions. Empty action cards
    are left out. `context.plan` carries `plans` and each action's `planId`/`planTitle`. Every submitted
    follow-up's statuses are recorded and shown under each action on the plan page.
  - **Where it lives** (2026-11-09): for delegates, each follow-up is a tab of its own after the
    event and the Transfer plans tab lists them all with where each stands; for the organisers,
    one card per follow-up on the Transfer plans tab under "Post-conference follow-ups": its
    name, a one-line state (still being prepared / not sent yet / sends automatically on … /
    open to delegates, sent … / closed), its questions, and its sending (schedule, send now,
    remind, close or reopen). **Sending opens the follow-up** (`enabled`, status `open`, no
    window); the card has no dates, status, audience or "enabled" setting of its own, and a
    follow-up stays open until `POST .../follow-ups/:wave/close` (`/reopen` undoes it).
    Below the cards, every delegate's responses in one place (`GET
/events/:id/follow-up-responses`, with `eligible`). The Assessment configuration tab keeps
    the three assessment stages only.
- Privacy notice and consent (backlog E3-7, brief section 6.4; built 2026-11-03). The approved
  wording is **data, not code**: migration `20261103100000_consent_notice` creates
  `consent_notice` and seeds version `v1`, so M.Bryan revises it without a deploy and an
  acceptance always names the version that was on screen. `GET /consent/privacy` is public, which
  is the point — a delegate reads it before handing anything over, from a link on the sign-in page.
  `GET /me/consent` reports whether the current version is outstanding; `POST /me/consent` records
  it for **every** eligible registration of that identity (so each event's record carries the
  consent covering it), is idempotent, and audits `consent.accepted` with the version and the
  number of records — never the wording and never personal data. Whether someone has consented is
  asked of the current version directly, not inferred from their most recent acceptance. The
  delegate area and the feedback QR page are gated by `consentGate`, so nothing of theirs opens
  until they accept; staff are never asked. `/privacy` stays readable afterwards and is linked from
  the sign-in page, the profile and the footer. A notice that cannot be loaded never locks anyone
  out.
- The delegate dashboard says what to do next (task of 2026-11-03). `nextSteps` in the shared
  package reads a journey as a to-do list — an open or half-finished assessment, a date still open
  for check-in, missing reflections, feedback owed, a plan not started or not submitted — in
  journey order with the plan last (2026-11-20), and only what the delegate can act on now. The
  dashboard calls the journey of the
  event in focus (the next one, else the most recent) and links each item straight to the tab that
  holds it. Before this, everything a delegate owed was two taps away behind the right tab.
- Attendance is reported from the record, everywhere (fixed 2026-11-03). The event card and the
  dashboard tile had "not recorded" and "–" written into them, so a delegate who attended read
  "not recorded" on the dashboard and "Attended" one tap deeper. Both now read
  `attendance.status`; `pending` still reads "not recorded", which is what it means.
- Route-level loading and error boundaries (task of 2026-11-03). Every route is server-rendered on
  demand, so without a `loading` boundary a tap on a slow connection left the old page on screen
  and read as a dead button. `loading.tsx` and `error.tsx` at the root and in both areas render
  `RouteLoading` and `RouteError` from `components/layout/route-states.tsx`: a skeleton of the page
  frame, and a branded failure with a retry, a way back and the support address instead of Next's
  own error page.
- One tab strip for the screens with many sections (`components/console/tabs.tsx`, 2026-11-03).
  It fades at whichever edge has more to show (eleven tabs on the admin event page, two and a half
  of them visible on a phone), moves with Left, Right, Home and End as `role="tablist"` promises,
  keeps only the selected tab in the tab order, and `useTabState` holds the choice in the address
  bar — so a refresh, a bookmark and a shared link all land on the same section. The admin event
  page kept its tab in local state and lost your place on every refresh.
- Smaller accessibility and clarity fixes of 2026-11-03: a skip-to-content link and a single
  `main` landmark in the root layout (the sidebar and bar were tabbed through on every page);
  `TableScroll` is a focusable, named region with an edge shadow, so a keyboard can scroll a wide
  table and a phone can see that it scrolls; the signed-in name shows from 360px, not 420px; empty
  states speak to admins rather than naming increments and the seed, and offer "Create an event";
  the 404 carries the platform name rather than the pilot event's; the unreachable speaker panel on
  `/admin` and the unused `coming-soon` component are gone.
- Downloads are PDF, Word and Excel (task of 2026-11-02). Reports used to download as Markdown
  and CSV, and every table as CSV; what an admin sends to a client now opens in the tools clients
  use. One module does the writing, `apps/api/src/export/`:
  - `blocks.ts` parses the small Markdown subset `reports/render.ts` emits (headings, bullets, a
    blockquote, pipe tables, `**bold**`, `_italic_`) into blocks. The report is still written once,
    as Markdown; PDF and Word are two layouts of the same blocks, so no format can drift from the
    others and a sentence added to the report appears in all of them.
  - `pdf.ts` lays the blocks out on A4 with pdfkit's base-14 fonts, measuring and wrapping table
    cells and repeating a table's heading row after a page break. No font files and no browser ship
    in the image. `docx.ts` writes real Word styles (Heading 1-3, a bordered table that repeats its
    header, a footer), so a recipient can restyle it in their own template.
  - `xlsx.ts` writes the workbooks with ExcelJS, which was already a dependency for reading
    registration uploads. A count stays a number and a percentage gets a percentage format, which is
    the reason to prefer Excel over CSV; the heading row is bold, frozen and filterable.
  - New dependencies: `docx@9.15.1` and `pdfkit@0.20.2` (with `@types/pdfkit@0.17.7`), pinned
    exactly like every other one.
- Report downloads: `GET /events/:id/reports/:kind/export.:format` serves `pdf`, `docx`, `xlsx`,
  `md` and `csv`; anything else is 404. The Reports screen offers **Report (PDF)**, **Report
  (Word)** and **Figures (Excel)**; `md` and `csv` stay reachable for a data pipeline that already
  uses them. The approval gate, the audience redaction and the `report.exported` audit entry (which
  now records the format) apply to every format equally: an unapproved external report is refused as
  a PDF exactly as it is as Markdown.
- Every other CSV download has an Excel twin at the same path with a different extension, and the
  screens link to the Excel one: `assessments/:stage/responses.xlsx`,
  `feedback/sessions/:sid/export.xlsx` (the `anonymised` switch still applies) and
  `imports/:runId/report.xlsx`. The CSV endpoints are unchanged and still work.
- `POST /exports/workbook` formats a table the browser already has. Two admin tables are built
  client-side from data the screen was already served — the transfer-plan list and the
  measures-and-evidence report — and used to save a CSV Blob. Rather than duplicate their row and
  label logic on the server, the browser posts the rows and gets the .xlsx back
  (`apps/web/src/lib/workbook.ts`). The route reads and writes nothing, so it discloses nothing the
  caller did not already hold; it is admin-only all the same, and `workbookRequestSchema` bounds it
  to 5 sheets, 20,000 rows, 200 columns and 8,000 characters a cell, with the filename reduced to
  one safe segment.
- The speaker role was removed (decision of 2026-11-02). `staffRoles` is `['admin']`, so the API
  refuses `speaker` with 422, and `speaker` joins `analyst` and `support` in `RETIRED_ROLES`: an
  account still carrying it cannot request a link, cannot verify and holds no usable session, so
  every route answers 401 rather than 403. The `user_role` enum keeps the value until no account
  carries one, exactly as for the other two retired roles, and `/admin/staff` shows such an
  account as a retired role so it can be deactivated — never promoted (D8 item 7). Nothing was
  lost: the speaker-facing feedback view (E8-10) was never built, every feedback route was already
  admin-only, and an admin shares a session's results by exporting the anonymised dashboard.
- Daily reflections (task of 2026-10-31): one optional questionnaire per
  event date, never created automatically. Tables `reflection_activity` (one per event date:
  title, status draft/published/closed, opens/closes, published/closed times),
  `reflection_question` (order, prompt, short or long text, required, `concern` flag; versioned
  like assessment questions, so an edit after answers retires the row and creates version + 1
  under the same key), `reflection_response` (one per delegate per activity, submitted time) and
  `reflection_answer`. Migration `20261031230000_reflections`. Admin routes under
  `/api/v1/events/:id/reflections`: list every date with its activity and the concerns;
  `dates/:dateId` POST enables a date (409 when already enabled, 404 for a date outside the
  event); `:activityId` PATCH (title, window), `publish` (needs a question), `close`, DELETE
  (disable, only without responses); `:activityId/questions` POST/PATCH/DELETE and
  `questions/order` PUT; `:activityId/responses` (by delegate, answers mapped to the current
  question version, plus who has not submitted; viewing audited); `concerns` (every answer to a
  concern question across dates, newest first). Delegate routes `GET /me/events/:id/reflections`
  (published activities as upcoming, open or closed, with the delegate's own submission) and
  `POST /me/events/:id/reflections/:activityId` (once; 409 `reflection_not_open` or
  `already_submitted`; 422 `answers_invalid` with per-question problems; unknown questions
  refused). Submissions never touch attendance, and the audit row holds counts only. ITTEC's
  Day 1 and Day 2 questionnaires (agreed wording, Day 1 question 3 flagged as a concern) are
  seeded as drafts by `db:seed`; the admin sets the window and publishes. Screens: the event
  page's "Daily reflections" tab (concerns first, then a card per date with settings, questions,
  preview, publish/close/disable, responses by delegate or by question) and the delegate's event
  page section "Daily reflections" (form, highlighted missing answers, review popup,
  confirmation, read-only answers once submitted).
- Attendance (attendance requirements, 2026-10-30; backlog E6): recorded per delegate per event
  date, admins only, never inferred from registration or an assessment. Tables
  `attendance_token` (one QR code per delegate per date: a keyed hash of delegate and date,
  no personal data; only its hash is stored and it is shown on the delegate's event page),
  `attendance_record` (status attended/partial/absent, mode physical/virtual, method
  qr/manual/bulk/closure/correction, the admin responsible, time, note; unique per delegate and
  date) and `session_attendance` (per session, separate from the date), plus
  `event_date.attendance_closed_at`. Migration `20261031220000_attendance`. Routes under
  `/api/v1/events/:id/attendance`: overview; `dates/:dateId` list with q/format/status
  filters; `scan` (validates a code against the event and the selected date, returns the
  registration for the admin to check the person, records nothing); `check-in` (records by QR,
  409 when already recorded); `dates/:dateId/mark` (manual, 409 duplicate); `dates/:dateId/bulk`
  (skips duplicates and unknown ids, reports them); `records/:id` PATCH (correction with a
  reason; old and new values in the audit log); `dates/:dateId/close` (closes the date and,
  on request, records absences for everyone without a record; nobody is absent before closure);
  `sessions/:sessionId` GET/POST (add and remove, reason required to remove);
  `delegates/:delegateId` profile (dates, sessions, history). `GET /me/events/:id/attendance`
  gives the delegate their codes and recorded statuses. Overall status per delegate: attended
  every date, pending while a date is open without presence, partially attended, else absent
  (`overallAttendance` in `@mbc/shared`); `MyEvent.attendance.status` now carries it. Admin
  screen: the event page's Attendance tab (per-date lists, QR scan with the camera or a typed
  code, manual and bulk marking, corrections, closure, session attendance, delegate profiles);
  the dashboard shows the attendance counts.
- Camera scanning (2026-11-12, apps/web/src/components/admin/attendance/qr-camera.ts): the
  browser's BarcodeDetector where it exists (Chrome and Edge on Android and desktops), and the
  jsQR decoder (pinned 1.4.0) on a canvas everywhere else, so Safari on iPhone and iPad and
  Firefox scan too. The camera needs a secure (https) address: a plain http address other than
  localhost is refused before any prompt. A refusal names its cause on screen (blocked for the
  site, no secure address, no camera, camera in use), the Use the camera button stays usable so
  a press works once the cause is fixed, and Stop the camera releases it. Browsers remember a
  Block answer: it is undone from the address bar or the site settings, not by the page.
- Event dashboard (2026-10-30): `/admin/events/:id/dashboard`, from the "Dashboard" button on
  the event page, shows `GET /api/v1/events/:id/dashboard` (admin only, counts only): registered
  delegates (active, plus test where allowed) with signed-up and invited counts and the
  in-person/online split, registrations by status, every assessment stage with its status, what
  delegates currently see, question count, invited/started/submitted, response rate, knowledge
  average and non-completers, and the messages sent (recipients, delivered, failed, last
  subject). The stage summary is computed once (`stageSummaryFor` in the assessments router)
  and shared by the stage page and the dashboard.
- Stage page (2026-10-30): `/admin/events/:id/assessments/:stage` holds a stage's questions
  (the builder) and its submissions (counts, knowledge average, statement averages, CSV
  download, non-completers) as two tabs, linked from the stage card under Assessment
  configuration. The event page's tabs are Event profile, Event dates, Sessions and schedule,
  Assessment configuration, Review and publication and Delegates (the delegate table and the
  messages sent to them).
- Organisation shown and searched (2026-11-12): a delegate with no organisation on their
  registration is listed, searched and addressed in messages under their nominating
  organisation; one with an organisation of their own is never found through the nominating
  one. The record is not changed (`apps/api/src/lib/organisation.ts`).
- Export (E5-10, 2026-10-30): `GET .../assessments/:stage/responses.csv` downloads the
  submitted responses, one row per delegate (name, email, organisation, job title, country,
  attendance format, capacity, submitted at in UTC) and one column per active question with
  option labels rather than codes; each knowledge question adds a "(correct?)" column and a
  total follows. Cells starting with `=`, `+`, `-`, `@` are prefixed with an apostrophe
  (spreadsheet injection). The download is audited (`assessment.exported`: stage, row and
  question counts, never contents). The stage page offers it as "Download responses (CSV)".
- Reporting by question key (2026-10-30): the summary and the export match answers to a
  question through its `question_key`, so answers given to an earlier version of an edited
  question still count under its current wording.
- Attendance is recorded separately (E6); a submission never counts as attendance.
- Migrations `20261031120000_assessment_questions` (`assessment_question`,
  `assessment_response`, `assessment_answer`) and `20261031180000_question_scoring`
  (`assessment_answer.correct`, `score`).

## Delegates added and corrected by hand (decision 2026-11-12, backlog E2-4)

A delegate has a **department** since 2026-11-19 (`delegate.department`, migration
`20261119214300_delegate_department`): an optional text beside the job title, importable from a
"department" (or dept, unit, division, team, directorate) column, set on the add and edit forms,
shown under the organisation in the delegates list, on the delegate's own overview and profile,
and in the response and import exports.

A delegate has an optional **phone number** since 2026-12-01 (`delegate.phone`, migration
`20261201100000_delegate_phone`), kept as digits with a leading + when it carries a country code
(`cleanPhone`; none is guessed). It is set on the add and edit forms, shown and searchable in the
delegates list, and importable; an import never clears it. **Update phone numbers** on the
Delegates tab (`POST /events/:eventId/delegates/phones`, admin only, `mode` preview or apply) takes
a CSV or XLSX list, matches each row by email (current or previous address) and changes nothing but
the number. The file is not kept.

Since 2026-11-19, an address that belongs to a known person under another name is not refused
outright: the 409 `name_mismatch` carries `names: { existing, given }`, the form shows both and
the admin resubmits with `nameChoice`. `existing` registers the person under the name the
platform knows; `given` registers them under the typed name and renames the person on the
platform too (audited as `identity.renamed`), so their account and the registration agree.

From the event's Delegates tab an admin can add one delegate without a file and edit any row.

- `POST /api/v1/events/:eventId/delegates` (admin only; body: name, email, organisation,
  nominating organisation, job title, country, attendance format, capacity, status active or
  pending). The person is matched by normalised email under the import rules (D5): an unknown
  address creates an identity and its current address (`identity.created`, evidence
  `admin_decision`); a current address of a known person links the registration to them when
  the name is theirs (`identity.linked`); a previous or provisional address, another name on a
  known address, a deactivated account, a second registration of the person in the event and an
  archived event are refused with 409 (`email_not_current`, `name_mismatch`,
  `account_inactive`, `registration_exists`, `event_archived`). The registration carries
  `registration_source = manual` and no external id, so a later import of the same address
  updates it in place instead of duplicating it. `delegate.created` is audited with ids only.
  Nothing is emailed: the invitation is sent from the tab as for an imported delegate.
- `PATCH /api/v1/delegates/:id` (E2-4) now also takes `nominatingOrganisation`; the edit form
  sends only the fields that changed and the audit entry keeps old and new values. The email is
  not editable: it changes only through the identity email-change workflow (E2-12). Duplicate
  and test statuses are shown read-only in the form; they are set by imports and the selection
  bar.
- Screens: "Add a delegate" above the table and a pencil on every row open one dialog
  (`apps/web/src/components/admin/delegate-form.tsx`), phone-first, with the server's refusal
  shown as written.

## Messages to delegates (Increment 1b, backlog E2-14)

Admin-only emails to selected registrations of an event, from the event page
(`/admin/events/:eventId`): tick delegates in the table (or the whole page, then "Select all N
matching" to extend to every registration matching the status filter and search), choose Send
email, write the subject and body, preview, confirm.

- Body format is a small markdown subset rendered by `packages/shared/src/message-body.ts` for
  the email HTML, the plain-text part and the on-screen preview alike: `**bold**`, `*italic*`,
  `#`/`##` headings, `-` and `1.` lists, `[label](https://…)` links (http(s) and mailto only),
  blank line between paragraphs. Placeholders `{{firstName}}`, `{{name}}`, `{{email}}`,
  `{{organisation}}` and `{{eventName}}` are filled per recipient in the subject and the body;
  an unknown placeholder is refused. Everything is escaped before markup is added.
- `POST /api/v1/events/:eventId/messages` (body `{ subject, body, recipients }` where
  `recipients` is `{ delegateIds }` or `{ filter: { status?, attendanceFormat?, q? } }`): refuses
  archived events (409), registrations of other events or merged duplicates (404), a duplicate
  filter, an empty audience or more than 2,000 recipients (422); sends one branded email per
  distinct address through the configured mailer; answers `{ messageId, total, sent, failed,
skipped }` (201). Rows: `delegate_message` (subject, body, selection used, counts, status
  `sent` / `partially_failed` / `failed`) and `delegate_message_recipient` (per-recipient
  status, provider message id). Audit: `message.sent` with counts and the selection kind,
  `message.send_failed` per failed recipient; never an address.
- `GET /api/v1/events/:eventId/messages` lists the event's messages (newest first, who sent them);
  `GET /api/v1/events/:eventId/messages/:messageId` adds the body and the per-recipient outcome.
  The event page shows both under Messages.
- Sending runs inside the request (like invitations). A few hundred recipients take seconds over
  SMTP; the worker queue takes over when the reminder engine (E10-8) introduces jobs.

## Registration imports (Increment 1b)

Admin-only CSV/XLSX import of an event's registrations (backlog E2-1, E2-8 to E2-11; design note
D3 to D9). Every route is under `/api/v1`, requires an `admin` session, and is refused for every
other role, delegates and anonymous callers. Nothing in a file is executed: CSV is read with a
strict RFC 4180 reader, XLSX cells are read as values only (formula cells contribute their cached
result), and the original file is not retained (parsed rows live in `import_row`).

- Event format rule (2026-10-30): for an in-person-only or online-only event the import never asks
  for an attendance format. The mapping step hides the field, any mapped attendance column and its
  value translations are dropped on the server, and every row gets the event's format. Only hybrid
  events map the column or choose a run-wide value.

- `POST /events/:eventId/imports` (multipart `file` + `source`): parses the file (10 MB, 5,000
  rows, `.csv` or `.xlsx`; `.xls` and larger files are refused with split guidance), stores the
  rows, and returns the headers, a suggested mapping, the attendance-record columns that are always
  ignored, and the saved mapping for the source when its headers match exactly.
- `POST /imports/:runId/preview` (mapping, optional run-wide `attendanceFormatDefault`,
  `saveMapping`): validates the mapping, normalises every row, classifies it (accepted, updated,
  updated with no change, linked to an existing identity, duplicate in file, rejected, conflict with
  a reason code) and stores the preview with a fingerprint of the file, the mapping and the matched
  records. Nothing else is written. A preview expires after 30 minutes.
- `POST /imports/:runId/confirm`: inside one transaction serialised per event and per address, it
  re-runs validation and matching, refuses with `preview_out_of_date` or `preview_expired` when
  anything differs, and otherwise creates identities and current addresses, creates or updates
  registrations, quarantines conflicts (which create and change nothing), and writes
  `import.committed` plus one `identity.created`, `identity.linked`, `delegate.imported` or
  `delegate.updated_by_import` per changed record. A failure rolls everything back and writes
  `import.commit_failed`; confirming an already committed run returns the same result and changes
  nothing. Imports never change an email, never merge identities on names, and never create or
  infer attendance.
- `POST /imports/:runId/discard`, `GET /events/:eventId/imports` (history),
  `GET /imports/:runId[?outcome=…]` (rows), `GET /imports/:runId/report.csv` (audited download,
  formula-like cells neutralised), `GET /events/:eventId/imports/conflicts` (open conflict queue),
  `GET /imports/status`.

Conflict resolution (D5): `POST /imports/rows/:rowId/resolve` with one of `link_existing`
(needs `identityId` and `samePerson: true`), `create_identity` (needs `differentPerson: true`),
`reject` or `correct_source`. The server re-reads the row, the event, the ownership of the address
and the event's registrations under a per-row and per-address lock, applies only an action valid
for the conflict reason and the ownership rule, and writes `import.conflict_resolved` inside the
transaction; a refusal answers 409 with a reason category and writes `import.resolution_refused`,
a failure after acceptance writes `import.resolution_failed`. Linking an unowned address reserves
it to the identity as history (admin decision), never as a sign-in address; creating a person gives
the new identity a current address by admin decision. Repeating the same decision is idempotent.

Admin screen: `/admin/imports` (linked from `/admin`) walks through event and file, column mapping,
preview and confirmation, and lists past runs, their rows, the CSV report and open conflicts. The
page renders only for an admin session; the API authorises every request on its own.

Configuration: `IMPORT_UPLOADS_ENABLED=true` is required to accept uploads anywhere. In production
the startup validation also requires `IMPORT_FILE_RETENTION_DAYS` from the approved retention
policy (OQ-22), and every upload and confirmation additionally requires a passing identity
migration gate; a refused upload writes `import.upload_refused`. Not in this increment: the admin
screen, the retention job for original files
(OQ-22), source-specific header synonyms (OQ-20), and the parsing-strategy decision record (OQ-23;
parsing is synchronous within the request under the decided limits).
