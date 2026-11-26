import { config, enabled } from "./config.js";
import { logger } from "./log.js";
import { kvGet, kvSet } from "./store/db.js";
import { events } from "./store/repo.js";
import { tick } from "./runner/rollout.js";
import { checkin, daily, remind } from "./checks/run.js";
import { pollGithub } from "./github/review.js";

const log = logger("scheduler");

function every(name: string, ms: number, fn: () => Promise<unknown>, runNow = false) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } catch (e) {
      log.error(`${name} failed`, e);
    } finally {
      running = false;
    }
  };
  if (runNow) void run();
  return setInterval(run, ms);
}

export function startScheduler() {
  const t = config.timers;
  every("runner", t.runnerTickSec * 1000, tick, true);
  every("reminders", 60e3, remind);
  every("checkin", t.checkinMin * 60e3, checkin);
  let lastDailyFailure = 0;
  every(
    "daily",
    60e3,
    async () => {
      const d = new Date();
      const today = d.toLocaleDateString("en-CA"); // local YYYY-MM-DD
      if (d.getHours() < t.dailyHour || kvGet("daily_last") === today) return;
      if (Date.now() - lastDailyFailure < 3600e3) return; // retry at most hourly
      try {
        await daily();
        kvSet("daily_last", today);
      } catch (e) {
        lastDailyFailure = Date.now();
        throw e;
      }
    },
    true,
  );
  every("prune", 3600e3, async () => events.prune(7 * 86400e3));
  if (enabled("github")) every("github", t.prPollSec * 1000, pollGithub, true);
  else log.warn("GitHub not configured: PR review and cleanup PRs are off");
  log.info(`runner every ${t.runnerTickSec}s · check-in every ${t.checkinMin}m · daily at ${t.dailyHour}:00`);
}
