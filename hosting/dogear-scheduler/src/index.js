// dogear-scheduler: DOGEAR's read-only watchdog (review-by-exception plan §6;
// DOGEAR-WATCHDOG-PLAN). It never starts, stages, promotes, publishes, holds or
// resumes anything: it reads GitHub (GET only, read-only token) and the public
// host, decides (checks.js) and alerts by opening an issue in the private
// dogear-alerts repository, assigned to the owner (notify.js, its own App
// credential). NOT DEPLOYED; inert until WATCH_ENABLED is "true".
import { CannotRead, createClient } from "./github.js";
import { readServed } from "./served.js";
import { daily, friday, lateFromPreviousDate, monday, scheduledPromotesToday } from "./checks.js";
import { buildAlert, sendAlert } from "./alert.js";
import { currentMonday, dayStart, fridayStart, manilaDate, manilaTime, manilaWeekday, mondayRollover, DAY_MS } from "./time.js";

// Cron (UTC) -> check. Manila = UTC+8. Weekdays are named: Cloudflare numbers them
// 1 = Sunday to 7 = Saturday, unlike Unix and GitHub Actions (0 = Sunday).
export const CHECKS = Object.freeze({
  "0 6 * * FRI": { check: "friday", final: false }, // Fri 14:00 Manila: first look
  "0 12 * * FRI": { check: "friday", final: true }, // Fri 20:00 Manila: final
  "0 1 * * MON": { check: "monday", final: false }, // Mon 09:00 Manila: first look
  "0 4 * * MON": { check: "monday", final: true }, // Mon 12:00 Manila: final
  // GitHub starts the 08:07 catch-up 4h21m to 5h23m late (22–28 Oct 2026), so the daily
  // deadline is 16:00 Manila: 7h53m after the cron. At 13:00 it raised SCHEDULE_DROPPED for a
  // run that started at 13:29.
  "0 8 * * *": { check: "daily", final: true }, // daily 16:00 Manila: today's run, deadline
});
export const DECLARED_CRONS = Object.freeze(Object.keys(CHECKS));
const TARGETS = ["staging", "production"];

const log = (fields) => console.log(JSON.stringify(fields));
const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
// Only these fields of a run or job are kept: no titles, messages or branch names
// beyond the one compared with "main".
const pickRun = (r) => ({ id: r.id, event: r.event, head_branch: r.head_branch, status: r.status,
  conclusion: r.conclusion, run_attempt: r.run_attempt, created_at: r.created_at });
const pickJob = (j) => ({ id: j.id, name: j.name, status: j.status, conclusion: j.conclusion });

async function listRuns(client, workflow, since, event) {
  const query = [event ? `event=${event}` : null, "branch=main", `created=${encodeURIComponent(`>=${iso(since)}`)}`,
    "per_page=30"].filter(Boolean).join("&");
  const body = await client.getJson(`actions/workflows/${workflow}/runs?${query}`);
  if (!body || !Array.isArray(body.workflow_runs)) throw new CannotRead("malformed run list");
  return body;
}

const PENDING_STATUSES = new Set(["queued", "in_progress", "requested", "waiting", "pending"]);
const hasStatus = (record) => record?.status === "completed"
  ? typeof record.conclusion === "string" && record.conclusion.length > 0
  : PENDING_STATUSES.has(record?.status);

async function readJobs(client, path, firstAttempt = false) {
  const body = await client.getJson(`${path}/jobs?per_page=50`);
  if (!body || !Array.isArray(body.jobs)) throw new CannotRead("malformed job list");
  if (firstAttempt && (body.total_count > body.jobs.length || body.jobs.some((j) =>
    !j || typeof j.name !== "string" || !hasStatus(j)))) {
    throw new CannotRead("incomplete or malformed first-attempt jobs");
  }
  return body.jobs.map(pickJob);
}

async function runsSince(client, workflow, since, event) {
  const { workflow_runs } = await listRuns(client, workflow, since, event);
  const runs = workflow_runs.map(pickRun);
  const jobsById = {};
  for (const run of runs) jobsById[run.id] = await readJobs(client, `actions/runs/${run.id}`);
  return { runs, jobsById };
}

