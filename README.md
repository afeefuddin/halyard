# Halyard

An AI release manager for Flagsmith that lives in Slack. It runs rollouts from a saved plan and rolls back by itself when errors spike. It also answers "who sees what and why", suggests cleanup for stale flags, catches drift between Flagsmith and the code, and reviews risky PRs. It **acts alone to reduce risk and asks a person before adding risk.**

See [PLAN.md](PLAN.md) for the product and [ARCHITECTURE.md](ARCHITECTURE.md) for how it's built.

## Requirements

- Node 22.13+ and pnpm 10
- A Flagsmith Cloud project and an **Organisation API key**
- A Slack workspace where you can install an app
- An OpenAI-compatible LLM endpoint (the CLI proxy)
- Optional: a GitHub repo + token (PR review, cleanup PRs), Codex CLI (better cleanup edits)

## Setup

```bash
./setup.sh
```

It checks Node and pnpm, installs dependencies and walks you through `.env`: it finds your Flagsmith project and environments from the API key, lists your LLM's models, checks the Slack and GitHub credentials, then offers to run the probe and create the demo flags. Re-run just the questions with `pnpm run configure` (Enter keeps each current value).

By hand instead:

```bash
pnpm install
cp .env.example .env          # fill it in (see comments in the file)
pnpm probe                    # step 0: checks Flagsmith MCP, Edge, audit log, LLM tool calling
pnpm probe --write            # also creates a test segment and changes its % split
pnpm seed                     # creates the demo flags (new_checkout, holiday_banner, search_v2, headline_experiment)
pnpm evals                    # end-to-end checks: real LLM + Flagsmith, fake Slack (creates and cleans up halyard_eval_* flags)
```

Slack: create the app from [`slack-manifest.yml`](slack-manifest.yml), generate an app-level token with `connections:write`, install it, invite `@Halyard` to your channel.

## Run

Three terminals:

```bash
pnpm bot                      # Halyard (Slack + runner + scheduler) on 127.0.0.1:4100
pnpm shop                     # sample store on 127.0.0.1:4200 (not `pnpm store`: that is a pnpm built-in)
                              #   open /?user=user-1 (user-2, user-3… are other shoppers)
pnpm who                      # which shoppers currently get the new checkout (for filming)
pnpm who holiday_banner       # any flag: shoppers grouped by what they see
pnpm sim                      # simulated traffic (pnpm sim --users 500 --rps 10)
```

Tests: `pnpm test` · Typecheck: `pnpm typecheck`

## Demo script (~3 min)

Shoppers have fixed traits, shown on the account pill, so segments target the same people every run: Sam (`user-1`) US/free, Priya (`user-2`) IN/pro, Leo (`user-3`) US/pro, Maya (`user-4`) IN/free (full table in `apps/sample-store/src/shoppers.ts`). The store reports each shopper's name and traits to Halyard (`POST /identities`), so you can ask about "Priya" and get the same answer the store shows.

Use `TIME_SCALE=60` in `.env` so a plan's `30m` stage takes 30 seconds, and `ROLLOUT_MIN_SAMPLES=20`.

1. **Rollout:** `/rollout new_checkout` → Halyard reads the flag and code, posts a plan → **Approve** → 5%. After a stage it posts traffic and error rate with **Next stage** → 25%.
2. **Automatic rollback:** `pnpm sim inject 0.3` → errors on the new checkout cross 2% → Halyard rolls back to 0% within one runner tick and posts what happened. Undo with `pnpm sim heal`.
3. **Ask anything:** `@Halyard which checkout does user-17 get?` → the answer plus the reason (segment, override or default).
4. **Cleanup:** `/halyard cleanup` (set `STALE_DAYS=0` to make `search_v2` show up) → **Keep** one (remembered) → **Remove** another → cleanup PR opens.
5. **Drift:** archive `holiday_banner` in the dashboard → `/halyard checkin` → "archived in Flagsmith but still in code" with **Open cleanup PR / Restore flag**.
6. **PR review:** open a PR that adds a payment change without a flag (e.g. a new `apps/sample-store/src/payments.ts` calling a payment API with `fetch`) → Halyard comments with a suggested flag and rollout.

## Commands

| | |
|---|---|
| `/rollout <flag> [env] [notes]` | draft a plan for approval |
| `@Halyard <question>` or DM | ask anything |
| `/halyard status` | active rollouts |
| `/halyard cleanup` | stale-flag scan now |
| `/halyard checkin` | drift check now |
| `/halyard revisit <flag>` | forget a Keep / Snooze decision |

## Layout

```
apps/bot/            Slack app, agent, approvals, runner, checks, GitHub, store
apps/sample-store/   demo app using Flagsmith flags, reports events to Halyard
apps/simulator/      traffic + error injection
.flags/              saved rollout plans (*.yml)
slack-manifest.yml
```
