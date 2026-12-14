// dogear-dispatcher (PUBLISHING §4d): starts the existing DOGEAR stage and promote
// workflows on time, because GitHub starts its own crons hours late or not at all.
//
// Each slot lists the workflow's automated runs in this week's window and starts one only
// if none has succeeded or is under way. It keeps no state: GitHub's run list is the
// record, so an answer lost in transit is settled by the next slot, never by a blind
// retry. A duplicate is harmless anyway: the publish job serialises publication, promote
// is a no-op once the week is published, and stage only regenerates next week's proof.

import { fetchBounded } from "../../dogear-scheduler/src/github.js";
import { appJwt } from "../../dogear-scheduler/src/notify.js";
import { fridayStart, mondayRollover } from "../../dogear-scheduler/src/time.js";

const REPO = "dogear";
const API = "https://api.github.com";
const RUNS = `${API}/repos/archievalmariano/${REPO}/actions/workflows`;
// The App's login. _dogear-publish.yml and the two callers name it too (a test compares them).
export const DISPATCHER = "archievalmariano-dogear-dispatch[bot]";
const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 15000;

const STAGE = { workflow: "dogear-stage.yml", since: fridayStart };
const PROMOTE = { workflow: "dogear-promote.yml", since: mondayRollover };
export const SLOTS = {
  "10,40 3 * * FRI": STAGE, //   Fri 11:10 and 11:40 PHT
  "40 4 * * FRI": STAGE, //      Fri 12:40 PHT
  "10,40 22 * * SUN": PROMOTE, // Mon 06:10 and 06:40 PHT (rollover is 06:00)
  "40 23 * * SUN": PROMOTE, //   Mon 07:40 PHT
};

async function github(fetchImpl, url, bearer, body) {
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "dogear-dispatcher", Authorization: `Bearer ${bearer}` };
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

// The run that makes another start unnecessary, or null. Only automated runs count: a
// run started by hand may be for staging or one given week, and this list doesn't say.
// GitHub's crons follow PUBLICATION_TARGET, so they count only for production.
export function settledBy(runs, target) {
  return runs.find((r) => (r.actor?.login === DISPATCHER || (target === "production" && r.event === "schedule"))
    && (r.status === "completed"
      ? r.conclusion === "success" || r.conclusion === "skipped" // skipped: PUBLICATION_ENABLED is off
      : r.status !== "waiting")) || null; // waiting: someone's rerun, at the owner's approval
}

export async function dispatch(env, cron, scheduledMs, fetchImpl = fetch) {
  const slot = Object.hasOwn(SLOTS, cron) ? SLOTS[cron] : null;
  if (!slot) throw new Error(`dogear-dispatcher: unmapped cron ${cron}`);
  if (env.DISPATCH_ENABLED !== "true") return { outcome: "disabled" };
  const target = env.DISPATCH_TARGET;
  if (target !== "staging" && target !== "production") {
    throw new Error("dogear-dispatcher: DISPATCH_TARGET must be staging or production");
  }
  const { workflow } = slot;
  const token = await installationToken(env, fetchImpl, Date.now());

  const since = slot.since(new Date(scheduledMs)).toISOString().replace(".000Z", "Z");
  const list = await github(fetchImpl,
    `${RUNS}/${workflow}/runs?branch=main&per_page=100&created=${encodeURIComponent(`>=${since}`)}`, token);
  if (list.status !== 200 || !Array.isArray(list.json?.workflow_runs)) {
    throw new Error(`dogear-dispatcher: listing ${workflow} runs answered ${list.status}`);
  }
  const settled = settledBy(list.json.workflow_runs, target);
  if (settled) return { outcome: "not needed", workflow, target, run: settled.id, status: settled.conclusion || settled.status };

  const started = await github(fetchImpl, `${RUNS}/${workflow}/dispatches`, token, { ref: "main", inputs: { target } });
  if (started.status !== 200 && started.status !== 204) {
    throw new Error(`dogear-dispatcher: starting ${workflow} answered ${started.status}`);
  }
  return { outcome: "dispatched", workflow, target, run: started.json?.workflow_run_id ?? null };
}
