# Read-only checks for the SaaS refactor

Queries used to verify the pieces of `docs/saas/saas-plan-maestro.md` against staging or
production. They only read: each file runs inside `BEGIN READ ONLY … ROLLBACK`, and the runner
also opens the session with `default_transaction_read_only=on`.

| File | Piece | What it answers |
|---|---|---|
| `owner-equality-check.sql` | 2.1 | Does the conversation-owner resolver (`src/conversations/owner.ts`) give the same client as the old rules, for every reader family? |
| `owner-column-check.sql` | 2.2 | Do the owner columns on `conversations` (`client_id`, `channel_account_id`, `site_id`) agree with the old rule and with the resolver? |
| `assistant-mode-check.sql` | 2.6 | How many clients are on n8n / shadow / mai, and how many switch changes were applied or refused. Counts only. Until piece 3.4, production must show `not_on_n8n = 0`. Run with `run-check.sh <env> assistant-mode`. |
| `n8n-mode-checks.mjs` | 2.6, 3.4-0 | Not SQL: reads a local n8n export (read-only) and prints the four «who is answering?» conditions of Gallery's workflow, plus every WhatsApp send with the checks on its paths and, for a send that skips them, its real gates (3.4-0: the reminder «Confirmo» reply, sent only when `/confirm` answers 200). `--compare` exits 1 if they differ from `test/fixtures/n8nModeChecks.json` (the bridge tests and `test/unit/n8nSendPaths.test.ts` replay that fixture); `--write` refreshes it. Source today: the operator's export «Gallery - Visto y escribiendo (21) + botones recordatorio», kept outside the repo. |
| `test-message-cleanup-check.sql` | 2.5 | Before/after of the 2026-12-07 test-message cleanup (below): 2 / 1 / 1 before, 0 / 0 / 1 after. Run with `run-check.sh <env> test-message-cleanup`. |
| `meta-wizard-cleanup-check.sql` | — | Before/after of the cleanup of the 2 «Canales» wizard accounts (below): 2 / 2 and 0 references before; 0 / 0 after, `other_*` unchanged. Run with `run-check.sh <env> meta-wizard-cleanup`. |
| `c1-dashboard-parity-check.sql` | `npx tsx src/scripts/c1DashboardParitySql.ts` | saas-C1: the value dashboard's conversation queries (Q3, Q2d) for every client, with the rule before saas-C1 vs today's (which also counts the business's own native account), over all time and the last 30 days. Expect 0 native conversations and `identicas = t` on every row. Run with `run-check.sh <env> c1-dashboard-parity`. |
| `coex-test-cleanup-check.sql` | `npx tsx src/scripts/coexTestCleanupSql.ts` | saas-ES 3: before/after of the staging cleanup of one coexistence test line (below). Generated from the cleanup module, so it cannot drift from what it deletes. Guards found = expected before; `line_rows` = 0 everywhere after. Run with `run-check.sh staging coex-test-cleanup client=<uuid> account=<uuid>`. |

Both files are generated from the live resolver by `src/scripts/ownerEqualitySql.ts`, so they
cannot drift from it. `test/unit/saasVerificationSql.test.ts` fails if a committed file no longer
matches the generator. After changing the resolver, regenerate them:

```
npx tsx src/scripts/ownerEqualitySql.ts           > scripts/saas/owner-equality-check.sql
npx tsx src/scripts/ownerEqualitySql.ts --columns > scripts/saas/owner-column-check.sql
```

## How to run

From a checkout linked to the Railway project (`railway link`), with the Railway CLI logged in:

```
scripts/saas/run-check.sh staging    owner-equality
scripts/saas/run-check.sh staging    owner-columns
scripts/saas/run-check.sh production owner-equality
scripts/saas/run-check.sh production owner-columns
```

The runner reads `DATABASE_PUBLIC_URL` of the `Postgres` service for that environment, adds
`sslmode=require` and the read-only option, and never prints the URL. To use another URL, set
`READONLY_DATABASE_URL` instead. It prefers a PG 18 client (`brew install postgresql@18`).

Without the runner, the same thing by hand:

```
psql "$URL?sslmode=require&options=-c%20default_transaction_read_only%3Don" -X -f scripts/saas/owner-equality-check.sql
```

## What a good result looks like

The first line printed is `default_transaction_read_only = on`.

**owner-equality** (2.1):
1. One row per reader family (`inbox`, `canonical`, `any-row`, `value dashboard`,
   `machine /context`) with `different = 0`. `total` is the number of conversations.
2. How the resolver resolved them (`workflow`, `native`, `unresolved`; ambiguous or not).
3. The differing conversations: **no rows**. If there are any, it lists conversation ids only.

**owner-columns** (2.2):
1. `filled_differs_old_rule = 0`, `resolver_disagreements = 0` and `channel_account_differs = 0`.
   `empty` counts conversations whose columns are not filled yet.
2. The same split by how the resolver resolves them.
3. Filled columns that differ from the old rule: **no rows** (ids only, at most 50).

Last known results: production 856/856 equal in all five families and 856/856 columns agree
(2026-12-04, after the 2.2 backfill); staging 609/609.

## `agent-profile-golden.sh` — 3.3: Gallery v1 reproduces today's prompt

```
scripts/saas/agent-profile-golden.sh production            # every turn since the prompt last changed
scripts/saas/agent-profile-golden.sh production --limit 200
```

For each of Gallery's bot turns stored in `executions` (n8n keeps the rendered prompt it sent to the
model), it assembles the prompt with «Gallery v1» (src/agentProfile) and the business data of that
turn, undoes the decided differences (src/agentProfile/decisionDiffs.ts) and compares character by
character. A good result: `identical_both` = `sample`, `unexplained_system_by_section` empty,
`unexplained_user` = 0, and each decided difference counted once per turn.

