# CLAUDE.md

## Branch & merge rules

- Work on a feature branch cut from the latest `origin/main`; never push to `main` directly.
- Land changes through a PR to `main`, merged only when CI is green on **unit, build and integration**.
- Number a new migration above `origin/main`'s latest, and re-check that numbering right before
  merge (rebase if main moved); never edit a migration already applied in production.
- Never stash, reset, or discard work you didn't create.
- Never stage the sensitive untracked files (the WhatsApp QA reports, `docs/prompts/`, the gallery
  prompt); stage paths explicitly, never `git add -A`.
- Tests and local dev never send real email — stub and record only.
- Production SQL handed to the operator is read-only (SELECT only; no writes, no secrets).
