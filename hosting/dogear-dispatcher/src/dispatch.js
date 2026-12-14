// dogear-dispatcher (PUBLISHING §4d): starts the existing DOGEAR stage and promote
// workflows on time, because GitHub starts its own crons hours late or not at all.
//
// Each slot lists the workflow's automated runs in this week's window and starts one only
// if none for the same target has succeeded or is under way. It keeps no state: GitHub's
// run list is the record, so after an answer lost in transit the next slot looks again.
// This is best effort, not exactly once (a cron delivered twice, or a run not yet listed,
// can start two). A duplicate is harmless: the publish job serialises publication, promote
// is a no-op once the week is published, and stage only regenerates next week's proof.

import { fetchBounded } from "../../dogear-scheduler/src/github.js";
import { appJwt } from "../../dogear-scheduler/src/notify.js";
import { fridayStart, manilaDate, mondayRollover } from "../../dogear-scheduler/src/time.js";

const REPO = "dogear";
const API = "https://api.github.com";
const ACTIONS = `${API}/repos/archievalmariano/${REPO}/actions`;
// The App's login. _dogear-publish.yml and the two callers name it too (a test compares them).
export const DISPATCHER = "archievalmariano-dogear-dispatch[bot]";
const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 15000;

const STAGE = { workflow: "dogear-stage.yml", job: "stage", since: fridayStart };
const PROMOTE = { workflow: "dogear-promote.yml", job: "promote", since: mondayRollover };
export const SLOTS = {
  "10,40 3 * * FRI": STAGE, //   Fri 11:10 and 11:40 PHT
  "40 4 * * FRI": STAGE, //      Fri 12:40 PHT
  "10,40 22 * * SUN": PROMOTE, // Mon 06:10 and 06:40 PHT (rollover is 06:00)
  "40 23 * * SUN": PROMOTE, //   Mon 07:40 PHT
};

async function github(fetchImpl, url, bearer, body) {
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "dogear-dispatcher", Authorization: `Bearer ${bearer}` };
  if (body) headers["Content-Type"] = "application/json";
  const init = body ? { method: "POST", body: JSON.stringify(body) } : {};
  const res = await fetchBounded(fetchImpl, url, headers, MAX_BYTES, TIMEOUT_MS, init);
  let json = null;
  try {
    json = JSON.parse(new TextDecoder().decode(res.bytes));
  } catch { /* judged by the caller */ }
  return { status: res.status, json };
}

// A one-hour installation token, narrowed to this repository and Actions: write.
async function installationToken(env, fetchImpl, nowMs) {
  if (!/^[0-9]+$/.test(env.DISPATCH_APP_INSTALLATION_ID || "")) {
    throw new Error("dogear-dispatcher: DISPATCH_APP_INSTALLATION_ID must be numeric");
  }
  let jwt;
  try {
    jwt = await appJwt(env.DISPATCH_APP_ID, env.DISPATCH_APP_PRIVATE_KEY, nowMs);
  } catch { // its messages name the watchdog's own secrets
    throw new Error("dogear-dispatcher: DISPATCH_APP_ID or DISPATCH_APP_PRIVATE_KEY is missing or unusable (PKCS#8 PEM)");
  }
  const res = await github(fetchImpl, `${API}/app/installations/${env.DISPATCH_APP_INSTALLATION_ID}/access_tokens`,
    jwt, { repositories: [REPO], permissions: { actions: "write" } });
  if (res.status !== 201 || typeof res.json?.token !== "string" || !res.json.token) {
    throw new Error(`dogear-dispatcher: the token exchange answered ${res.status}`);
  }
  return res.json.token;
}

const ACTIVE = ["queued", "in_progress", "pending", "requested"];
const isId = (id) => Number.isSafeInteger(id) && id > 0;

// Whether a listed run can make another start unnecessary, once its target is known: a first
// attempt, by GitHub's schedule or this App, that succeeded or is under way. A rerun, a
// person's run, a skipped run (PUBLICATION_ENABLED was off) and any unknown state never do.
export function counts(run) {
  return isId(run.id) && run.run_attempt === 1
    && (run.event === "schedule" || (run.event === "workflow_dispatch" && run.actor?.login === DISPATCHER))
    && (run.status === "completed" ? run.conclusion === "success"
      : ACTIVE.includes(run.status));
}

// The run list doesn't show a run's target; its jobs do, as the watchdog reads them: the
// editorial gate runs for production and is skipped for staging. Null until that is clear.
export function targetOf(jobs, caller) {
  const gate = jobs.find((j) => j.name === `${caller} / editorial-gate`);
  if (gate?.status === "completed") {
    if (gate.conclusion === "skipped") return "staging";
    return ["success", "failure", "cancelled", "timed_out"].includes(gate.conclusion) ? "production" : null;
  }
  return gate && ACTIVE.includes(gate.status) ? "production" : null;
}

export async function dispatch(env, cron, scheduledMs, fetchImpl = fetch, nowMs = Date.now()) {
  const slot = Object.hasOwn(SLOTS, cron) ? SLOTS[cron] : null;
  if (!slot) throw new Error(`dogear-dispatcher: unmapped cron ${cron}`);
  if (env.DISPATCH_ENABLED !== "true") return { outcome: "disabled" };
  const target = env.DISPATCH_TARGET;
  if (target !== "staging" && target !== "production") {
    throw new Error("dogear-dispatcher: DISPATCH_TARGET must be staging or production");
  }
  if (manilaDate(new Date(nowMs)) !== manilaDate(new Date(scheduledMs))) {
    throw new Error("dogear-dispatcher: this slot was delivered on another day; nothing started");
  }
  const { workflow } = slot;
  const token = await installationToken(env, fetchImpl, nowMs);

  const since = slot.since(new Date(scheduledMs)).toISOString().replace(".000Z", "Z");
  const list = await github(fetchImpl,
    `${ACTIONS}/workflows/${workflow}/runs?branch=main&per_page=100&created=${encodeURIComponent(`>=${since}`)}`, token);
  if (list.status !== 200 || !Array.isArray(list.json?.workflow_runs)) {
    throw new Error(`dogear-dispatcher: listing ${workflow} runs answered ${list.status}`);
  }
  for (const run of list.json.workflow_runs.filter(counts)) {
    const jobs = await github(fetchImpl, `${ACTIONS}/runs/${run.id}/jobs?per_page=50`, token);
    if (jobs.status === 404) continue; // deleted since it was listed
    if (jobs.status !== 200 || !Array.isArray(jobs.json?.jobs)) {
      throw new Error(`dogear-dispatcher: listing a run's jobs answered ${jobs.status}`);
    }
    if (targetOf(jobs.json.jobs, slot.job) === target) {
      return { outcome: "not needed", workflow, target, run: run.id, status: run.status === "completed" ? "success" : run.status };
    }
  }

  const started = await github(fetchImpl, `${ACTIONS}/workflows/${workflow}/dispatches`, token,
    { ref: "main", inputs: { target } });
  const run = started.json?.workflow_run_id ?? null; // GitHub's current answer; older ones were an empty 204
  if (started.status !== 204 && !(started.status === 200 && isId(run))) {
    throw new Error(`dogear-dispatcher: starting ${workflow} answered ${started.status} without a usable receipt`);
  }
  return { outcome: "dispatched", workflow, target, run };
}