async function dailyPromoteEvidence(client, now) {
  // From the previous Manila midnight: today's runs are judged, the previous date's runs
  // created after its 16:00 deadline are judged by their first attempts, and any previous-date
  // scheduled run shows that date had a start (isolated vs consecutive misses).
  const previousMidnight = new Date(dayStart(now).getTime() - DAY_MS);
  const body = await listRuns(client, "dogear-promote.yml", previousMidnight, "schedule");
  if (body.total_count > body.workflow_runs.length || body.workflow_runs.some((r) =>
    !r || typeof r.event !== "string" || typeof r.head_branch !== "string"
      || typeof r.created_at !== "string" || !Number.isFinite(Date.parse(r.created_at))
      || !Number.isSafeInteger(r.id) || r.id < 1)) {
    throw new CannotRead("incomplete or malformed promote run list");
  }
  const listed = body.workflow_runs.map(pickRun);
  const runs = scheduledPromotesToday(listed, now);
  const lateRuns = lateFromPreviousDate(listed, now);
  const previousDateHadStart = listed.some((r) => r.event === "schedule" && r.head_branch === "main"
    && Date.parse(r.created_at) >= previousMidnight.getTime() && Date.parse(r.created_at) < dayStart(now).getTime());
  const jobsById = {}, firstAttemptsById = {};
  for (const run of [...runs, ...lateRuns]) {
    const path = `actions/runs/${run.id}/attempts/1`;
    try {
      if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
        throw new CannotRead("missing promote attempt number");
      }
      const first = run.run_attempt === 1 ? run : await client.getJson(path);
      if (!first || first.id !== run.id || first.run_attempt !== 1 || !hasStatus(first)
          || (run.run_attempt > 1 && first.status !== "completed")) {
        throw new CannotRead("malformed first promote attempt");
      }
      jobsById[run.id] = await readJobs(client, path, true);
      if (run.run_attempt > 1) firstAttemptsById[run.id] = pickRun(first);
    } catch (err) {
      if (!(err instanceof CannotRead)) throw err;
      jobsById[run.id] = null;
    }
  }
  return { runs, lateRuns, jobsById, firstAttemptsById, previousDateHadStart };
}

// Why a missing daily start stays urgent (production, Tuesday to Sunday).
function publicationReason(served, week) {
  if (!served.readable) return "host-unreadable";
  if (served.week < week) return "stale-week";
  if (served.week > week) return "ahead-of-week";
  return served.issueServed ? null : "issue-not-verified";
}

// The one narrow rule: on a Tuesday-Sunday production check, a missing scheduled start is
// not urgent when it is isolated (the previous Manila date had a scheduled start), it is
// the only finding, and production verifiably serves the expected week with issue bytes
// that match the published SHA-256. It is then a structured warning in the Worker logs and
// no issue is created; late arrivals are reconciled manually. Everything else stays urgent.
async function classifyMissingStart(findings, { previousDateHadStart, now, target, fetchImpl }) {
  const missing = findings.find((f) => f.code === "SCHEDULE_DROPPED");
  if (!missing || target !== "production" || manilaWeekday(now) === 1) return findings;
  if (findings.length > 1) {
    missing.reason = "other-urgent-evidence";
    return findings;
  }
  if (!previousDateHadStart) {
    missing.reason = "consecutive-missing";
    return findings;
  }
  let served = await readServed(target, { fetchImpl });
  let reason = publicationReason(served, missing.week);
  if (reason) { // one more read for a transient host error
    served = await readServed(target, { fetchImpl });
    reason = publicationReason(served, missing.week);
  }
  if (reason) {
    missing.reason = reason;
    return findings;
  }
  log({ level: "warn", msg: "daily missing start: isolated, publication verified; no issue created",
    code: "SCHEDULE_DROPPED", target, observedDate: missing.observedDate, issueWeek: missing.week,
    deadline: manilaTime(manilaDate(now), 16).toISOString(), servedWeek: served.week, verifiedSha256: served.issueSha256,
    previousDateHadStart: true, action: "reconcile the late arrival manually" });
  return [];
}

