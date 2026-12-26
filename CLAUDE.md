# CLAUDE.md

## Always read first

Before doing anything in this repo, read the full build spec:

@pimp-my-tshirt-shop-backend-prompt.md

Then read @PROGRESS.md to see which features are finished and which one is next.

## How we work

- **One feature at a time.** Build only the current feature from section 7 of the spec, in build order. Never start work from a later feature.
- Follow the per-feature loop in section 9 of the spec: Plan (wait for OK) → Build → Test → **Review** → Postman → Report → Stop.
- **Review (after every feature, before Postman and the report):** read through all code changed in the feature and check for:
  - **Bugs:** wrong logic, missed edge cases, race conditions, missing `{ session }` inside transactions, unchecked input, missing or wrong access guards, anything that breaks the rules in section 4 of the spec (money, stock, payments, security).
  - **Repeated code:** logic copied in more than one place (in this feature or against earlier features). Move it into a shared helper in `src/lib/` or `src/shared/`, or reuse the one that already exists.
  - Fix what you find, add a test for every bug fixed, then rerun lint, typecheck and all tests. In the report, list what the review found and fixed (or say it found nothing).
- **Wait for "confirmed".** After the report, stop while the user tests in Postman. Do not move on, and do not commit, until the user writes **"confirmed"**.
- If the user reports a problem, fix it, add a test for it, and report again.

## Git and GitHub

- Repo: `Imara-Hub/pimp-my-t-shirt-be`. `develop` is the default branch. `main` only receives merges from `develop` (releases); never commit or open feature PRs against `main`.
- Each feature is built on its own branch from the latest `develop`: `feature/<NN>-<short-name>`, e.g. `feature/08-delivery`.

## After each "confirmed"

1. Update `PROGRESS.md`: mark the feature as finished with the date, and note anything left open (env variables added, follow-ups, known limits).
2. Commit the feature (including the `PROGRESS.md` update) on its feature branch.
3. Push the branch and open a pull request into `develop` with a summary of the feature, the test results and the review findings. Do not merge it yourself unless the user asks.
4. Set the next feature as "Next" in `PROGRESS.md` and start its Plan step on a new branch from `develop` (after the previous PR is merged, or from the previous feature branch if the user says so).
