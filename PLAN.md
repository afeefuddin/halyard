# Halyard: Product Plan

> Working name. An AI release manager for Flagsmith that lives in Slack.
> Built for the WeMakeDevs × Flagsmith hackathon, Track 02 (AI Agents and Feature Flags).

---

## 1. Problem

Teams using feature flags lose control of them:

- **Risky code ships without a flag**, so there's no way to switch it off.
- **Rollouts are done by hand**: someone has to remember to go from 5% to 25%, watch graphs, and react late when something breaks.
- **Flags pile up**: nobody removes old ones, and the code fills with dead branches.
- **Flagsmith and the code drift apart**: a flag gets deleted in Flagsmith while the code still checks it and silently falls back to its default.
- **Nobody can quickly say who sees what**: answering "which checkout does this customer get?" means digging through the dashboard.

Flagsmith's official Slack integration ("Flagsmith Bot") only **posts notifications** when a flag changes. Nothing **acts** on flags or answers questions about them.

## 2. Product

**Halyard** reviews PRs for risky changes, runs flag rollouts from a saved plan, cleans up old flags, catches drift between Flagsmith and the code, and answers any question about flags. It acts alone to reduce risk and **asks a person before adding risk**.

- **Users:** developers (reviews, rollouts), release owners and leads (approvals, cleanup), support and product people (who sees what).
- **Where it appears:** Slack (main interface), GitHub (reviews and PRs), Flagsmith (where flags are changed).
- **Pitch:** *"Flagsmith Bot tells you what changed. Halyard decides what should change, and asks you first."*

## 3. Autonomy model

| Acts alone | Asks first (anyone in the channel can approve) | Never does |
|---|---|---|
| Answers questions | Starting a rollout plan | Merging PRs |
| Posts updates, reports and alerts | Moving to the next stage (unless the plan says `auto_advance: true`) | Deleting flags in Flagsmith |
| Comments on PRs | Opening a cleanup PR | Changing flags it doesn't manage |
| **Rolls back or pauses** when a plan's error limit is crossed | Changing a flag for a user or segment | Suggesting a declined flag again |
| Remembers decisions | Restoring a deleted flag | Going ahead when nobody replies (it waits and reminds) |
| Checks all flags every 15 min and raises anything that needs attention | Adopting or reverting a change made outside the plan | |

Every action, whether automatic or approved, is logged with who approved it, when, a summary of why, and the evidence.

## 4. Features

### 4.1 Rollout runner
Takes a flag from 0% to 100% safely, following a saved plan.

1. `/rollout <flag>` in Slack.
2. Halyard reads the flag, its environments, recent history and the related code, then drafts a plan:
   ```yaml
   flag: new_checkout
   environment: production
   owner: "@afeef"
   strategy: gradual            # gradual | canary | experiment
   stages: [5, 25, 50, 100]
   min_time_per_stage: 30m
   auto_advance: false
   rollback_if: { error_rate_above: 2% }
   success_metric: checkout_completed
   stale_after_full_rollout: 14d
   ```
3. The plan is shown with **[Approve] [Edit] [Cancel]**. Once approved, it's saved to the repo as `.flags/<flag>.yml`.
4. Halyard goes through the stages. After each one it posts a summary (traffic, error rate, success metric) with **[Next stage] [Hold] [Roll back]**, or moves on by itself if `auto_advance` is true.
5. **Rollback:** if `rollback_if` is crossed, the flag goes back to 0% immediately, followed by a short summary of what crossed the limit, when, and what changed just before.
6. Every rollout message has a **[Roll back]** button.
7. For experiments (multivariate flags), the last step reads Flagsmith's win probability and offers **[Ship winner] [Keep testing]**.

**States:** drafted → approved → running (stage N) → waiting for approval → completed / rolled back / cancelled.

### 4.2 Ask anything
Anything Flagsmith knows, you can ask in plain English.

- "Which checkout flow does user `afeef@x.com` get?" → "**new_checkout ON, variant B**, because they're in the `india_mobile` segment (25%)."
- "Why doesn't user 123 see the banner?" → checks in Flagsmith's order: user override → segment rules → environment default.
- "What's on in prod but off in staging?" · "Who changed `new_checkout` this week?" · "How's the headline experiment doing?" · "What did Halyard do today?"

