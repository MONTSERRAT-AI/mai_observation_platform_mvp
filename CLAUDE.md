# CLAUDE.md

## Branch & merge rules

**Follow [RELEASE.md](RELEASE.md).** It decides where a change goes and how it ships: straight to
`main` by default; through `staging` only when the operator or Santiago says so (never decide that
yourself); staging → `main` only on «pásalo a producción», with Santiago's approval.

- Never push to `main` or `staging` directly. Land every change through a PR merged only when CI is
  green on **unit, build and integration**.
- After any direct merge to `main`, merge `main` into `staging` (RELEASE.md).
- Migrations always wait for the operator's OK, in either lane. Number a new migration above the
  latest on both `origin/main` and `origin/staging`, and re-check that numbering right before merge
  (rebase if a branch moved). Never edit a migration already applied in production.
- End every session by saying where it deployed: `production`, `staging`, or `none`.
- Never stash, reset, or discard work you didn't create.
- Never stage the sensitive untracked files (the WhatsApp QA reports, `docs/prompts/`, the gallery
  prompt); stage paths explicitly, never `git add -A`.
- Tests and local dev never send real email — stub and record only.
- Production SQL handed to the operator is read-only (SELECT only; no writes, no secrets).
