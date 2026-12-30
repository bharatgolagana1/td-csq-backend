# CSQ backend — architecture and API contract

This is the binding reference for everyone building the backend. The product
requirements are in `docs/REQUIREMENTS.md`; the demo storyline in
`docs/DEMO-PLAN.md`. The frontend repo builds against the API contract in
section 6 of this file — change the contract here first, then the code.

## 1. Stack

- Node ≥ 22 (26 on the dev machine), TypeScript strict (`noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`), ES modules.
- Express 4, `zod` for every request/response/env schema, `mongoose` 8 on a
  MongoDB **replica set** (transactions are used for sample lock and bulk import).
- `jose` verifies Keycloak access tokens against the realm JWKS.
- `pino` logging, `node-cron` scheduler, `nodemailer` e-mail, `papaparse` CSV,
  `date-fns` + `date-fns-tz` for cycle windows, `vitest` + `supertest` tests
  against the real database.
- One package, no monorepo. `npm` scripts: `dev`, `build`, `start`, `test`,
  `typecheck`, `lint`, `seed`, `seed:demo`.

## 1a. Principles (binding)

- **Feature-driven.** Code is organised by business capability
  (`modules/cycles`, `modules/sampling`), never by technical layer across the
  whole app. A feature owns its model, validation, service, routes, jobs,
  templates and tests. Cross-feature calls go through the other feature's
  exported service functions, never its model.
- **Single responsibility.** One file, one job: `*.model.ts` describes
  storage; `*.schemas.ts` describes the wire; `*.service.ts` holds the rules
  and takes `ctx` plus typed input (it never touches `req`/`res`); `*.routes.ts`
  only parses, authorises and delegates; `jobs/*` only schedules and calls
  services. A function that needs a comment to list what it does is two
  functions. No "utils" dumping ground: shared helpers live in `core/` under a
  name that says what they do.
- **Explicit over clever.** No global request state beyond `req.ctx`, no
  mongoose middleware that silently rewrites queries; scoping is a visible
  argument. Boot fails loudly on a misconfigured route or environment.

## 2. Layout