Last known result: production 1,800 / 1,800 identical (2026-11-05 18:58 UTC to 2026-12-10), the four
decided differences in every turn, nothing unexplained. Earlier turns used older versions of the
prompt and are outside the sample by design (`--since`).

3.4-0 — the reminder's buttons (since 2026-12-07). On a button turn the agent's current message is
recomputed by MAI (`buttonAgentTurn`, src/agentProfile/reminderButton.ts) from what MAI's routes
answered in that run, instead of being read from n8n. The `buttons` block counts it against n8n's
«Contexto del botón», plus the fixed «Confirmo» reply (`confirmationReply` against «Texto de
confirmación») on runs with no model call. Last known result (2026-12-10): 1,843 / 1,843 prompts;
buttons 7 / 7 agent turns, 7 / 7 Inbox texts, 16 / 16 replies.

## Privacy

The output is counts plus, only when something differs, conversation ids. It never prints names,
phones, message text or identities. Do not add a query that does.

---

# Scripts that WRITE (each one needs the operator's explicit OK before it runs)

## `test-number-override.sh` — stop point D (2.5): MAI's test number → staging entry

Sets, checks or removes Meta's **per-number** webhook override for MAI's TEST number
`1079483095237963` only, pointing it at the staging entry (design `saas-1` §5.2 and §5.5). Logic in
`src/saas/testNumberOverride.ts`, tests in `test/unit/saasTestNumberOverride.test.ts`.

```
scripts/saas/test-number-override.sh            # check: GET only (the default)
scripts/saas/test-number-override.sh --apply    # one POST /1079483095237963 → staging entry
scripts/saas/test-number-override.sh --remove   # one POST /1079483095237963 with an empty URL
```

> **The token does not protect Gallery.** MAI's system-user token reaches **every WhatsApp account
> shared with the app**, Gallery's included (checked 2026-12-07: it reads Gallery's number). So the
> protection is in the script: the number it writes is a **constant** (never an argument); it refuses
> unless it runs with the staging env and the staging connection is that number; and it reads Gallery's
> numbers and the app subscription **before and after** and fails if anything but the test number
> changed. It never writes `/{app}/subscriptions` or `/{waba}/subscribed_apps`. Do not add an argument
> that picks the number.

It runs under `railway run` with the staging web env, so the token, the app secret and the verify
token stay in memory. The database is read over a read-only session. **Since 2.7 the database follows
Meta:** after an `--apply` or `--remove` that Meta confirms (the after-read shows the expected state),
ONE statement records the route on the fixed test connection — `webhook_route = 'phone_override'` and
`webhook_override_set_at = now()` on apply, `'app'` and NULL on remove — naming the fixed connection id
AND the fixed number; any row count other than 1 is rolled back and the script exits 1. The entry
watcher compares Meta with that record. `check` also prints whether the database agrees with Meta.
Tests: `test/unit/saasTestNumberOverride.test.ts` and `test/integration/testNumberRoute.test.ts`.
Output: HTTP codes, booleans and URL kinds (`staging`, `production`, `n8n`, `none`).

