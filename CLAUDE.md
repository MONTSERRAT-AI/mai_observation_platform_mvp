# CLAUDE.md

## Branch & merge rules

**Follow [RELEASE.md](RELEASE.md)**: every change goes feature branch → PR to `staging` →
deployed and tested on staging → PR `staging` → `main` approved by the OTHER developer → production.

- Work on a feature branch cut from the latest `origin/staging`; never push to `staging` or `main` directly.
- PRs to `staging` merge only when CI is green on **unit, build and integration**. A PR
  `staging` → `main` also needs an approving review from the other developer. Never skip it, even
  for hotfixes.
- Number a new migration above the latest on both `origin/staging` and `origin/main`, and re-check
  that numbering right before merge (rebase if a branch moved); never edit a migration already
  applied in production.
- Staging holds a sanitized copy of real data: never weaken the kill switch (`src/egress.ts`), never
  copy production integration secrets into staging, and never add a production host to
  `STAGING_EGRESS_ALLOW`.
- End every session by stating which environment it deployed to: `production`, `staging` or `none`.
- Never stash, reset, or discard work you didn't create.
- Never stage the sensitive untracked files (the WhatsApp QA reports, `docs/prompts/`, the gallery
  prompt); stage paths explicitly, never `git add -A`.
- Tests and local dev never send real email — stub and record only.
- Production SQL handed to the operator is read-only (SELECT only; no writes, no secrets).