Read-only answers come back immediately, with a link to the matching Flagsmith dashboard page. Any request to change something becomes an approval card.
**Limit:** Halyard knows which flags a user gets and why. It doesn't know what the user did afterwards, unless that's tracked as a Flagsmith experiment metric.

### 4.3 Daily flag cleanup
1. Every morning Halyard finds stale flags: at 100% or 0% longer than `stale_after`, unchanged for N days, experiment finished.
2. It posts each one with a reason and **[Remove] [Keep] [Snooze 2 weeks]**.
3. **Keep:** saved as *declined* and not suggested again (unless someone runs `/halyard revisit <flag>`).
4. **Snooze:** suggested again after the snooze period.
5. **Remove:** saved as *approved*, then a **cleanup PR** opens. It removes the flag check, keeps the winning code path, deletes the dead branch and removes the plan file. The PR is assigned to the plan's owner, or else CODEOWNERS or the last author.
6. Once the PR is merged, Halyard offers to archive the flag in Flagsmith (with approval).

### 4.4 Drift check (daily and during check-ins)
- **Deleted or archived in Flagsmith but still in code:** alert, then **[Open cleanup PR] [Restore flag]**.
- **In code but never created in Flagsmith:** probably a typo or a missed setup step.
- **Environments differ when the plan says they should match.**
- **Manual change outside the plan** (e.g. someone set 100% during stage 2): **[Adopt change] [Revert]**.

### 4.5 PR reviewer
1. Runs on every PR (GitHub Action).
2. Scores risk from the diff:
   - **raises the score:** touches payments, auth, checkout, pricing, migrations or external API calls; changes a lot of user-facing behaviour
   - **lowers the score:** tests, docs, styling, refactors with no behaviour change, code already behind a flag
3. Comments **only above a threshold**, at most once per PR. It stays silent on most PRs.
4. The comment names the risky lines and suggests a flag name and a rollout strategy.
5. Learns from 👍/👎 and "not needed" replies, and adjusts future scoring.

## 5. Agent design

### Runtime
- **Brain:** an OpenAI-compatible chat-completions tool-use loop, called through the **CLI proxy** (Codex login exposed as an OpenAI-compatible API).
  Settings: `LLM_BASE_URL`, `LLM_API_KEY` (a placeholder for the proxy), `LLM_MODEL`. Taking these from settings means the provider can be swapped without code changes.
- **Coding jobs:** Codex runs in GitHub Actions for cleanup PRs and PR review.
- **Structure:** one brain with all the tools for Slack and decisions; coding work runs as separate jobs.
- **Output:** a short summary only. Reasoning is not shown.

### What wakes the agent
| Trigger | What happens |
|---|---|
| Slack message, command or button | The brain runs with tools → replies or posts an approval card |
| Check-in every 15 min | Plain code collects the state of every flag → the brain decides whether anything needs attention (stuck rollout, change outside the plan, drift) → acts or asks |
| Rollout stage timer | The runner checks the error limit → moves up, waits for approval, or rolls back |
| Daily timer | Cleanup and drift scan → the brain writes the summary |
| GitHub PR opened | The review job runs in Actions |
| Approved code change | The cleanup job runs Codex in Actions → opens a PR → the link is posted back to Slack |

