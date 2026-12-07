# Read-only checks for the SaaS refactor

Queries used to verify the pieces of `docs/saas/saas-plan-maestro.md` against staging or
production. They only read: each file runs inside `BEGIN READ ONLY … ROLLBACK`, and the runner
also opens the session with `default_transaction_read_only=on`.

| File | Piece | What it answers |
|---|---|---|
| `owner-equality-check.sql` | 2.1 | Does the conversation-owner resolver (`src/conversations/owner.ts`) give the same client as the old rules, for every reader family? |
| `owner-column-check.sql` | 2.2 | Do the owner columns on `conversations` (`client_id`, `channel_account_id`, `site_id`) agree with the old rule and with the resolver? |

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

## Privacy

The output is counts plus, only when something differs, conversation ids. It never prints names,
phones, message text or identities. Do not add a query that does.