export async function runCheck({ check, final }, client, now, target, fetchImpl = fetch) {
  if (check === "friday") {
    const { runs, jobsById } = await runsSince(client, "dogear-stage.yml", fridayStart(now), "schedule");
    const results = {};
    for (const run of runs) {
      if (run.status !== "completed" || run.conclusion !== "success") continue;
      const publish = jobsById[run.id].find((j) => j.name === "stage / publish");
      if (!publish) continue;
      try {
        results[publish.id] = await client.jobResult(publish.id, "stage-next");
      } catch (err) {
        if (!(err instanceof CannotRead)) throw err;
        results[publish.id] = null;
      }
    }
    return friday({ runs, jobsById, results, now, final, target });
  }
  if (check === "monday") {
    const { runs, jobsById } = await runsSince(client, "dogear-promote.yml", mondayRollover(now), null);
    const served = await readServed(target, { fetchImpl });
    return monday({ runs, jobsById, served, now, final, target });
  }
  const workflows = {};
  for (const wf of ["dogear-stage.yml", "dogear-promote.yml"]) {
    const body = await client.getJson(`actions/workflows/${wf}`);
    workflows[wf] = body && typeof body.state === "string" ? body.state : "unknown";
  }
  const promote = await dailyPromoteEvidence(client, now);
  const commits = await client.getJson("commits?sha=main&per_page=1");
  const lastCommitDate = Array.isArray(commits) && commits[0] && commits[0].commit && commits[0].commit.committer
    ? commits[0].commit.committer.date : null;
  const findings = daily({ workflows, ...promote, lastCommitDate, now, target });
  return classifyMissingStart(findings, { previousDateHadStart: promote.previousDateHadStart, now, target, fetchImpl });
}

export default {
  async scheduled(event, env) {
    const plan = Object.hasOwn(CHECKS, event.cron) ? CHECKS[event.cron] : null;
    if (!plan) {
      log({ level: "error", msg: "unmapped cron; nothing checked", cron: event.cron });
      return;
    }
    if (env.WATCH_ENABLED !== "true") {
      log({ level: "info", msg: "watchdog not enabled; nothing checked", cron: event.cron });
      return;
    }
    const target = env.WATCH_TARGET;
    if (!TARGETS.includes(target)) throw new Error("dogear-scheduler: WATCH_TARGET must be staging or production");
    const now = new Date(event.scheduledTime);
    const context = { check: plan.check, target, owner: env.GITHUB_OWNER, repo: env.GITHUB_REPO };
    let findings, failure = null;
    try {
      if (!env.GITHUB_READ_TOKEN) throw new CannotRead("GITHUB_READ_TOKEN is not set");
      const client = createClient({ owner: env.GITHUB_OWNER, repo: env.GITHUB_REPO, token: env.GITHUB_READ_TOKEN });
      findings = await runCheck(plan, client, now, target);
    } catch (err) {
      if (!(err instanceof CannotRead)) failure = err;
      findings = [{ code: failure ? "WATCHDOG_ERROR" : "WATCHDOG_CANNOT_READ", week: currentMonday(now), runIds: [] }];
    }
    log({ level: findings.length ? "warn" : "info", msg: "check done", check: plan.check, final: plan.final, target,
      findings: findings.map(({ code, week, runIds, observedDate, attempt, reason, late }) => ({ code, week, runIds, observedDate, attempt, reason, late })) });
    let sendError = null;
    for (const f of findings) {
      try {
        await sendAlert(env, buildAlert(context, f));
      } catch (err) {
        sendError = sendError || err;
        log({ level: "error", msg: "alert not sent", code: f.code });
      }
    }
    if (failure) throw failure;
    if (sendError) throw new Error("dogear-scheduler: an alert could not be sent");
  },

  // The HTTP entry point only reports liveness: no check runs and nothing is sent from it.
  async fetch() {
    return new Response("dogear-scheduler: alive (watch-only). Checks run from Cron Triggers only.\n",
      { headers: { "content-type": "text/plain; charset=utf-8" } });
  },
};