A good `--apply`: `verify {"testNumberOverride":"staging","asExpected":true,"othersUntouched":true}`.
While the override is on, messages to the test number reach staging only (nothing replies there
until 2.6) and no longer reach Gallery's n8n workflow. Template and account notices keep going to the
app URL (Meta's rule).

## `npm run saas:test-message-cleanup` — 2.5: the 2026-12-07 test message in Gallery's data

The 2.4 text test went to MAI's test number, which Gallery's n8n workflow also serves, and n8n
registered it in Gallery's threads. This removes exactly what it left: **2 messages, 1 contact
identity, and the conversation's last activity** (recomputed from what remains). Dry-run by default;
`--apply` is one transaction that refuses unless it finds exactly 2 / 1 / 1, nothing else arrived in
the test window and nothing points at those messages. It never touches n8n's `executions` mirror or
the contact itself. Logic in `src/saas/testMessageCleanup.ts`; tests in
`test/integration/saasTestMessageCleanup.test.ts` and `test/unit/saasTestMessageCleanup.test.ts`.

```
scripts/saas/run-check.sh production test-message-cleanup               # SELECT before
DATABASE_URL=<prod public URL>?sslmode=no-verify npm run saas:test-message-cleanup              # dry-run
DATABASE_URL=<prod public URL>?sslmode=no-verify npm run saas:test-message-cleanup -- --apply   # after OK
scripts/saas/run-check.sh production test-message-cleanup               # SELECT after
```

## `npm run saas:meta-wizard-cleanup` — the 2 accounts left by the archived «Canales» wizard

On 2026-11-19/20 the Inbox «Canales» wizard (removed in ux-1) created one WhatsApp account for Demos
and one for Gallery, each with one «in progress» wizard row. Neither was ever authorized with Meta
(no phone-number id, WABA, token or verification) and nothing reads them (every 2.4 reader filters
`origin IS NOT NULL`). This removes exactly **2 wizard rows and 2 accounts**. Dry-run by default;
`--apply` is one transaction that refuses unless both accounts and both wizard rows still look
exactly as on 2026-12-09, the accounts have no other wizard row, no open alert names them, and no
row in any other table points at them (`REFERENCES` in the module; the integration test fails if a
new table can point at an account and is not listed). Logic in `src/saas/metaWizardCleanup.ts`;
tests in `test/integration/saasMetaWizardCleanup.test.ts` and `test/unit/saasMetaWizardCleanup.test.ts`.

```
scripts/saas/run-check.sh production meta-wizard-cleanup               # SELECT before
DATABASE_URL=<prod public URL>?sslmode=no-verify npm run saas:meta-wizard-cleanup              # dry-run
DATABASE_URL=<prod public URL>?sslmode=no-verify npm run saas:meta-wizard-cleanup -- --apply   # after OK
scripts/saas/run-check.sh production meta-wizard-cleanup               # SELECT after
```

## `npm run saas:coex-test-cleanup` — delete one coexistence test line from STAGING

The staging test of «Conectar el WhatsApp Business que ya uso» (docs/saas/saas-es-coexistencia.md §5)
connects a real WhatsApp Business app number to a throwaway staging client, and the history import,
echoes, live messages and contact sync copy real people's chats and address book into staging. After
the test (step 10, the disconnection) this deletes everything that line brought in — messages,
conversations, contacts and what hangs off them, raw Meta events, history/contact sync rows,
connection logs, signup sessions, watcher rows, alerts, pacer rows and the connection — and keeps the
client and its Dueño, empty. The table list is `STEPS` in `src/saas/coexTestCleanup.ts`.

Dry-run by default. `--apply` is one transaction that refuses unless `MAI_ENV=staging` (and not a
Railway production environment), the account is a coexistence connection of exactly that client, the
client has no other connection, every conversation and contact of the client comes from the line, and
there are no appointments, payments, meetings, reminder taps or native-assistant rows. Each delete must
remove exactly the rows counted, every table's other rows must be untouched, or it rolls back. Counts
only in the output. Tests: `test/integration/saasCoexTestCleanup.test.ts` (after `--apply` EVERY table
of the database is back to its count before the line; another client's line is untouched; each refusal
changes nothing; a table that can point at the line's rows and is not listed fails the test) and
`test/unit/saasCoexTestCleanup.test.ts`.

```
scripts/saas/run-check.sh staging coex-test-cleanup client=<uuid> account=<uuid>        # SELECT before
STG="$(railway variables -s Postgres -e staging --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).DATABASE_PUBLIC_URL')"
DATABASE_URL="$STG?sslmode=no-verify" MAI_ENV=staging npm run saas:coex-test-cleanup -- --client <uuid> --account <uuid>            # dry-run
DATABASE_URL="$STG?sslmode=no-verify" MAI_ENV=staging npm run saas:coex-test-cleanup -- --client <uuid> --account <uuid> --apply    # after OK
scripts/saas/run-check.sh staging coex-test-cleanup client=<uuid> account=<uuid>        # SELECT after
```
