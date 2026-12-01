// The isolated late catch-up rule: issue #13 replayed with its real evidence, every urgent
// failure family still reaching the alert sender, and Monday and Friday checks unchanged.
// Self-contained (its own in-memory GitHub, host and alert App), so the same file also runs
// against the deployed baseline a7e7305 for comparison.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync } from "node:crypto";
import worker from "../src/index.js";

const { privateKey: PEM } = generateKeyPairSync("rsa", { modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const FIX = new URL("./fixtures/issue-13/", import.meta.url);
const REAL_MANIFEST = readFileSync(new URL("current.json", FIX));
const REAL_ISSUE = readFileSync(new URL("issue.json", FIX));
const DAILY = "0 8 * * *", MON_FINAL = "0 4 * * MON", FRI_FINAL = "0 12 * * FRI";
const HOST = "https://dogear.archievalmariano.com";

// The real scheduled promote runs on main for 30 Nov 2026 (GitHub API readback, 1 Dec); every
// first attempt succeeded. No scheduled run was created on 1 Dec before the 16:00 check.
const NOV30 = [[46335590209, "2026-11-30T01:33:33Z"], [46342132688, "2026-11-30T02:38:30Z"],
  [46351034753, "2026-11-30T04:05:32Z"], [46378061481, "2026-11-30T08:00:21Z"]];

let nextId = 70000;
const job = (name, conclusion = "success", status = "completed") => ({ id: nextId++, name, status, conclusion: status === "completed" ? conclusion : null });
const promoteJobs = (publish = "success", status = "completed") =>
  [job("promote / route"), job("promote / editorial-gate"), job("promote / publish", publish, status)];
function run(created, { id = nextId++, event = "schedule", status = "completed", conclusion = "success", attempt = 1, jobs } = {}) {
  return { id, event, head_branch: "main", created_at: created, run_attempt: attempt, status, conclusion,
    jobs: jobs ?? promoteJobs(conclusion === "success" ? "success" : conclusion, status) };
}
function issueFor(week, body = `{"issue":"${week}"}`) {
  const bytes = Buffer.from(body);
  const sha = createHash("sha256").update(bytes).digest("hex");
  return { bytes, manifest: Buffer.from(JSON.stringify({ issueId: `dogear-${week}`, issuePath: `issues/dogear-${week}.${sha.slice(0, 16)}.json`,
    issueSha256: sha, revision: 0, webPath: `${week}/`, week: { start: week, end: "x" } })) };
}

// served: { manifest, issue } bytes, or "missing" | "unreachable"; tamper serves wrong issue bytes.
function world({ promote = [], stage = [], workflows = {}, firstAttempts = {}, status = {}, served = null, tamper = false,
  lastCommit = "2026-10-28T14:31:36Z" } = {}) {
  const issues = [], requests = [];
  const json = (body, code = 200) => new Response(JSON.stringify(body), { status: code });
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push(url.href);
    if (url.pathname.endsWith("/access_tokens") && init.method === "POST") return json({ token: "INSTALL-TOKEN-TEST" }, 201);
    if (url.pathname === "/repos/archievalmariano/dogear-alerts/issues" && init.method === "POST") {
      const body = JSON.parse(init.body);
      const number = issues.length + 1;
      issues.push({ number, title: body.title, body: body.body });
      return json({ number, title: body.title, body: body.body, assignees: [{ login: "archievalmariano" }],
        html_url: `https://github.com/archievalmariano/dogear-alerts/issues/${number}`,
        repository_url: "https://api.github.com/repos/archievalmariano/dogear-alerts" }, 201);
    }
    if (url.origin === HOST) {
      if (served === "unreachable") throw new TypeError("connection refused");
      if (!served || served === "missing") return new Response("", { status: 404 });
      if (url.pathname === "/current.json") return new Response(served.manifest);
      return new Response(tamper ? Buffer.from("tampered") : served.issue);
    }
    if (url.origin === "https://logs.example.test") {
      const r = stage.find((x) => x.jobs.some((j) => `/${j.id}` === url.pathname));
      return new Response(r ? `2026-11-27T03:10:00Z running: dogear publish stage-next --target production\n${r.result ?? "staged"}: stage-next\n` : "", { status: r ? 200 : 404 });
    }
    const path = url.pathname.replace("/repos/archievalmariano/dogear/", "");
    if (status[path] || status.all) return json({ message: "x" }, status[path] || status.all);
    let m;
    if ((m = path.match(/^actions\/workflows\/(dogear-stage|dogear-promote)\.yml$/))) return json({ state: workflows[`${m[1]}.yml`] ?? "active" });
    if ((m = path.match(/^actions\/workflows\/(dogear-stage|dogear-promote)\.yml\/runs$/))) {
      const since = Date.parse(url.searchParams.get("created").replace(/^>=/, ""));
      const event = url.searchParams.get("event");
      const list = (m[1] === "dogear-stage" ? stage : promote).filter((r) => Date.parse(r.created_at) >= since && (!event || r.event === event));
      return json({ total_count: list.length, workflow_runs: list.map(({ jobs, result, ...r }) => r) });
    }
    if ((m = path.match(/^actions\/runs\/(\d+)\/attempts\/1$/))) return firstAttempts[m[1]] ? json(firstAttempts[m[1]].run) : json({}, 404);
    if ((m = path.match(/^actions\/runs\/(\d+)\/attempts\/1\/jobs$/))) {
      const jobs = firstAttempts[m[1]]?.jobs ?? [...promote, ...stage].find((x) => x.id === Number(m[1]))?.jobs ?? [];
      return json({ total_count: jobs.length, jobs });
    }
    if ((m = path.match(/^actions\/runs\/(\d+)\/jobs$/))) return json({ jobs: [...promote, ...stage].find((x) => x.id === Number(m[1]))?.jobs ?? [] });
    if ((m = path.match(/^actions\/jobs\/(\d+)\/logs$/))) return new Response(null, { status: 302, headers: { location: `https://logs.example.test/${m[1]}` } });
    if (path === "commits") return json([{ commit: { committer: { date: lastCommit } } }]);
    return json({}, 404);
  };
  return { fetchImpl, issues, requests };
}

async function invoke(cron, when, w, env = {}) {
  const logged = [];
  const realFetch = globalThis.fetch, realLog = console.log;
  globalThis.fetch = w.fetchImpl;
  console.log = (line) => logged.push(JSON.parse(line));
  let error = null;
  try {
    await worker.scheduled({ cron, scheduledTime: Date.parse(when) }, { GITHUB_OWNER: "archievalmariano", GITHUB_REPO: "dogear",
      WATCH_TARGET: "production", WATCH_ENABLED: "true", GITHUB_READ_TOKEN: "READ-TOKEN-TEST", ALERT_APP_ID: "123456",
      ALERT_APP_INSTALLATION_ID: "987654", ALERT_APP_PRIVATE_KEY: PEM, ALERT_REPO: "dogear-alerts", ...env });
  } catch (err) {
    error = err;
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
  return { error, issues: w.issues, codes: w.issues.map((i) => i.title.split(" ")[2]), logged };
}

const real = { manifest: REAL_MANIFEST, issue: REAL_ISSUE };
const nov30 = () => NOV30.map(([id, created]) => run(created, { id }));
const DEC1 = "2026-12-01T08:00:00Z"; // Tuesday 16:00 PHT; issue #13 was created at 08:00:53Z

// ---------------------------------------------------------------- issue #13

test("issue #13 replay: the real 30 Nov runs, no 1 Dec start, the real verified issue: no issue, one structured warning", async (t) => {
  const out = await invoke(DAILY, DEC1, world({ promote: nov30(), served: real }));
  t.diagnostic(`issues=${JSON.stringify(out.issues.map((i) => [i.title, i.body]))}`);
  assert.equal(out.error, null);
  assert.deepEqual(out.issues, [], "no GitHub issue is created");
  const warning = out.logged.find((l) => l.code === "SCHEDULE_DROPPED");
  assert.deepEqual({ observedDate: warning.observedDate, issueWeek: warning.issueWeek, deadline: warning.deadline,
    verifiedSha256: warning.verifiedSha256, level: warning.level },
  { observedDate: "2026-12-01", issueWeek: "2026-11-30", deadline: "2026-12-01T08:00:00.000Z",
    verifiedSha256: "be34348f44c9132210692921ba04449f2171b2d35aaf19a99e0ce13c4c5d93c9", level: "warn" });
});

// ---------------------------------------------------------------- urgent families still reach the sender

const healthyNov30 = (overrides = {}) => world({ promote: nov30(), served: real, ...overrides });
const dropped = (out) => out.issues.find((i) => i.title.includes("SCHEDULE_DROPPED"));

for (const [name, served, tamper, sentence] of [
  ["stale (last week's issue)", (() => { const i = issueFor("2026-11-23"); return { manifest: i.manifest, issue: i.bytes }; })(), false, /behind the expected Manila week/],
  ["ahead (next week's issue)", (() => { const i = issueFor("2026-12-07"); return { manifest: i.manifest, issue: i.bytes }; })(), false, /ahead of the expected Manila week/],
  ["missing (manifest 404)", "missing", false, /could not be read or is not valid/],
  ["unreadable (host unreachable)", "unreachable", false, /could not be read or is not valid/],
  ["hash-invalid (issue bytes differ)", real, true, /not served with its recorded SHA-256/],
]) {
  test(`urgent: a missing start with publication ${name} creates an issue naming both dates`, async () => {
    const out = await invoke(DAILY, DEC1, healthyNov30({ served, tamper }));
    const issue = dropped(out);
    assert.ok(issue, "the alert reached the sender");
    assert.equal(issue.title, "DOGEAR watchdog: SCHEDULE_DROPPED 2026-12-01 (issue week 2026-11-30)");
    assert.match(issue.body, /Observed Manila date: 2026-12-01\nIssue week: 2026-11-30/);
    assert.match(issue.body, sentence);
  });
}

test("urgent: consecutive missing starts (nothing scheduled on 30 Nov either) even with a healthy issue", async () => {
  const out = await invoke(DAILY, DEC1, world({ promote: [], served: real }));
  assert.match(dropped(out).body, /previous Manila date either/);
});

test("urgent: a manual dispatch is not a scheduled start (only a dispatch on 30 Nov is a consecutive miss)", async () => {
  const out = await invoke(DAILY, DEC1, world({ promote: [run("2026-11-30T03:00:00Z", { event: "workflow_dispatch" })], served: real }));
  assert.match(dropped(out).body, /previous Manila date either/);
});

test("urgent: a disabled workflow", async () => {
  const out = await invoke(DAILY, DEC1, healthyNov30({ workflows: { "dogear-promote.yml": "disabled_inactivity" } }));
  assert.deepEqual(out.codes, ["WORKFLOW_DISABLED"]);
});

test("urgent: an emergency stop on today's scheduled run", async () => {
  const stop = run("2026-12-01T01:00:00Z", { conclusion: "skipped", jobs: [job("promote", "skipped")] });
  const out = await invoke(DAILY, DEC1, healthyNov30({ promote: [...nov30(), stop] }));
  assert.deepEqual(out.codes, ["EMERGENCY_STOP"]);
});

test("urgent: a failed first attempt, even when a rerun succeeded, links attempt 1", async () => {
  const rerun = run("2026-12-01T01:00:00Z", { attempt: 2 });
  const firstAttempts = { [rerun.id]: { run: { ...rerun, run_attempt: 1, conclusion: "failure" }, jobs: promoteJobs("failure") } };
  const out = await invoke(DAILY, DEC1, healthyNov30({ promote: [...nov30(), rerun], firstAttempts }));
  assert.deepEqual(out.codes, ["PROMOTE_RUN_FAILED"]);
  assert.ok(out.issues[0].body.includes(`/actions/runs/${rerun.id}/attempts/1`));
});

test("urgent: a first attempt still running at the deadline", async () => {
  const pending = run("2026-12-01T07:50:00Z", { status: "in_progress", conclusion: null, jobs: promoteJobs(null, "in_progress") });
  const out = await invoke(DAILY, DEC1, healthyNov30({ promote: [...nov30(), pending] }));
  assert.deepEqual(out.codes, ["PROMOTE_RUN_PENDING"]);
});

test("urgent: unreadable GitHub evidence (run list 403)", async () => {
  const out = await invoke(DAILY, DEC1, healthyNov30({ status: { "actions/workflows/dogear-promote.yml/runs": 403 } }));
  assert.deepEqual(out.codes, ["WATCHDOG_CANNOT_READ"]);
});

test("urgent: a missing start with other urgent evidence in the same check stays urgent", async () => {
  const out = await invoke(DAILY, DEC1, healthyNov30({ lastCommit: "2026-10-01T00:00:00Z" }));
  assert.deepEqual(out.codes.sort(), ["INACTIVITY_SOON", "SCHEDULE_DROPPED"]);
  assert.match(dropped(out).body, /other evidence requiring attention/);
});

test("urgent: a Monday daily check is never downgraded, nor is the staging target", async () => {
  const mon = await invoke(DAILY, "2026-11-30T08:00:00Z", world({ promote: [run("2026-11-29T01:00:00Z")], served: real }));
  assert.equal(dropped(mon)?.title, "DOGEAR watchdog: SCHEDULE_DROPPED 2026-11-30 (issue week 2026-11-30)");
  const staging = await invoke(DAILY, DEC1, healthyNov30(), { WATCH_TARGET: "staging" });
  assert.ok(dropped(staging));
});

// ---------------------------------------------------------------- Monday and Friday unchanged

test("Monday final: a verified current issue with a successful promote is quiet; last week's issue is urgent", async () => {
  const promote = [run("2026-11-30T01:33:33Z")];
  assert.deepEqual((await invoke(MON_FINAL, "2026-11-30T04:00:00Z", world({ promote, served: real }))).codes, []);
  const old = issueFor("2026-11-23");
  assert.deepEqual((await invoke(MON_FINAL, "2026-11-30T04:00:00Z", world({ promote: [], served: { manifest: old.manifest, issue: old.bytes } }))).codes,
    ["MONDAY_NOT_PUBLISHED"]);
});

test("Friday final: a staged unattended run is quiet; no scheduled stage run is urgent", async () => {
  const stage = [{ ...run("2026-11-27T03:07:00Z", { jobs: [job("stage / route"), job("stage / editorial-gate"), job("stage / publish")] }) }];
  assert.deepEqual((await invoke(FRI_FINAL, "2026-11-27T12:00:00Z", world({ stage }))).codes, []);
  assert.deepEqual((await invoke(FRI_FINAL, "2026-11-27T12:00:00Z", world({ stage: [] }))).codes, ["STAGE_RUN_MISSING"]);
});

// ---------------------------------------------------------------- the next day judges the previous date's late runs

const DEC2 = "2026-12-02T08:00:00Z"; // Wednesday 16:00 PHT
const wed = () => run("2026-12-02T01:00:00Z"); // Wednesday's own scheduled run, successful

test("next day: Tuesday's run created at 17:30 PHT failing on attempt 1 is PROMOTE_RUN_FAILED at Wednesday's check", async () => {
  const late = run("2026-12-01T09:30:00Z", { conclusion: "failure" });
  const tue = await invoke(DAILY, DEC1, world({ promote: nov30(), served: real })); // before the run existed
  assert.deepEqual(tue.issues, [], "Tuesday 16:00: the #13 warning, no alert");
  const out = await invoke(DAILY, DEC2, world({ promote: [...nov30(), late, wed()], served: real }));
  assert.deepEqual(out.codes, ["PROMOTE_RUN_FAILED"]);
  const issue = out.issues[0];
  assert.equal(issue.title, "DOGEAR watchdog: PROMOTE_RUN_FAILED 2026-12-01 (issue week 2026-11-30)");
  assert.match(issue.body, /Observed Manila date: 2026-12-01\nIssue week: 2026-11-30/);
  assert.match(issue.body, /created after that date's 16:00 deadline/);
  assert.ok(issue.body.includes(`/actions/runs/${late.id}/attempts/1`));
});

test("next day: the same late failure followed by a successful manual rerun (attempt 2) is still PROMOTE_RUN_FAILED", async () => {
  const late = run("2026-12-01T09:30:00Z", { attempt: 2 });
  const firstAttempts = { [late.id]: { run: { ...late, run_attempt: 1, conclusion: "failure" }, jobs: promoteJobs("failure") } };
  const out = await invoke(DAILY, DEC2, world({ promote: [...nov30(), late, wed()], firstAttempts, served: real }));
  assert.deepEqual(out.codes, ["PROMOTE_RUN_FAILED"]);
  assert.ok(out.issues[0].body.includes(`/actions/runs/${late.id}/attempts/1`));
});

test("next day: a late successful run (a no-op catch-up) stays quiet", async () => {
  const late = run("2026-12-01T09:30:00Z");
  const out = await invoke(DAILY, DEC2, world({ promote: [...nov30(), late, wed()], served: real }));
  assert.deepEqual(out.issues, []);
});

test("next day: a late stopped first attempt and late unreadable first-attempt evidence stay urgent", async () => {
  const stopped = run("2026-12-01T09:30:00Z", { conclusion: "skipped", jobs: [job("promote", "skipped")] });
  assert.deepEqual((await invoke(DAILY, DEC2, world({ promote: [...nov30(), stopped, wed()], served: real }))).codes, ["EMERGENCY_STOP"]);
  const unread = run("2026-12-01T09:30:00Z");
  const out = await invoke(DAILY, DEC2, world({ promote: [...nov30(), unread, wed()], served: real,
    status: { [`actions/runs/${unread.id}/attempts/1/jobs`]: 503 } }));
  assert.deepEqual(out.codes, ["WATCHDOG_CANNOT_READ"]);
  assert.ok(out.issues[0].body.includes(`/actions/runs/${unread.id}/attempts/1`));
});

test("boundary: a run created exactly at 16:00 PHT is judged on its own date and not again the next day", async () => {
  const atDeadline = run("2026-12-01T08:00:00Z", { conclusion: "failure" });
  const tue = await invoke(DAILY, DEC1, world({ promote: [...nov30(), atDeadline], served: real }));
  assert.deepEqual(tue.codes, ["PROMOTE_RUN_FAILED"], "judged at Tuesday's check");
  const out = await invoke(DAILY, DEC2, world({ promote: [...nov30(), atDeadline, wed()], served: real }));
  assert.deepEqual(out.issues, [], "not judged twice");
});

test("Monday daily: Sunday's run created after 16:00 that failed is judged at Monday's check", async () => {
  const sundayLate = run("2026-11-29T10:00:00Z", { conclusion: "failure" });
  const monday = run("2026-11-30T01:33:33Z");
  const out = await invoke(DAILY, "2026-11-30T08:00:00Z", world({ promote: [sundayLate, monday], served: real }));
  assert.deepEqual(out.codes, ["PROMOTE_RUN_FAILED"]);
  assert.equal(out.issues[0].title, "DOGEAR watchdog: PROMOTE_RUN_FAILED 2026-11-29 (issue week 2026-11-23)");
});