### Tools for the brain (our own wrappers, not all 47 MCP tools)
| Read | Write (approval needed) | Write (allowed alone) |
|---|---|---|
| `list_flags` | `propose_action` (posts Approve/Reject buttons; every risky change goes through this) | `rollback_flag` |
| `get_flag` (states per environment, segments, rollout %) | `save_rollout_plan` | `pause_rollout` |
| `get_identity_flags` (a user's flags and the reason) | `start_pr_job` | `post_update` |
| `get_audit_log` | `set_rollout_percentage` (only runs after approval) | `remember_decision` |
| `get_experiment_results` | | |
| `get_metrics` (error rate, success metric) | | |
| `find_code_references` | | |
| `get_rollout_state` / `get_decisions` | | |

### Safety rules
- Rollback, error limits and stage timers are **plain code**, so they behave the same way every time.
- The LLM **plans, summarises and talks**. It never decides whether a result is statistically significant; Flagsmith's win probability does that.
- If a write tool is called without a recorded approval, the tool refuses it.
- When nobody replies, it **holds** and reminds. It never moves forward by default.

## 6. Memory (SQLite)
- **Rollouts:** plan, current stage, history, rollbacks and reasons.
- **Decisions:** for each flag, approved / declined / snoozed, by whom and when.
- **Review feedback:** 👍/👎 on PR comments, used to adjust scoring.
- **Activity log:** every action with its evidence and who approved it.

## 7. Integrations
| System | Used for | How |
|---|---|---|
| Flagsmith Cloud | Flags, segments, identities, experiments, audit log, rollout % | MCP server + REST Admin API |
| Slack | Commands, approvals, updates, questions | Bolt app, Socket Mode |
| GitHub | PR review, reading code, cleanup PRs | GitHub Actions (review job, cleanup job) + REST API |
| CLI proxy (Codex) | The brain | OpenAI-compatible API |
| Sample store + simulator | Demo traffic, events, error injection | Local apps |

## 8. Architecture
```
Slack ◄──► Halyard service (TypeScript / Node)
            ├─ Brain: OpenAI-compatible tool loop via CLI proxy
            ├─ Rollout runner (plain code): stages, timers, error-limit rollback
            ├─ Scheduler (plain code): 15-min check-ins, daily cleanup + drift
            ├─ Store (SQLite): rollouts, decisions, feedback, activity log
            ├─ Flagsmith client: MCP + REST
            └─ GitHub client: reads repo, triggers Actions
GitHub Actions: PR reviewer · cleanup PR job (Codex)
Demo: sample store app + traffic simulator (users, events, "inject errors")
```

**Repo layout**
```
halyard/
  apps/bot/            Slack app, brain, runner, scheduler, store
  apps/sample-store/   demo app using Flagsmith flags
  apps/simulator/      traffic + events + error injection
  .github/workflows/   review.yml, cleanup.yml
  .flags/              saved rollout plans (*.yml)
  slack-manifest.yml
  docker-compose.yml
  .env.example
```

## 9. Settings and credentials needed (from the user)
| Variable | Where it comes from |
|---|---|
| `FLAGSMITH_API_KEY` (Organisation API key) | Flagsmith Cloud → Organisation settings |
| `FLAGSMITH_PROJECT_ID`, environment keys (staging/prod) | Flagsmith Cloud |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_CHANNEL_ID` | Slack app created from `slack-manifest.yml` |
| `GITHUB_TOKEN`, `GITHUB_REPO` | GitHub (the sample store repo) |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | CLI proxy |
| Codex auth for Actions | Secret in the GitHub repo |

## 10. Not in scope (for now)
- `/flag` skill (create and wrap flags), planned later as an optional install
- Full spike or anomaly detection (only a simple error limit from the plan for now)
- Creating or deleting flags in Flagsmith by itself
- User behaviour analytics outside Flagsmith
- Supporting several workspaces or teams

## 11. Demo story (~3 min)
1. The problem: rollouts done by hand, flags piling up, nobody knows who sees what.
2. `/rollout new_checkout` → plan drafted → approved → 5% → summary → approved → 25%.
3. "Inject errors" in the simulator → limit crossed → **automatic rollback** → summary.
4. "@halyard which checkout does user 123 get?" → answer with the reason.
5. Daily cleanup → **Keep** one flag (remembered) → **Remove** another → PR opens.
6. A PR with an unflagged payment change → Halyard's review comment.
7. Final slide: actions taken alone vs. with approval, and time saved (rollback in seconds vs. ~20 min by hand).

## 12. Open items
1. **CLI proxy:** URL and model name (the user will provide them).
2. **Flagsmith API checks** (before building the parts that depend on them):
   - percentage rollouts through REST (a segment with a percentage-split rule)
   - audit log endpoint and timestamps
   - a user's flags by identifier, with the reason (override, segment or default)
   - archived flag status and code-references data
   - experiment results (win probability) on the Cloud free tier
3. **Final product name.**
