# Release flow (staging → production)

Two developers ship to the same product. **Nothing reaches production without being deployed to
staging first, tested there, and approved by the OTHER developer.** Every session, human or AI,
follows this file.

## Environments

| | production | staging |
| --- | --- | --- |
| Git branch Railway deploys | `main` | `staging` |
| Railway environment | `production` | `staging` (same project, its own Postgres) |
| URL | https://app.montserratai.com.co | https://web-service-staging-b047.up.railway.app |
| Data | real | a **sanitized copy** of production (`npm run staging:refresh`) |
| Egress | normal | **blocked** by the kill switch (`MAI_ENV=staging`, `src/egress.ts`) |

Both environments run the same pre-deploy command (`npm run migrate:prod up`) on `web` and
`worker`, so **every migration runs on staging's copy of real data first**.

## The path of every change

1. **Branch** from the latest `origin/staging`: `git fetch origin && git switch -c feature/x origin/staging`.
2. **PR → `staging`.** CI must be green on **unit, build and integration**. The author may merge
   it (merge commit) once CI is green.
3. **Railway deploys staging.** Check it with the CLI:
   `railway service status -e staging` (Web service + Worker = SUCCESS on the merge commit) and the
   pre-deploy log (`Migrations complete!` / `No migrations to run!`).
4. **Test in staging** with the copied data. For anything data-sensitive (a migration that moves
   data, a backfill, agenda/payments/pipeline logic, imports), run `npm run staging:refresh` first
   so you test against today's data.
5. **Release: PR `staging` → `main`.** Title `release: <what>`, listing the PRs it carries and what
   was verified in staging. It needs an **approving review from the OTHER developer** plus green
   CI. Merge with a **merge commit** (never squash or rebase: staging and main must not diverge).
6. **Railway deploys production.** Verify with the CLI: `railway service status -e production`
   (both services SUCCESS on the merge commit), worker pre-deploy log, and no errors in
   `railway logs -s "Web service" -e production` since the deploy.

**Hotfixes:** same path, done quickly. Branch from `origin/staging`, PR to staging, check it on
staging, then PR staging→main with the other developer's review. **Never skip the review**, and
never push to `main` directly.

**Migrations:** number a new migration above the latest on BOTH `origin/staging` and
`origin/main`, and re-check right before merging. Never edit a migration that has already run in
production.

**Every session ends by stating which environment it deployed to:** `production`, `staging`, or
`none`.

## Staging rules (non-negotiable)

Staging holds a copy of real customers' data. It must never reach a real customer or a real
external system. Two independent layers, and either one alone is enough:

1. **Kill switch in code** (`src/egress.ts`). With `MAI_ENV=staging`, or any Railway environment
   other than `production`, every outbound call is blocked before it reaches the network:
   outbound webhooks, handoff replies, email, the n8n API, OpenAI admin, Meta sends, R2 writes,
   and a global `fetch` guard as a backstop. Blocked deliveries and handoff messages are
   recorded with «Bloqueado: entorno de pruebas», so flows can still be tested end to end inside
   MAI. Every page shows the banner «Entorno de pruebas — los datos son una copia; nada sale de
   aquí».
   - To reach a **test** receiver on purpose (for example a separate n8n test workflow), add its
     exact hostname to `STAGING_EGRESS_ALLOW` on the staging service. It is empty by default.
     Never add a production host.
2. **Sanitized data** (`npm run staging:refresh`, `src/staging/sanitize.ts`):
   - destinations are paused and point at `https://staging.invalid/…`, and all triggers are off;
   - handoff URLs are invalid, and every encrypted secret is replaced with a value that works
     nowhere;
   - machine keys are revoked, so the production bot cannot authenticate against staging;
   - sessions and tokens are deleted;
   - customer and staff phones and emails are masked (country code and last 2 digits kept);
   - app users keep their login and password.

Never put production integration secrets into staging variables (Resend, R2 write keys, Meta,
OpenAI). Staging has its own `ENCRYPTION_KEY` and `BETTER_AUTH_SECRET`.

## Refreshing staging data

`npm run staging:refresh` (add `-- --yes` to skip the prompt). Run it **on demand**: before testing
anything data-sensitive, and whenever staging has drifted far from production. It **wipes**
everything created in staging since the last refresh.

What it needs:
- the Railway CLI, logged in and linked to the project;
- `pg_dump`/`pg_restore` at production's major version (PG 18). `brew install postgresql@18`
  is picked up automatically, or set `PG_BIN`.

It refuses to run (fails closed) unless source and target are different Railway environments,
volumes, endpoints, credentials and Postgres clusters, and staging's web and worker run with
`MAI_ENV=staging` on the staging DB with their own `ENCRYPTION_KEY`. It dumps production
read-only, restores into a scratch DB, sanitizes in one transaction, swaps the copy in, redeploys
staging (so pending migrations run), and prints row counts against production plus a checklist.

Google sign-in works on staging only once the staging redirect URI is registered in the Google
OAuth client (`https://web-service-staging-b047.up.railway.app/api/auth/callback/google`).
Password sign-in always works.