```
src/
  server.ts            boot: env → db (+ score-direction migration) → app → scheduler → listen; graceful shutdown
  app.ts               express app factory (helmet, cors, json, request id, pino-http, routers, error handler)
  config/env.ts        the ONLY reader of process.env (zod; exits listing every bad variable)
  core/
    db.ts              connect, transactions helper `withTransaction(fn)`
    errors.ts          AppError + the error-code table (code → HTTP status)
    http.ts            `route()` helper: zod-validated params/query/body, typed handler, async errors
    logger.ts
    auth/keycloak.ts   bearer JWT verification (RS256, iss, aud); `authenticate` middleware
    auth/session.ts    resolves user + memberships → `req.ctx` (see §4)
    auth/rbac.ts       `requireTask('cycles.manage')`, `requireScope('PLATFORM'|'ACO'|'AIRPORT')`
    auth/link.ts       participant / registration link sessions (HS256 JWT) → `req.link`
    scheduler.ts       node-cron every minute → `jobs/*` runners, idempotent through `jobs`
    jobs.model.ts      the `jobs` collection (scheduler idempotency record)
    pagination.ts      `?page=1&pageSize=25&sort=-createdAt&q=` helpers, `Page` → `{ data, meta }`
    filters.ts         `and()` — combine a scope filter with request filters without key overwrites
    ids.ts             ObjectId ↔ string, `toId()` validation
    module.ts          `ModuleDefinition` / `TaskDefinition` types, `defineModule()`
    request-id.ts      `x-request-id` middleware + accessor
    version.ts         name/version from package.json for /health
  modules/<name>/
    <name>.model.ts    mongoose schema + indexes
    <name>.schemas.ts  zod request/response schemas (exported for OpenAPI)
    <name>.service.ts  business logic; takes `ctx`, never reads req/res
    <name>.routes.ts   `route()` definitions; policy on every route
    index.ts           `{ name, basePath, tasks: TaskDefinition[], routes }`
  modules/index.ts     registers modules and builds their routers; boot fails if a
                       route has no policy or names a task its module did not declare
  modules/audit/       `audit(ctx, { action, entity, entityId, before, after })` + GET /audit
  modules/notifications/
                       transport (SMTP or LOG), `send({ template, to, vars, refs })` →
                       notifications log; `templates/` one file each (subject + text + HTML)
  jobs/                cycle transitions, reminders, invitation expiry, scoring runs
  seed/                reference data (airports, surveys, roles, tasks, matrix), demo dataset
test/                  vitest; `test/helpers` builds a signed-in context without Keycloak
docs/
```

Foundation notes (where the code differs from the first draft of this file,
and why):

- `audit`, the mailer and the e-mail templates live in `modules/audit` and
  `modules/notifications` rather than `core/`, because §1a makes them
  features that own their model, routes and templates.
- A module exports `routes` (plain `route()` definitions), not an Express
  router: the registry builds the router, which is how it can verify every
  policy and inject the token verifier / link-session secret.
- Policies are `public`, `session` (any signed-in user — `GET /me`), `task`
  and `link`.
- `jobs.status` has a third value, `RUNNING`, used while `once()` claims a
  slot; `audit_log` carries `actorOrgId` next to `orgId` (the organisation
  the entry concerns) so tenancy filters can use `orgId`; `settings` carries
  `revealAssessorIdentity` (used by §6 assessments).
- `scores.refId` and `airport_scores.refId` (§5) are the node's stable CODE
  (question / subcategory / category code, or `OVERALL`), not its survey
  version id: a new survey version creates new ids but keeps codes, so the
  previous-cycle comparison (§7) still lines up row by row across versions.
  `scores` also carries `airportId`, `surveyId` (the pinned version), `order`
  (tree pre-order), `provisional` and `computedAt`, and its OVERALL row the
  feedback `distribution` and response `counts`; `airport_scores` carries
  `order`, `provisional` and `computedAt`. `POST /scoring/cycles/:cycleId/run`
  (§6) keeps `cycles.operate` as its guard, but because the registry only lets
  a module name its own tasks the route's policy is `session` and the service
  asserts the task (403) and the PLATFORM scope.
- **Answer modes.** A cycle is answered `SINGLE` (one rating per question) or
  `IMPORT_EXPORT` (one for import and one for export cargo, scored side by
  side). The mode is the cycle's (`cycles.answerMode`, fixed once published),
  copied onto each assessment when it is created; documents written before
  modes existed have none and read as `SINGLE`. `scores` / `airport_scores`
  rows carry `direction: SINGLE|IMPORT|EXPORT` and it is part of their unique
  keys. Boot (`server.ts`, the demo seed and the test reset) runs
  `migrateScoreDirections()` (`modules/scoring/scores.migration.ts`) before
  anything scores: rows without a direction become `SINGLE`, the legacy unique
  indexes without `direction` are dropped (matched by key, whatever their
  name) and the direction-keyed ones ensured. It is idempotent and logs what
  it changed.

Modules (in dependency order): `identity` (users, roles, tasks, matrix,
memberships, me), `airports`, `organisations` (ACFI, ACO, airport orgs; market
share), `onboarding` (links, registrations, approval), `surveys` (categories,
subcategories, questions, versions), `cycles` (cycles, participants, windows,
reminders, transitions), `customers` (FF/CB directory, bulk import),
`sampling` (selection, lock, unlock, audit), `invitations` (tokens, OTP,
participant sessions), `assessments` (responses, drafts, submit; self
assessment), `scoring` (scores, airport roll-up, rankings), `reports`
(dashboards, monitoring, comparisons, exports), `notifications` (log, resend),
`audit`, `settings`.

## 3. Conventions

- **Responses.** Success: `{ data }` or `{ data, meta: { page, pageSize, total } }`.
  Error: `{ error: { code, message, details?, requestId } }`. Codes:
  `VALIDATION` 400, `UNAUTHENTICATED` 401, `FORBIDDEN` 403, `NOT_FOUND` 404,
  `CONFLICT` 409, `CYCLE_SCHEDULE_OVERLAP` 409, `PRECONDITION_FAILED` 412, `RATE_LIMITED` 429, `LINK_EXPIRED`
  410, `OTP_INVALID` 400, `INTERNAL` 500. Stack traces never leave the server.
- **Ids** are Mongo ObjectIds serialised as `id` strings. Every document has
  `createdAt`, `updatedAt`; soft-deletable ones have `status`.
- **Dates** are ISO-8601 UTC strings on the wire. Cycle windows are entered as
  wall-clock date + time in the cycle's time zone (default `Asia/Kolkata`) and
  stored with the computed UTC instant alongside.
- **Validation** is zod at the edge; services receive parsed, typed input.
- **Cross-tenant reads return 404**, never 403, so list endpoints cannot be
  used to enumerate other operators. 403 is reserved for "right organisation,
  missing task".
- **Audit** every state change that matters (see §7) with actor, organisation,
  before/after, IP, request id.
- **Tests** cover each service and every flow end to end (`test/flows/*`).

## 4. Identity, roles and tenancy

Keycloak (realm `csq` on `https://auth.tinydata.in/`) authenticates. The CSQ
database authorises.

- `users` `{ keycloakSub?, email (unique, lowercase), name, phone?, status: INVITED|ACTIVE|SUSPENDED, lastLoginAt }`.
  On a verified token: find by `keycloakSub`; else by `email` claim where
  `keycloakSub` is null and status is INVITED/ACTIVE → link and set ACTIVE.
  Unknown identity → 403 `FORBIDDEN` with message "No CSQ account for this
  sign-in". (This lets an administrator create the Keycloak user by hand and
  the app link it on first sign-in; when `KEYCLOAK_ADMIN_*` is configured the
  app creates the Keycloak user itself on approval and sends the set-password
  e-mail through Keycloak's execute-actions endpoint.)
- `roles` `{ code, name, description, scope: PLATFORM|ACO|AIRPORT, system: boolean }`.
  Seeded: `SUPER_ADMIN`, `ACFI_ANALYST` (PLATFORM); `ACO_ADMIN`, `ACO_USER`
  (ACO); `AIRPORT_ADMIN`, `AIRPORT_VIEWER` (AIRPORT). Admins may add roles.
- `tasks` `{ code, module, name, description }` — declared in code by each
  module (`index.ts`), upserted at boot. Codes (final list; add only via a
  module's declaration):
  `airports.view airports.manage · operators.view operators.manage ·
  onboarding.links onboarding.review · surveys.view surveys.manage ·
  marketshare.view marketshare.manage · cycles.view cycles.manage
  cycles.publish cycles.operate · customers.view customers.manage customers.delete ·
  sampling.view sampling.manage sampling.lock sampling.unlock ·
  assessments.self assessments.view assessments.scores assessments.details ·
  reports.operator reports.airport
  reports.national · monitoring.view · users.view users.manage · roles.view
  roles.manage · notifications.view notifications.send · audit.view ·
  settings.view settings.manage`.
- `role_tasks` `{ roleId, taskId, enabled }` — the Role → Task matrix. Seeded
  defaults: SUPER_ADMIN everything; ACFI_ANALYST all `*.view` + reports +
  monitoring + assessments.scores/assessments.details; ACO_ADMIN
  cycles.view/customers/sampling (incl. lock)/
  assessments.self/assessments.view/reports.operator/users.view/users.manage
  (own org)/settings.view; ACO_USER cycles.view, customers.view,
  sampling.view, assessments.self, reports.operator; AIRPORT_ADMIN/VIEWER
  cycles.view, reports.airport (+ users.view/users.manage for admin). Every
  operator and airport role holds `cycles.view` because the cycle strip,
  sampling and dashboard all start from `GET /cycles/current`. No operator
  or airport role holds `assessments.scores` or `assessments.details` by
  default (individual customer assessments, §6); an administrator grants
  them in the matrix. Saving the matrix bumps `settings.rbacVersion`; the RBAC cache keys
  on it. The system SUPER_ADMIN matrix is locked: API saves cannot remove a
  task. Startup (after task sync/settings) and `npm run seed` reconcile all
  its grants, including missing or disabled `customers.delete`, and bump
  `rbacVersion` transactionally when a repair occurs. Deploy and restart
  each backend instance to run this idempotent migration; no manual database
  edit or frontend role-name bypass is required. Other roles retain their grants.
- `memberships` `{ userId, orgId, roleId, status: ACTIVE|INACTIVE }`. A user
  may belong to several organisations. The active organisation is the header
  `x-csq-org: <orgId>`; without it, the first active membership.
- `req.ctx = { user, org, role, tasks: Set<string>, scope }` where `scope` is
  `{ kind: 'PLATFORM' }` for ACFI organisations, `{ kind: 'ACO', acoId }` or
  `{ kind: 'AIRPORT', airportId }`. Services always filter by scope; a
  PLATFORM scope may pass an explicit `acoId`/`airportId` filter.
- `requireTask(code)` → 403 when the active role lacks the task.

## 5. Data model

Collections and key fields (indexes in brackets).

- `airports` `{ iata, icao?, name, city, state, region, country: 'IN', lat, lng, active }` [iata unique]
- `organisations` `{ type: ACFI|ACO|AIRPORT, code, name, airportId? (ACO), legalName?, address { line1, line2, city, state, pincode }, contact { name, email, phone }, operations: { domestic: boolean, international: boolean }, status: PENDING|ACTIVE|INACTIVE, createdVia: ADMIN|LINK, approvedAt?, approvedBy? }` [code unique; airportId]
- `onboarding_links` `{ tokenHash, orgType: ACO|AIRPORT, airportId?, createdBy, expiresAt, usedAt?, registrationId?, note? }` [tokenHash unique]
- `registrations` `{ linkId?, orgType, airportId, organisation { … same shape as organisations minus status }, admin { name, email, phone }, marketSharePct?, status: SUBMITTED|APPROVED|REJECTED, reviewedBy?, reviewedAt?, reviewNote?, resultOrgId? }` [status, airportId]
- `market_shares` `{ airportId, acoId, cycleId? (null = current default), sharePct, setBy, note }` [airportId+cycleId+acoId unique]. Per airport per cycle the shares must total 100; the API validates the set as a whole.
- `surveys` `{ code: DOMESTIC|INTERNATIONAL, name, version, status: DRAFT|PUBLISHED|RETIRED, publishedAt }`;
  `categories` `{ surveyId, code, name, order, weightPct }`;
  `subcategories` `{ surveyId, categoryId, code, name, order }`;
  `questions` `{ surveyId, categoryId, subcategoryId?, code, text, help?, order, weightPct?, mandatory, commentMode: OPTIONAL|REQUIRED|REQUIRED_ON_LOW|NONE, stakeholderTypes: [FF|CB], followUp?: { prompt, options: string[] } (asked on Fair/Poor), active }`.
  A published survey version is immutable; editing creates the next DRAFT version. A cycle pins `surveyVersions { DOMESTIC?: surveyId, INTERNATIONAL?: surveyId }` at publish.
- `cycles` `{ name, code, type: DOMESTIC|INTERNATIONAL|BOTH, answerMode: SINGLE|IMPORT_EXPORT (default SINGLE; absent = SINGLE), tz, sampling { start, end }, assessment { start, end } (each { wall: 'YYYY-MM-DDTHH:mm', utc: Date }), minSampleSize, reminders { sampling { count, everyDays }, assessment { count, everyDays } }, participatingAirportIds, participatingAcoIds, surveyVersions, status: DRAFT|PUBLISHED|SAMPLING_OPEN|SAMPLING_CLOSED|ASSESSMENT_OPEN|ASSESSMENT_CLOSED|SCORED|ARCHIVED, publishedAt, publishedBy, marketShareFrozen: boolean, scoredAt }` [status, code unique]
- `cycle_participants` `{ cycleId, acoId, airportId, surveyTypes: [DOMESTIC|INTERNATIONAL], requiredSampleSize, sampling { status: NOT_STARTED|IN_PROGRESS|LOCKED|UNLOCKED, selectedCount, lockedAt?, lockedBy?, unlockedAt?, unlockedBy?, unlockReason? }, stats { invited, started, completed }, selfAssessment { DOMESTIC?: status, INTERNATIONAL?: status } }` [cycleId+acoId unique]
- `customers` `{ acoId, airportId, name, contactPerson, email (lowercase), phone, type: FF|CB, surveyType: DOMESTIC|INTERNATIONAL|BOTH, status: ACTIVE|INACTIVE, tags: string[], lastSampledCycleId?, importBatchId?, deletedAt? }` [acoId+email unique; acoId+status]. `deletedAt` set = deleted: out of the directory, the eligible list and the counters, history kept; adding or importing the same e-mail restores it (ACTIVE).
- `customer_imports` `{ acoId, fileName, rows, accepted, rejected, errors: [{ row, field, message }], status: VALIDATED|COMMITTED, createdBy }`
- `samples` `{ cycleId, acoId, customerId, surveyType, state: SELECTED|LOCKED|REMOVED, addedBy, addedAt, removedAt? }` [cycleId+acoId+customerId+surveyType unique]
- `invitations` `{ cycleId, acoId, customerId, surveyType, assessmentId?, tokenHash, state: PENDING|SENT|OPENED|VERIFIED|SUBMITTED|EXPIRED|REVOKED, email, otp { hash, expiresAt, attempts }, sentAt, openedAt, verifiedAt, submittedAt, remindersSent, lastReminderAt, expiresAt }` [tokenHash (not unique: a customer's invitations of a cycle, one per survey type, share one link); cycleId+acoId+state]
- `assessments` `{ cycleId (null on a SELF assessment: not tied to a cycle; older ones name the cycle they were opened in), acoId, airportId, surveyId, surveyType, kind: CUSTOMER|SELF, answerMode: SINGLE|IMPORT_EXPORT (the cycle's at creation, or for SELF the operator's latest cycle's; absent = SINGLE), anonymous (CUSTOMER: the customer chose "Submit anonymously"), openSelfKey? (`acoId:surveyType` on the one SELF draft in progress), customerId?, customerType?: FF|CB, invitationId?, userId? (SELF), status: DRAFT|SUBMITTED, answers: [{ questionId, direction?: IMPORT|EXPORT (IMPORT_EXPORT only: one answer per question and direction), rating: 1..5|null, na: boolean, comment? (optional in both modes, trimmed, maximum 2000 characters, null when absent or cleared), followUp?: string[] }], sectionRemarks: [{ categoryId, remark (trimmed, ≤ 2000) }] (at most one per form category whatever the answer mode; a cleared remark is removed, never stored empty; absent on older documents = none), answeredCount, questionCount (×2 on IMPORT_EXPORT), startedAt, lastSavedAt, submittedAt }` [cycleId+acoId+kind; invitationId unique sparse; openSelfKey unique sparse; acoId+surveyType+kind+status+submittedAt]
- `scores` `{ cycleId, acoId, surveyType, direction: SINGLE|IMPORT|EXPORT, level: QUESTION|SUBCATEGORY|CATEGORY|OVERALL, refId, customer { mean, n, naCount, byType { FF { mean, n }, CB { mean, n } } }, self { mean, n }, suppressed?: 'INSUFFICIENT_RESPONSES', rank?, rankOf?, previous?: { cycleId, mean }, delta? }` [cycleId+acoId+surveyType+direction+level+refId unique]
- `airport_scores` `{ cycleId, airportId, surveyType, direction: SINGLE|IMPORT|EXPORT, level, refId, mean, marketShareApplied, coveredSharePct, operators: [{ acoId, mean, sharePct, suppressed }], rank, rankOf }` [cycleId+airportId+surveyType+direction+level+refId unique]
- `notifications` `{ channel: EMAIL|LOG, template, to, subject, body, vars, refs { cycleId?, acoId?, customerId?, invitationId?, userId? }, status: QUEUED|SENT|FAILED|SUPPRESSED, error?, sentAt, providerMessageId? (SES), delivery { status: DELIVERED|DELAYED|SOFT_BOUNCED|BOUNCED|COMPLAINED|REJECTED|null, at, detail } (what SES reported; absent on older rows), resendOf? }` [refs.cycleId, status, to+delivery.status, providerMessageId]
- `inbox` `{ userId, orgId? (null: any organisation), kind (the e-mail template it mirrors, or cycle-scored), title, link? (a path in the web app), readAt? }` [userId+createdAt, userId+readAt] — the in-app bell
- `jobs` `{ type, refId, slot, status: DONE|FAILED, ranAt, detail }` [type+refId+slot unique] — the scheduler's idempotency record.
- `audit_log` `{ actorUserId?, actorEmail?, orgId?, action, entity, entityId, before?, after?, ip, requestId, at }` [entity+entityId, orgId+at]
- `settings` single document `{ scoring { minResponses: 3, weightingMode: EQUAL|WEIGHTED }, defaults { samplingDays: 10, assessmentDays: 30, reminders { sampling: { count: 3, everyDays: 3 }, assessment: { count: 10, everyDays: 2 } }, tz: 'Asia/Kolkata' }, branding { orgName: 'Air Cargo Forum India' }, rbacVersion }`

## 6. API contract

Base `/api/v1`. Every route lists its policy: `public`, `link` (participant or
registration link session), or a task code. All `[list]` endpoints accept
`page, pageSize, sort, q` and return `{ data, meta }`.

### identity
- `GET /me` (any signed-in user) → `{ user, memberships: [{ orgId, orgName, orgType, roleCode, airportId? }], active: { orgId, roleCode, tasks: string[] , scope } }`
- `GET /users` [list] `users.view` (PLATFORM: all; ACO/AIRPORT: own org's members) → `{ id, name, email, phone, status, memberships[] , lastLoginAt }`
- `POST /users` `users.manage` body `{ name, email, phone?, orgId, roleCode }` → creates user INVITED + membership; sends invite e-mail (Keycloak user created when admin API configured).
- `PATCH /users/:id` `users.manage` `{ name?, phone?, status? }` · `POST /users/:id/memberships` `{ orgId, roleCode }` · `DELETE /users/:id/memberships/:membershipId`
- `GET /roles` `users.view` (scoped to the caller's organisation type; the invite form needs it) → roles with task counts · `POST /roles` `roles.manage` `{ code, name, description, scope }` · `PATCH /roles/:id`
- `GET /roles/matrix` `roles.view` → `{ tasks: [{ code, module, name, description }], roles: [{ id, code, name, scope, system, tasks: string[] }] }`
- `PUT /roles/matrix` `roles.manage` `{ roles: [{ roleId, tasks: string[] }] }` → whole-matrix save, audited.

### airports
- `GET /airports` [list] `airports.view` (filters `active`, `region`) → rows carry `operatorCount` (ACTIVE operators at the airport, one count query per page) · `GET /airports/:id` (includes `operatorCount`, operators + current market shares)
- `POST /airports` · `PATCH /airports/:id` `airports.manage` · `POST /airports/import` (CSV) `airports.manage`

### organisations
- `GET /operators` [list] `operators.view` (filters `airportId`, `status`) → ACO summaries `{ id, code, name, airport { id, iata, name }, operations, status, memberCount, customerCount, currentShare? }`
- `POST /operators` `operators.manage` `{ code, name, airportId, operations, address, contact, admin { name, email, phone }, marketSharePct?, shares?: [{ acoId, sharePct }] }` → creates ACTIVE org + INVITED admin user, and writes the airport's whole current share set with the new operator in it (see **Joining shares** below).
- `GET /operators/:id` (PLATFORM any; ACO own) · `PATCH /operators/:id` `operators.manage` · `POST /operators/:id/deactivate`
- `GET /airports/:id/market-share?cycleId=` `marketshare.view` → `{ airportId, cycleId?, entries: [{ acoId, name, sharePct }], total, frozen }`
- `PUT /airports/:id/market-share` `marketshare.manage` `{ cycleId?: string|null, entries: [{ acoId, sharePct }] }` → validates total = 100 (±0.01, compared to two decimals so 99.99 passes), refuses when the cycle is frozen.
- `GET /market-share/totals?airportIds=a,b,…` `marketshare.view` → `[{ airportId, total, entries }]`: each listed airport's current (cycle-less) share total (two decimals; 0 when none is set) and how many entries it has, in the order asked, from one aggregation — what the cycle builder needs to flag every airport that would refuse a publish. 1–300 ids, de-duplicated; unknown airports and airports outside the caller's scope (ACO: its airport; AIRPORT: its own) are left out.
- **Joining shares.** An operator joining an airport — `POST /operators` and `POST /registrations/:id/approve` — must leave the airport's current set at 100. The request carries the new operator's share (`marketSharePct`; omitted counts as 0, or on an approval the requested share) and, optionally, `shares`: one entry for **every** operator already ACTIVE at the airport (omitted keeps their current shares). The set — those operators plus the new one — must total 100 ±0.01, so a sole operator holds 100. 400 `VALIDATION` with `details.issues` naming the operator and the total: `shares.N.acoId` (unknown, inactive, at another airport, listed twice), `shares` ("No share given for CODE (name), active at IATA"; or "Market shares at IATA must total 100 (got 95: 70 for the 2 active operators + 25 for NEW)"), `marketSharePct` (the same total message when `shares` is omitted; "NEW is the only active operator at IATA, so its share must be 100 (got 40)"). The set is written whole in the creating transaction (entries of operators no longer active there are dropped; 409 if the active operators changed meanwhile) and audited as `marketshare.updated`. `PATCH /operators/:id` moving an operator to another airport takes no shares: both airports' sets are left as they are (fix them with `PUT`). No endpoint reactivates an operator today; one that does must take the airport's set the same way.

### onboarding
- `POST /onboarding/links` `onboarding.links` `{ orgType, airportId?, expiresInDays = 14, note? }` → `{ id, url, expiresAt }` (the raw token only in this response) · `GET /onboarding/links` [list] · `DELETE /onboarding/links/:id`
- `GET /public/onboarding/:token` public → `{ orgType, airport?: { id, iata, name }, expiresAt, used }` (404 unknown, 410 expired)
- `POST /public/onboarding/:token` public, body = registration form (`organisation`, `admin`, `operations`, `marketSharePct?`) → `{ registrationId }`; e-mail "request received" to admin; notifies ACFI.
- `GET /registrations` [list] `onboarding.review` (filter `status`) · `GET /registrations/:id`
- `GET /registrations/:id` carries, for an ACO registration, `marketShare { entries, total, projectedTotal, operators }`: the airport's current set and total, the ACTIVE operators there with their current share (0 when unset; the rows `shares` rebalances), and `projectedTotal` = Σ `operators` + the requested share while SUBMITTED (the total once reviewed). Null for AIRPORT registrations.
- `POST /registrations/:id/approve` `onboarding.review` `{ code, marketSharePct?, shares?, note? }` → creates organisation ACTIVE, admin user INVITED, membership ACO_ADMIN, and for an operator the airport's whole current share set (**Joining shares** under organisations: the reviewer's or else the requested share for the new operator, `shares` for the others, total 100), all in one transaction; e-mail "account approved". `marketSharePct` / `shares` on an AIRPORT registration are 400. `POST /registrations/:id/reject` `{ note }`.

### surveys
- `GET /surveys` `surveys.view` → both survey types with their versions · `GET /surveys/:id` → full tree `{ survey, categories: [{ …, subcategories: [{ …, questions[] }], questions[] }] }`
- `POST /surveys/:id/versions` `surveys.manage` → new DRAFT copied from the latest · `POST /surveys/:id/publish` → PUBLISHED (immutable)
- Draft editing: `POST|PATCH|DELETE /surveys/:id/categories/:catId`, `…/subcategories/:subId`, `…/questions/:qId`, `PUT /surveys/:id/order` `{ categories: [{ id, order, subcategories: [{ id, order, questions: [{ id, order }] }] }] }`.
- `GET /surveys/:id/preview?stakeholderType=FF` → the form exactly as an assessor sees it.

### cycles
- `GET /cycles` [list] `cycles.view` (PLATFORM: all; ACO: cycles it participates in) → `{ id, code, name, type, answerMode, status, sampling, assessment, minSampleSize, participants { airports, operators }, progress { locked, invited, readyToSend, completed } }` (`invited` = invitation e-mails sent; `readyToSend` = PENDING invitations, prepared at lock and e-mailed when the assessment window opens — counted by the invitations module through the counter it registers into cycles, `registerPendingInvitationCounter`; the same in the summary of `GET /cycles/:id` and `GET /cycles/current`)
- `POST /cycles` `cycles.manage` (DRAFT) body `{ name, code, type, answerMode? (default SINGLE), tz?, initiationDate?, sampling { start, end }, assessment { start, end }, minSampleSize, reminders, participatingAirportIds, participatingAcoIds, surveyVersions? }` — when `initiationDate` is given and windows are omitted the server derives them from `settings.defaults`. `minSampleSize` is a whole number from 1 (here and on `PATCH`; 0 is 400 `VALIDATION` on `minSampleSize`).
- `GET /cycles/:id` → cycle + participants list (`cycle_participants` joined with operator + airport) + survey versions + market-share frozen flag · `PATCH /cycles/:id` (DRAFT only; PUBLISHED allows extending end dates and reminder settings, audited). `answerMode` changes on a DRAFT only: after publishing a different mode is 412 `PRECONDITION_FAILED` "The answer mode is fixed once the cycle is published" (restating the current one is accepted). Every cycle DTO (list row, detail, `GET /cycles/current`) carries `answerMode`.
- `POST /cycles/:id/publish` `cycles.publish` → validations: windows ordered, every participating airport's market shares total 100 (snapshot copied to `market_shares` with `cycleId`), surveys published; creates `cycle_participants`; e-mails ACO admins ("Commencement of assessment cycle"); status PUBLISHED (or SAMPLING_OPEN if the sampling window already started).
- `POST /cycles/:id/transition` `cycles.operate` `{ to: SAMPLING_OPEN|SAMPLING_CLOSED|ASSESSMENT_OPEN|ASSESSMENT_CLOSED|SCORED|ARCHIVED, reason }` → manual, audited override of the clock (the scheduler performs the same transitions automatically at the window instants).
- `GET /cycles/:id/participants` [list] `cycles.view` → per-ACO sampling + assessment progress · `GET /cycles/:id/monitoring` `monitoring.view` → `{ sampling { airports, operators, sampleRequired, sampleLocked, lockedOperators }, assessment { invited, readyToSend, started, completed, pending, completionRate }, byAirport: [{ airportId, iata, name, operators: [{ acoId, name, sampling, invited, readyToSend, completed }] }] }` (`readyToSend` as on the list; `pending` = invited − completed)
- `POST /cycles/:id/reminders/send` `cycles.operate` + `notifications.send`, PLATFORM scope only, `{ kind: SAMPLING|ASSESSMENT, acoId? }` → manual reminder run (otherwise scheduled) → `{ kind, sent, recipients: [{ acoId, to }] }`. SAMPLING needs the cycle SAMPLING_OPEN and its window not yet ended (a window opened early by hand counts as open); `acoId` must be a participant whose sample is not locked. Each admin is claimed once per UTC half-day (`once('cycles.manualSamplingReminder', cycle:operator:email, half-day)`): a repeat in that half-day skips the admins already mailed (`sent: 0`, `to: []`). Every operator is tried even if a delivery fails; failures then answer 412 with `details { sent, failed: [{ acoId, to }] }`, and sending again retries only them. Each attempt is audited (`sampling.reminder.sent|failed`) and in the notification history. A process crash mid-send can leave a RUNNING claim: check the notification history before clearing it, since SMTP acceptance and the database are not one transaction. The clock's own run makes one attempt per admin per scheduled reminder and never retries a failed address.

- `GET /cycles/current` `cycles.view` → the cycle(s) an ACO must act on now, with the cycle strip data `{ cycle, participant, nextDeadline { kind, at } }`.

Cycle schedule exclusion: each stored cycle reserves `[sampling.start.utc,
assessment.end.utc)` only while PUBLISHED, SAMPLING_OPEN, SAMPLING_CLOSED or
ASSESSMENT_OPEN. DRAFT, ASSESSMENT_CLOSED, SCORED and ARCHIVED are excluded from
reservations. Multiple drafts may overlap without blocking each other.
Early assessment closure releases dates immediately without modifying stored window
edges; sampling closure keeps dates reserved because assessment is pending.
Physical deletion removes a reservation. Creation, schedule/time-zone edits,
publishing, end-date extensions and reopening check the final resolved schedule, after merging
partial updates and deriving dates, excluding the edited cycle. Two intervals
conflict exactly when `other.start < candidate.end && other.end > candidate.start`;
UTC comparison follows conversion from each cycle's IANA zone. Touching boundaries
are valid. Existing window-order validation and authorization still apply.
Draft creation and edits validate selected windows against existing reservations
without acquiring a reservation themselves. Publishing and reopening atomically
recheck the final schedule; only one of concurrent overlapping draft publications
can succeed.

A conflict returns HTTP 409 `CYCLE_SCHEDULE_OVERLAP` with the validation message
"Another cycle is already scheduled during these dates", without scheduling
advice or additional notifications. The response includes
`details.conflicts: [{ id, code, name, tz, endsAt }]` containing every conflict
(`endsAt` is the assessment closing instant as an ISO UTC timestamp).
Calendar availability reuses the existing paginated `GET /cycles` summaries:
`id`, `status`, `tz`, `sampling` and `assessment` already include all needed data.
PLATFORM scheduling clients fetch all pages without filters that hide reservations,
filter reserving statuses and exclude the edited id. `/cycles/current` is scoped
to operator actions and must not be used as a global availability source.
Keep all dates visible and disable reserved days in the frontend, without
availability notices or moving the minimum date to the latest closing time.
Resolve each day's start and next day's start in the explicit calendar time zone;
compare UTC intervals using the same strict overlap inequalities, including DST.
Midnight ends are exclusive; avoid truncating UTC timestamps to calendar dates.
The shared Initiation date / Sampling window component needs no backend change.
Server validation remains authoritative for ranges and concurrent requests.

`cycles.schedule.ts` acquires a real write on the singleton `global` document in
`cycle_schedule_locks` as the first operation of each schedule transaction.
Concurrent writers conflict on that document and the MongoDB driver retries the
whole transaction with a fresh snapshot before checking again. A query alone
inside a transaction would allow concurrent overlapping inserts (write skew).
Updates read the current cycle inside that transaction before merging the patch.
All status transitions use the same lock, serializing reservation release and
reacquisition with schedule writes. `SAMPLING_CLOSED -> SAMPLING_OPEN` and
`ASSESSMENT_CLOSED -> ASSESSMENT_OPEN` recheck conflicts before any status write.
Reopening still requires a future window end and an allowed transition under the
existing permissions. A failed reopening leaves status, schedules, audit and events
unchanged; successful transitions keep the existing audit and event behavior.
Publishing checks before any writes, then writes market-share snapshots,
participants and cycle status in the same transaction. Audits, mail and events run
only after commit, outside the retried callback. Existing cycles are preserved;
there is no schedule migration or automatic rescheduling. The lock initializes
automatically. Direct database scripts that write schedules must use the same
transaction helper to preserve this invariant.

Reservation checks read the actual `cycles.status` using the shared
`RESERVING_CYCLE_STATUSES` allowlist. Neither `publishedAt` nor other historical
metadata makes a DRAFT reserve dates. All create/edit, publish and reopening
guards use this same query. `cycle_schedule_locks` contains only a transaction
serialization counter, not cycle reservations or date ranges. There is no unique
date index or separate reservation table in this implementation; do not delete
drafts or change their dates to clear a conflict.

Regression example: CSQ 2026 Q3 (`CSQ-26Q3`), DRAFT in Asia/Kolkata, with sampling
26-27 Dec 2026 and assessment 27-28 Dec 2026, must allow Q4 to save a sampling
start of 26 Dec 2026 unless an actually reserved cycle overlaps. Q3 must never
appear in conflict details, even if it carries stale publication metadata.

`npm start` runs the compiled `dist/server.js` without watching for changes.
After scheduling code changes, run `npm run build` and restart that backend
process. Rebuilding alone does not replace modules already loaded by a running
Node process. If a draft is still named in a conflict, verify the running build
and its database before attempting any data repair.


### customers (ACO scope; PLATFORM may pass `acoId`)
- `GET /customers` [list] `customers.view` (filters `type, surveyType, status, tag`) · `POST /customers` `customers.manage` · `GET /customers/:id` · `PATCH /customers/:id` · `POST /customers/:id/deactivate` · `POST /customers/:id/reactivate` · `DELETE /customers/:id` `customers.delete` (204; accepts optional `?acoId=` operator context and rejects a mismatched customer with 404; drops the customer from selections that are not locked; 412 while it is in a locked sample of a running cycle — the `customer.deleted` event, which sampling handles inside the delete transaction)
- `GET /customers/import/template` → CSV template · `POST /customers/import/validate` (multipart CSV) → `{ importId, rows, accepted, rejected, errors[], preview[] }` · `POST /customers/import/:importId/commit` → creates/updates customers (transaction).
- `GET /customers/:id/participation` → cycles the customer was sampled in and whether they submitted.
- `GET /customers/eligible?cycleId=` [list] `customers.view` (filters `surveyType, type`; `q` over name, e-mail, contact) → `[{ customer, surveyType, key }]`: the operator's eligible entries for the cycle, expanded by the sampling rule (a BOTH customer in a BOTH cycle is two rows) and paginated server-side; 404 when the cycle is not visible or the operator is not a participant.

### sampling (ACO scope)
- `GET /sampling/cycles/:cycleId` `sampling.view` → `{ participant, required, selectedCount, lockable: boolean, shortfallRule: 'SELECT_ALL'|null, eligibleCount, selection: [{ customer, surveyType, state }] }`; `participant.sampling` carries `lockedBy` / `unlockedBy` as user ids and, resolved through identity, `lockedByUser` / `unlockedByUser` as `{ id, name } | null`.
- `PUT /sampling/cycles/:cycleId/selection` `sampling.manage` `{ add: [{ customerId, surveyType }], remove: [...] }` (only while sampling is open and not locked)
- `POST /sampling/cycles/:cycleId/select-all` `sampling.manage` (allowed when eligible < required)
- `POST /sampling/cycles/:cycleId/lock` `sampling.lock` → transaction: requires selectedCount ≥ required (or eligible < required and all selected); samples → LOCKED; participant LOCKED; invitations PENDING created; audit; e-mail confirmation.
- `POST /sampling/cycles/:cycleId/unlock` `sampling.unlock` (PLATFORM only) `{ reason }` → UNLOCKED; PENDING invitations revoked; audit. Re-lock through `/lock`.
- `GET /sampling/cycles/:cycleId/audit` `sampling.view` → audit entries for this participant.

### invitations
- `GET /invitations` [list] `cycles.view` (filters `cycleId, acoId, state`) → masked e-mail, state, timestamps, remindersSent
- `POST /invitations/:id/resend` `notifications.send` → regenerates token, re-sends the link (audited)
- `POST /invitations/:id/revoke` `sampling.manage`

### public participant flow (`/public/assess`)
- One link per customer and cycle: a customer sampled for both survey types holds one invitation per type (each with its own state, assessment, counts and thank-you), but they share one link, one code and one e-mail. Sending, a reminder and a resend give the whole group one new link and one e-mail naming its open surveys ("Domestic and International"); a reminder keeps the earlier links working, a resend kills them. Revoking one survey takes it off the link.
- `GET /public/assess/:token` public → `{ state, cycle { id, name, tz, assessmentEnd }, operator { name, airport { iata, name } }, surveyType, customer { nameMasked, emailMasked, type: FF|CB }, submittedAt?, expiresAt, surveys: [{ surveyType, state, submittedAt }] }` (404 unknown; `surveys` lists the link's surveys, domestic first; `state`/`surveyType` describe the first one still open — SUBMITTED once all are, else EXPIRED after `expiresAt`; `tz` is the cycle's zone for showing `assessmentEnd`, `type` the stakeholder type the form will take). Moves SENT → OPENED.
- `POST /public/assess/:token/otp` public, rate-limited 3/10 min → `{ sent: true, devOtp? }` (`devOtp` only when `DEMO_REVEAL_OTP=true`); one code for every open survey of the link.
- `POST /public/assess/:token/verify` `{ otp }` → `{ sessionToken, expiresAt }` (HS256, 12 h, `{ inv, asg, invs, asgs, aco }`: every survey of the link it verified); 5 wrong attempts → `OTP_INVALID` until a new OTP is requested.
- The link-session routes below take `?surveyType=DOMESTIC|INTERNATIONAL` (which survey of the link; the first open one when omitted).
- With header `x-csq-link-token`: `GET /public/assess/:token/form` → `{ survey, categories → subcategories → questions }` filtered to the customer's stakeholder type; `GET …/draft` → `{ answers, sectionRemarks: [{ categoryId, remark }], lastSavedAt }` (the form's `assessment.lastSavedAt` too, so a reopened form says when it was last saved); `PATCH …/answers` `{ answers: [{ questionId, direction?, rating?, na?, comment?, followUp? }] }` (merge by question and direction; returns progress; `direction: IMPORT|EXPORT` is required on an IMPORT_EXPORT assessment and refused on a SINGLE one; `comment` is optional for every question regardless of legacy `commentMode`, trimmed, maximum 2000 characters; null or blank clears it; omission preserves it; import and export share one comment per question; conflicting explicit values in a batch are rejected); `PATCH …/remarks` `{ sectionRemarks: [{ categoryId, remark }] }` (≤ 100 entries, `remark` trimmed, ≤ 2000; merge by category, an empty remark clears that section's; 400 `VALIDATION` with `details.issues` for a category not on the form or named twice in the batch; 412 once submitted) → `{ sectionRemarks, lastSavedAt }` with every saved remark; `GET …/readiness` → `{ answered, total, missing: [questionId], missingSectionRemarks: [categoryId], complete }` (IMPORT_EXPORT: `total` = questions × 2, `missing` entries `questionId:IMPORT|EXPORT`; `missingSectionRemarks` in form order; `complete` once both are empty); the form's `assessment` carries `answerMode`; `POST …/submit` `{ anonymous? }` → SUBMITTED (locks; invitation SUBMITTED; participant stats; e-mail thank-you; `anonymous: true` hides who answered from operators and airports, see Confidentiality); 412 `PRECONDITION_FAILED` with `details { missing, missingSectionRemarks }` while either is not empty.

### assessments (signed-in)
History list, total count and CSV export share a visibility filter: SUBMITTED,
or DRAFT with an existing, non-null `lastSavedAt`. Never-saved drafts are excluded
before pagination, including when filtering by DRAFT. This does not delete records
or affect draft access or saving. Existing scope and request filters still apply.

- `GET /assessments` [list] `assessments.view` (filters `cycleId, acoId, kind, status, customerType, surveyType`) → history grid rows `{ id, cycle, operator, kind, surveyType, answerMode, customerType, assessorName, assessorEmailMasked, status, progress, startedAt, lastSavedAt, submittedAt, score }`. Default sort `-activityAt` — the date the history shows: `submittedAt` on a submitted row, `lastSavedAt` on a saved draft — mixes SUBMITTED and DRAFT rows newest first without grouping by status. `status=SUBMITTED` and `status=DRAFT` filter before pagination; the total counts the same filtered scope. Omitting `status` restores both statuses. Explicit sorting remains supported for compatibility: sorted by `submittedAt` either way the drafts stay after the submitted rows. Any sort (`activityAt, submittedAt, lastSavedAt, startedAt, status, kind, surveyType, customerType, createdAt`) retains the existing tie-breakers (`submittedAt, lastSavedAt, startedAt, _id`), without overriding requested keys, so ties never shift between pages.
- `GET /assessments/:id` → read-only return (answers with question text — the shared question `comment` mirrored on both directions — and `sectionRemarks: [{ categoryId, remark }]` in form order, sections without a remark left out); a customer's assessment needs `assessments.details` as well (403 `FORBIDDEN` without it; a self-assessment needs only `assessments.view`) — its remarks are part of those details. A customer's identity is revealed only to a caller holding `assessments.details`, and then only to a platform role or when `settings.revealAssessorIdentity` is on — otherwise `assessorName`, `assessorEmailMasked`, `customerId` and `assessor.name/email` are null and `assessor.revealed` false, in the list, the return and the CSV export alike; a self-assessment is never hidden. A customer who submitted anonymously (`anonymous: true` on the row) is named to platform roles only: never to an operator or airport, whatever the setting.
- Customer scores: without `assessments.scores` a customer's history row (and its return and CSV lines) carries `score`, `importScore` and `exportScore` null; the list still shows the row. A self-assessment's scores are always shown.
- A DRAFT has no score yet: until it is SUBMITTED its row, return and CSV lines carry `score`, `importScore` and `exportScore` null (customer or self, whatever the tasks); the answers saved so far are still listed.
- Self-assessments are not tied to a cycle: an operator starts, saves and submits one per survey type it runs (its `operations`) whenever it likes, as often as it likes, on the latest published survey version and in the answer mode of its latest cycle with that type. One draft per type is in progress at a time; every submitted one stays in the history (`cycle: null`). A cycle uses, per operator and survey type, the latest self-assessment submitted before its assessment window closed, in the cycle's answer mode, its answers keyed to the cycle's survey version by question code (a question the version dropped leaves its answer out). That one feeds the cycle's self figures, its report counts, `?cycleId=` in the history and the cycle's CSV export.
- `GET /assessments/self` `assessments.self` → `{ surveyTypes }` (the types the operator runs; both when none is recorded) · `GET /assessments/self/:surveyType` `assessments.self` → `{ surveyType, answerMode (the mode a new one would take: a cycle uses only one answered its way), draft: the one in progress (form + `answers`, `sectionRemarks`, `assessment.lastSavedAt`) | null, lastSubmitted: { id, submittedAt, answerMode } | null }` (opens nothing) · `POST /assessments/self/:surveyType` → starts one, or returns the one in progress · `PATCH …/answers` · `PATCH …/remarks` (as on the public path) · `POST …/submit` (412 as on the public path); the last three are 404 with nothing in progress. 412 for a survey type the operator does not run, or none published. A draft saved before this rule (tied to a cycle) is taken over as the one in progress.
- Import / export: history rows also carry `importScore` and `exportScore` — `score` is set on a SINGLE assessment, the pair on an IMPORT_EXPORT one, the others null (the row's `answerMode` says which). `GET /assessments/:id` on IMPORT_EXPORT lists every question twice, IMPORT then EXPORT, each answer with its `direction` (as do the draft and self-assessment answers).
- `GET /assessments/export?cycleId=` `assessments.view` → CSV (one line per question and direction; columns end `answerMode, direction, importScore, exportScore, sectionRemark` — each line carries its category's remark and the shared question `comment` on both directions). Customer lines need `assessments.details`: without it `kind=CUSTOMER` is 403 `FORBIDDEN` and an export without `kind` holds the self-assessments only (so customer remarks never leave without that task).

### scoring and reports
- `POST /scoring/cycles/:cycleId/run` `cycles.operate` → recompute all scores for the cycle (idempotent; also run automatically at ASSESSMENT_CLOSED and nightly while open for live dashboards, flagged `provisional`); the summary lists the `directions` scored.
- **Direction.** Every report below takes `direction?: IMPORT|EXPORT`, resolved per cycle: a SINGLE cycle reports `SINGLE` (the parameter is ignored), an IMPORT_EXPORT cycle the requested side, `IMPORT` when omitted. Every report response carries the resolved `direction: SINGLE|IMPORT|EXPORT`, and its `cycle` summary the cycle's `answerMode`. Reports read scores only through the scoring module's `getScores` / `getAirportScores` / `nationalTable`, each given the direction.
- `GET /reports/operator/:acoId?cycleId=` `reports.operator` (ACO: own only) → dashboard payload: `{ cycle, operator, overall { customer { mean, n }, self { mean }, rank, rankOf, suppressed? }, comparison { current, previous }, feedbackDistribution: [{ rating, label, count, pct }], categories: [{ code, name, customer, self, previous, delta, subcategories[] }], byStakeholder { FF, CB }, assessorStats { total, completed, inProgress, yetToStart, readyToSend }, assessments { total, customer, self } (SUBMITTED assessments by kind, counted live) }` (`total` = invitation e-mails sent, `readyToSend` = PENDING invitations still waiting for the assessment window; the whole funnel is the report's survey type, counted from that type's invitations — `cycle_participants.stats` sums every type the operator runs, so it is not used here). No airport ranking: the operator sees its own `rank` of `rankOf` only; the airports ranked are the national report's.
- `GET /reports/operator/:acoId/questions?cycleId=` → question-level table with comments count (counts saved comments for the selected direction)
- `GET /reports/airport/:airportId?cycleId=` `reports.airport` → weighted airport score, operators table (platform/airport only), categories
- `GET /reports/national?cycleId=&surveyType=` `reports.national` → airports ranked, operators ranked, category averages, participation `{ airports, operators, sampleLocked, invited, readyToSend, started, completed, pending, completionRate }` — all for the survey type asked: the participants that run it, and the funnel from that type's invitations
- `GET /reports/comparison?acoId=&cycleIds=a,b&direction=` `reports.operator` → side-by-side; the direction is resolved per cycle (SINGLE cycles show their SINGLE figures) and each `cycles[]` entry carries its own `direction`; the top-level `direction` is SINGLE when every cycle is SINGLE, else the side shown for the IMPORT_EXPORT ones
- `GET /reports/export?scope=&cycleId=&direction=` → CSV/XLSX; the file name ends `-import` / `-export` when the direction is not SINGLE

### notifications, audit, settings
- `GET /notifications` [list] `notifications.view` (filters `cycleId, acoId, template, status, delivery: <delivery status>|NONE`) · `POST /notifications/:id/resend` `notifications.send`
- E-mail goes through Amazon SES's SMTP endpoint (`SMTP_URL`). With `SES_CONFIGURATION_SET` every message names that configuration set and carries the tag `notificationId`, and the row keeps SES's message id. An address whose earlier e-mail BOUNCED (permanently) or COMPLAINED is not mailed again, and neither is an example address (`example.in|com|net|org` and their subdomains, which the demo data uses, or the reserved TLDs `.test`, `.example`, `.invalid`, `.localhost`): the row is SUPPRESSED with the reason, nothing is sent. Bounces count against the account with SES, so demo data must never reach it.
- `POST /notifications/ses-events` public, for Amazon SNS only (raw `text/plain` body): 404 without `SES_EVENTS_TOPIC_ARN`; 403 for another topic, a signing certificate not on `sns.<region>.amazonaws.com`, or a signature that does not verify (SignatureVersion 1 and 2). A SubscriptionConfirmation is confirmed (its SubscribeURL, on SNS only). A Notification carrying an SES event (Delivery, Bounce, Complaint, DeliveryDelay, Reject) sets the row's `delivery` — found by the tag, else the SES message id; a weaker report never replaces a stronger one (COMPLAINED > BOUNCED = REJECTED > DELIVERED = SOFT_BOUNCED > DELAYED). → `{ outcome: confirmed|recorded|ignored }`.
- In-app bell (any signed-in user, own alerts only, in the active organisation or for any): `GET /notifications/inbox` → `{ items: [{ id, kind, title, link, read, createdAt }] (newest 30), unread }` · `POST /notifications/inbox/:id/read` (404 for another user's) · `POST /notifications/inbox/read-all`; both answer the inbox. Alerts mirror e-mails to a signed-in user (cycle published / sampling reminder / sampling closed / sample locked or unlocked → `/sampling?cycleId=`, registration to review → `/registrations/:id`), written whether or not the e-mail arrives; account set-up mails are not mirrored. A cycle turning SCORED alerts every active member of each participating operator (`/dashboard?cycleId=`), with no e-mail.
- `GET /audit` [list] `audit.view` (filters `entity, entityId, orgId, actor, from, to`)
- `GET /settings` `settings.view` · `PATCH /settings` `settings.manage`
- `GET /health` public `{ status, mongo, scheduler, version }`

## 7. Flows and rules

- **Onboarding.** Link (14 d) → form → `registrations` SUBMITTED → ACFI reviews
  (sees the airport's current shares and its active operators) → approve
  creates the organisation, the admin user and sends credentials/set-password.
  Market shares at an airport must total 100 before a cycle that includes it
  can be published, so adding an operator never breaks the total: the approval
  (like `POST /operators`) takes the new operator's share together with the
  rebalanced shares of the operators already there and is refused unless the
  set totals 100 (a first operator holds 100). The approval screen edits that
  set with a live total. An airport with no active operator totals 0 and
  refuses a publish; the cycle builder does not offer it.
- **Cycle clock** (scheduler, every minute, in the cycle's tz): `sampling.start`
  → SAMPLING_OPEN (e-mail ACO admins); `sampling.end` → SAMPLING_CLOSED
  (operators not locked are listed for ACFI; ACFI may extend); `assessment.start`
  00:00 → ASSESSMENT_OPEN: every PENDING invitation of LOCKED participants gets
  a token and the invitation e-mail (until then they count as `readyToSend`,
  not `invited`); `assessment.end` → ASSESSMENT_CLOSED →
  scoring run → SCORED. Reminders: sampling reminders to unlocked ACO admins
  every `everyDays` up to `count`; assessment reminders to invitations not
  SUBMITTED, same rule; reminders stop on lock / submit.
- **Sampling.** Eligible customers = ACTIVE, surveyType matches the cycle type
  (BOTH matches either; a BOTH customer in a BOTH cycle yields two samples, one
  per survey type). Counter `selected / required`. Lock refused below the
  minimum unless eligible < required and everything eligible is selected.
  Lock is a transaction. Unlock is ACFI-only, reasoned and audited.
- **Participant e-mails** name the cycle and the survey ("CSQ 2026 H2 ·
  Domestic survey: please rate X"; the reminder, the thank-you and the OTP
  e-mail the same way), because a customer marked BOTH in a BOTH cycle has
  one invitation per survey.
- **Participant link.** Token: 32 random bytes, base64url, stored hashed. OTP:
  6 digits, 10 min, 5 attempts, resend after 30 s, 3 per 10 min. Session JWT
  12 h. Link expires at `assessment.end`; after that the page shows "closed".
  One invitation ⇒ one assessment; submitted answers are read-only.
- **Form rules.** Every active question must be answered (rating or NA);
  follow-up options apply only on Fair/Poor. Comments are optional on every
  question in customer and self-assessments, regardless of legacy
  `commentMode` (REQUIRED, REQUIRED_ON_LOW, OPTIONAL or NONE). Comments are
  trimmed and limited to 2000 characters after trimming. Null or blank
  clears a saved comment; omission preserves it. Conflicting explicit comments for one question in a batch are rejected.
  On IMPORT_EXPORT assessments, each question is answered for IMPORT and
  EXPORT, with one shared comment per question, so total = questions times 2.
  Readiness and submit check answers and section remarks. Empty question
  comments never block saving or submission. Progress = answered / total.
  Autosave is a merge PATCH by question and direction; the client may batch.
- **Section remarks.** Every section of the form (a category, with its
  subcategories) takes one free-text remark of up to 2000 characters, saved
  apart from the answers (`PATCH …/remarks`, a merge by category; an empty
  remark clears it). One remark per section whatever the answer mode — an
  IMPORT_EXPORT section still has one. Submit is refused (412,
  `details.missingSectionRemarks`) until every section of the form has a
  non-empty remark; readiness reports the same list. Remarks are read-only
  once submitted, do not count towards progress, are not scored and, like
  answers, are not audited.
- **Scoring.** Rating values 1–5 (Poor=1 … Excellent=5). NA excluded:
  mean over non-NA ratings. Question score = mean over SUBMITTED CUSTOMER
  assessments. Subcategory = (weighted) mean of its questions; category =
  (weighted) mean of its subcategories/questions; overall = (weighted) mean of
  categories (`weightPct` when `weightingMode: WEIGHTED`, else equal). A level
  is `suppressed` when `n < settings.scoring.minResponses`. SELF is computed
  separately (from the self-assessment the cycle uses, above) and never
  enters customer figures or rankings. `byType` splits
  FF / CB. Ranks: dense ranking on the overall customer mean (2 dp) among
  operators in the cycle with a non-suppressed score (`rankOf` = that count).
  Airport score = Σ operator mean × sharePct over operators with a score,
  normalised by the covered share (`coveredSharePct`); `marketShareApplied` is
  false when no snapshot exists (equal weights). Previous-cycle values and
  deltas come from the most recent SCORED cycle of the same type.
  **Directions.** A SINGLE cycle is scored once (`direction: SINGLE`); an
  IMPORT_EXPORT cycle twice, IMPORT and EXPORT, each from that side's answers,
  with its own ranks, airport roll-ups and national table. Assessments
  answered in the other mode are left out; a re-run drops the rows of a
  direction the cycle's mode no longer produces. Previous-cycle values compare
  like with like: IMPORT with the previous cycle's IMPORT, none when that
  cycle has no rows in the direction.
- **Confidentiality.** An ACO reads only its own operator report, which
  carries its own rank among the operators and no airport ranking (the
  national report, `reports.national`, is ACFI's); never another operator's
  figures. Platform roles see everything. Individual customer assessments are
  further guarded by two tasks beyond `assessments.view`:
  `assessments.scores` (each customer assessment's own score in the history)
  and `assessments.details` (opening its answers, the customer rows of the
  CSV export, and — with a platform role or `settings.revealAssessorIdentity`
  — who answered). Only SUPER_ADMIN and ACFI_ANALYST hold them by default.
  Without them the history still lists every customer assessment in scope,
  anonymous and unscored. The operator's own self-assessments are never
  restricted by either task.
- **Audit** actions: `registration.submitted/approved/rejected`,
  `operator.created/updated/deactivated`, `marketshare.updated`,
  `survey.published`, `cycle.created/updated/published/transitioned`,
  `customer.created/updated/deactivated/imported/deleted/restored`, `sample.selection.changed`,
  `sample.locked/unlocked`, `invitation.sent/resent/revoked`,
  `assessment.submitted`, `scoring.run`, `roles.matrix.saved`,
  `user.created/updated`, `settings.updated`, `notification.resent`.

## 8. Environment

```
NODE_ENV PORT MONGO_URI LOG_LEVEL
KEYCLOAK_ISSUER KEYCLOAK_JWKS_URI KEYCLOAK_AUDIENCE
KEYCLOAK_ADMIN_URL? KEYCLOAK_ADMIN_CLIENT_ID? KEYCLOAK_ADMIN_CLIENT_SECRET?   (optional user provisioning)
CORS_ORIGINS PUBLIC_WEB_URL
LINK_SESSION_SECRET (≥32 chars)
SMTP_URL? MAIL_FROM            (no SMTP_URL ⇒ e-mails are written to the notifications log only; Amazon SES: smtps://<SMTP user>:<SMTP password>@email-smtp.<region>.amazonaws.com:465)
SES_CONFIGURATION_SET?         (SES configuration set that publishes delivery events)
SES_EVENTS_TOPIC_ARN?          (the SNS topic of those events; enables POST /notifications/ses-events)
DEMO_REVEAL_OTP=false
SCHEDULER_ENABLED=true
```


Shared question comments: `migrateSharedComments()` runs at server boot before
requests, and during demo/test setup. It handles CUSTOMER and SELF drafts and
submitted assessments. Original non-null notes are retained verbatim in internal
`legacyDirectionalComments`; distinct notes become labeled, combined shared text
without truncation. Identical notes are deduplicated. Migration is idempotent
(`sharedCommentsVersion: 1`) and preserves status and historical timestamps.
Legacy combined text may exceed 2,000 characters; the 2,000-character limit applies
to new comment input. Reads and CSV repeat the shared value per direction.
