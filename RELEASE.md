# Release flow

There are two lanes. **By default a change goes straight to `main`.** It goes through staging only
when the operator (or Santiago) says so. Every session, human or AI, follows this file.

## Environments

| | production | staging |
| --- | --- | --- |
| Git branch Railway deploys | `main` | `staging` |
| URL | https://app.montserratai.com.co | https://web-service-staging-2462ccf2.up.railway.app |
| Data | real | a sanitized copy of production; outbound traffic blocked (`MAI_ENV=staging`) |

## Who picks the lane

- **Default: the direct lane.** Changes go straight to `main` on green CI.
- **The staging lane is used only when the operator or Santiago says the change goes to staging.**
  Only they decide that. Never decide it yourself.

## Direct lane (default)

1. Branch from the latest `origin/main`.
2. Open a PR to `main`. Merge it (merge commit) once CI is green on **unit, build and integration**.
3. Verify the production deploy with the Railway CLI: Web service + Worker SUCCESS on the merge
   commit, the pre-deploy log, and no errors in the web logs since the deploy.
4. **Merge `main` into `staging`** so the two don't drift (see below).

## Staging lane (only when the operator or Santiago says so)

1. Branch from the latest `origin/staging`.
2. Open a PR to `staging`. Merge it on green CI, within the limits of «What needs the operator's OK» below.
3. Verify the staging deploy with the Railway CLI (`-e staging`).
4. Give the operator the staging URL and exactly what to look at.
5. Fixes go to staging again, the same way.
6. **Only when the operator says «pásalo a producción»:**
   1. Moving staging → `main` ships **everything** currently in staging. Before opening that PR,
      list every change in staging that isn't in `main` yet
      (`git log --oneline --first-parent origin/main..origin/staging`, one line per merged PR)
      so the operator can confirm.
   2. If he wants only one change, promote just that one: branch from `origin/main`, bring over
      only that change's commits, and open the PR to `main` from that branch.
   3. Open the PR `staging` → `main` (or the single-change PR). **The operator is the only
      approver: nothing reaches `main` without the operator's explicit OK in chat.** Then merge
      (merge commit, `--match-head-commit`) and verify production as in the direct lane.

## Merging `main` into `staging`

After any direct merge to `main` (a single-change promotion counts):

```
git fetch origin
git switch -c sync/main-into-staging origin/staging
git merge origin/main        # on a conflict in RELEASE.md / CLAUDE.md, keep main's version
```

Then open a PR to `staging` and merge it on green CI.

## What needs the operator's OK (confirmed by the operator, 2026-12-10; CI configuration added 2026-12-11)

- **Only tests, documentation or CI configuration:** a PR that touches nothing but tests (`test/`,
  including fixtures and snapshots), documentation (`docs/`, `*.md`) or CI configuration (see
  below) may be merged into `staging` on green CI (unit, build and integration), with a merge
  commit and `--match-head-commit`, **without asking first**. Tell the operator right after: the
  PR, what changed, and the staging commit.
- **What counts as CI configuration:** the files under `.github/` (workflows) and the CI-only
  test-run scripts in `package.json` (the `test:*:ci` entries), e.g. test concurrency or memory
  limits. It does **not** include dependencies, the build/start scripts, Railway or deploy
  settings, or secrets.
- **CI changes that weaken the gate still need the OK:** removing, skipping or making optional a
  check (unit, build or integration) or any tests, `continue-on-error`, or changing when CI runs
  on PRs to `staging`/`main`. Green CI is what allows the merges above, so lowering it is not
  "configuration".
- **Everything else needs the operator's OK before merging:** any code change (`src/`, `web/`,
  `scripts/`, other configuration, dependencies), any migration, and any promotion to
  production. CI being green is never enough on its own.
- **The rule files are not "documentation" here:** a change to `RELEASE.md`, `CLAUDE.md` or
  `AGENTS.md` also needs the operator's OK, so no session can widen its own permissions.

## Always

- **Migrations always wait for the operator's OK, in either lane.** Number a new migration above
  the latest on both `origin/main` and `origin/staging`. Never edit a migration that has already
  run in production.
- **Every session ends by saying where it deployed:** `production`, `staging`, or `none`.
