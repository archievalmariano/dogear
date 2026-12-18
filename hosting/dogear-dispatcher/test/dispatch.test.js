// The dispatcher against a fake GitHub that records every request.
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { dispatch as dispatchAt, DISPATCHER, SLOTS } from "../src/dispatch.js";
import * as entry from "../src/index.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" });
const ENV = { DISPATCH_ENABLED: "true", DISPATCH_TARGET: "production", DISPATCH_APP_ID: "123",
  DISPATCH_APP_INSTALLATION_ID: "456", DISPATCH_APP_PRIVATE_KEY: PEM };
const API = "https://api.github.com";
const ACTIONS = `${API}/repos/archievalmariano/dogear/actions/workflows`;
// Delivered on time, unless a test says otherwise.
const dispatch = (env, cron, scheduled, fetchImpl, now = scheduled + 20000) => dispatchAt(env, cron, scheduled, fetchImpl, now);
const FRI = ["10,40 3 * * FRI", Date.parse("2026-12-18T03:10:00Z")];
const MON = ["10,40 22 * * SUN", Date.parse("2026-12-20T22:10:00Z")];

const bot = (over = {}) => ({ id: 1, event: "workflow_dispatch", actor: { login: DISPATCHER }, status: "completed",
  conclusion: "success", run_attempt: 1, ...over });
const cron = (over = {}) => bot({ id: 2, event: "schedule", actor: { login: "archievalmariano" }, ...over });
const person = (over = {}) => bot({ id: 3, actor: { login: "archievalmariano" }, ...over });

// The jobs of a run for a target, as GitHub lists them: the gate is skipped for staging.
const jobsFor = (target) => ["stage", "promote"].map((caller) => ({ name: `${caller} / editorial-gate`,
  status: "completed", conclusion: target === "staging" ? "skipped" : "success" }));

function fake({ runs = [], jobs = [200, { jobs: jobsFor("production") }], token = [201, { token: "ghs_x" }], list = [200, { workflow_runs: runs }],
  start = [204, null] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method || "GET", headers: init.headers, body: init.body && JSON.parse(init.body) });
    const [status, json] = url.endsWith("/access_tokens") ? token : url.endsWith("/dispatches") ? start
      : url.includes("/jobs?") ? jobs : list;
    if (status === "throw") throw new TypeError("network");
    return new Response(json === null ? null : JSON.stringify(json), { status });
  };
  return { calls, fetchImpl, starts: () => calls.filter((c) => c.url.endsWith("/dispatches")) };
}

test("a Friday slot with no run starts exactly one stage run, and sends nothing else", async () => {
  const g = fake();
  const out = await dispatch(ENV, ...FRI, g.fetchImpl);
  assert.deepEqual(out, { outcome: "dispatched", workflow: "dogear-stage.yml", target: "production", run: null });
  assert.deepEqual(g.calls.map((c) => [c.method, c.url]), [
    ["POST", `${API}/app/installations/456/access_tokens`],
    ["GET", `${ACTIONS}/dogear-stage.yml/runs?branch=main&per_page=100&created=%3E%3D2026-12-17T16%3A00%3A00Z`],
    ["POST", `${ACTIONS}/dogear-stage.yml/dispatches`],
  ]);
  assert.deepEqual(g.calls[0].body, { repositories: ["dogear"], permissions: { actions: "write" } });
  assert.deepEqual(g.calls[2].body, { ref: "main", inputs: { target: "production" } }); // never a week
  assert.deepEqual(g.calls.map((c) => c.headers["Content-Type"]), ["application/json", undefined, "application/json"]);
});

test("a Monday slot looks from the 06:00 rollover and starts promote", async () => {
  const g = fake({ start: [200, { workflow_run_id: 77 }] });
  assert.equal((await dispatch(ENV, ...MON, g.fetchImpl)).run, 77);
  assert.ok(g.calls[1].url.endsWith("created=%3E%3D2026-12-20T22%3A00%3A00Z"));
  assert.equal(g.starts()[0].url, `${ACTIONS}/dogear-promote.yml/dispatches`);
});

test("the App key signs only the token exchange; the token goes everywhere else", async () => {
  const g = fake();
  await dispatch(ENV, ...FRI, g.fetchImpl);
  const jwt = g.calls[0].headers.Authorization.replace("Bearer ", "");
  const [h, p, s] = jwt.split(".");
  assert.ok(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, s, "base64url"));
  assert.equal(JSON.parse(Buffer.from(p, "base64url")).iss, 123);
  assert.deepEqual(g.calls.slice(1).map((c) => c.headers.Authorization), ["Bearer ghs_x", "Bearer ghs_x"]);
});

test("an automated run that succeeded or is under way means no second start", async () => {
  for (const run of [bot(), cron(), ...["queued", "in_progress", "pending", "requested"]
    .flatMap((status) => [bot({ status, conclusion: null }), cron({ status, conclusion: null })])]) {
    const g = fake({ runs: [run] });
    assert.equal((await dispatch(ENV, ...MON, g.fetchImpl)).outcome, "not needed", JSON.stringify(run));
    assert.equal(g.starts().length, 0);
  }
});

test("a failed, skipped, waiting, repeated, unreadable or personal run does not stop the next slot", async () => {
  for (const run of [bot({ conclusion: "failure" }), cron({ conclusion: "cancelled" }), cron({ conclusion: "timed_out" }),
    cron({ status: "waiting", conclusion: null }), person(), person({ status: "in_progress", conclusion: null }),
    bot({ actor: null }), bot({ actor: { login: "other[bot]" } }), bot({ conclusion: "skipped" }),
    cron({ conclusion: "skipped" }), bot({ run_attempt: 2 }), cron({ run_attempt: 2, status: "queued", conclusion: null }),
    bot({ event: "push" }), bot({ status: undefined, conclusion: null }), bot({ status: "new", conclusion: null }),
    bot({ id: "1/../2" }), bot({ id: -1 })]) {
    const g = fake({ runs: [run] });
    assert.equal((await dispatch(ENV, ...MON, g.fetchImpl)).outcome, "dispatched", JSON.stringify(run));
    assert.equal(g.starts().length, 1);
  }
});

test("a success anywhere in the list wins over a later failure", async () => {
  const g = fake({ runs: [cron({ conclusion: "failure" }), bot()] });
  assert.equal((await dispatch(ENV, ...MON, g.fetchImpl)).outcome, "not needed");
});

test("a run for the other target, or one whose target isn't known yet, never counts", async () => {
  for (const [target, other] of [["production", "staging"], ["staging", "production"]]) {
    for (const run of [bot(), cron(), bot({ status: "in_progress", conclusion: null })]) {
      for (const jobs of [jobsFor(other), [], [{ name: "x / editorial-gate", status: "completed", conclusion: "success" }],
        [{ name: "stage / editorial-gate" }], [{ name: "stage / editorial-gate", status: "new", conclusion: null }],
        [{ name: "stage / editorial-gate", status: "completed", conclusion: null }]]) {
        const g = fake({ runs: [run], jobs: [200, { jobs }] });
        assert.equal((await dispatch({ ...ENV, DISPATCH_TARGET: target }, ...FRI, g.fetchImpl)).outcome, "dispatched");
        assert.deepEqual(g.starts()[0].body.inputs, { target });
      }
      const g = fake({ runs: [run], jobs: [200, { jobs: jobsFor(target) }] });
      assert.equal((await dispatch({ ...ENV, DISPATCH_TARGET: target }, ...FRI, g.fetchImpl)).outcome, "not needed");
    }
  }
});

test("a run deleted since it was listed is passed over, and later ones still count", async () => {
  const g = fake({ runs: [bot({ id: 5 }), cron({ id: 6 })] });
  const gone = async (url, init) => (url.includes("/runs/5/") ? new Response("{}", { status: 404 }) : g.fetchImpl(url, init));
  assert.equal((await dispatch(ENV, ...FRI, gone)).run, 6);
  const only = fake({ runs: [bot()], jobs: [404, {}] });
  assert.equal((await dispatch(ENV, ...FRI, only.fetchImpl)).outcome, "dispatched");
});

test("a gate still queued means production, and only a recognised status is reported", async () => {
  const g = fake({ runs: [bot({ status: "in_progress", conclusion: "anything" })],
    jobs: [200, { jobs: [{ name: "stage / editorial-gate", status: "queued", conclusion: null }] }] });
  assert.equal((await dispatch(ENV, ...FRI, g.fetchImpl)).status, "in_progress");
});

test("a slot delivered on another Manila day sends nothing; later the same day still works", async () => {
  for (const [cronExpr, scheduled] of [FRI, MON]) {
    const g = fake();
    for (const days of [1, 7, -1]) {
      await assert.rejects(dispatch(ENV, cronExpr, scheduled, g.fetchImpl, scheduled + days * 86400000), /another day/);
    }
    assert.equal(g.calls.length, 0);
    await dispatch(ENV, cronExpr, scheduled, g.fetchImpl, scheduled + 3 * 3600000);
    assert.equal(g.starts().length, 1);
  }
});

test("disabled, or a bad target or cron, sends nothing at all", async () => {
  for (const value of ["false", "", undefined, "TRUE", true]) {
    const g = fake();
    assert.deepEqual(await dispatch({ ...ENV, DISPATCH_ENABLED: value }, ...FRI, g.fetchImpl), { outcome: "disabled" });
    assert.equal(g.calls.length, 0);
  }
  const g = fake();
  for (const value of ["", undefined, "prod", "production-scheduled"]) {
    await assert.rejects(dispatch({ ...ENV, DISPATCH_TARGET: value }, ...FRI, g.fetchImpl), /DISPATCH_TARGET/);
  }
  for (const name of ["* * * * *", "toString"]) await assert.rejects(dispatch(ENV, name, 0, g.fetchImpl), /unmapped cron/);
  assert.equal(g.calls.length, 0);
});

test("bad credentials fail before any request, without echoing them", async () => {
  const g = fake();
  for (const over of [{ DISPATCH_APP_ID: "" }, { DISPATCH_APP_INSTALLATION_ID: "1/../2" },
    { DISPATCH_APP_INSTALLATION_ID: undefined }, { DISPATCH_APP_PRIVATE_KEY: "SECRETISH" }]) {
    await assert.rejects(dispatch({ ...ENV, ...over }, ...FRI, g.fetchImpl),
      (e) => /DISPATCH_APP_/.test(e.message) && !/SECRETISH|ALERT_/.test(e.message));
  }
  assert.equal(g.calls.length, 0);
});

test("a refused token or an unreadable run list never starts a run", async () => {
  for (const answers of [{ token: [403, {}] }, { token: [201, {}] }, { token: ["throw"] }, { list: [500, {}] },
    { list: [200, {}] }, { list: [200, null] }, { list: ["throw"] }, { runs: [bot()], jobs: [403, {}] },
    { runs: [bot()], jobs: [200, {}] }, { runs: [bot()], jobs: ["throw"] }]) {
    const g = fake(answers);
    await assert.rejects(dispatch(ENV, ...FRI, g.fetchImpl));
    assert.equal(g.starts().length, 0, JSON.stringify(answers));
  }
});

test("a refused or lost start is reported and never retried in the same slot", async () => {
  for (const start of [[403, {}], [422, {}], [500, {}], [302, null], ["throw"], [200, null], [200, {}],
    [200, { workflow_run_id: "7" }], [200, { workflow_run_id: -1 }]]) {
    const g = fake({ start });
    await assert.rejects(dispatch(ENV, ...FRI, g.fetchImpl));
    assert.equal(g.starts().length, 1);
  }
});

test("a start whose answer was lost is found by the next slot, not repeated", async () => {
  await assert.rejects(dispatch(ENV, ...FRI, fake({ start: ["throw"] }).fetchImpl));
  const next = fake({ runs: [bot({ status: "in_progress", conclusion: null })] });
  assert.equal((await dispatch(ENV, FRI[0], FRI[1] + 30 * 60000, next.fetchImpl)).outcome, "not needed");
});

test("the handler rejects on failure, logs one line without secrets, and there is no HTTP handler", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  await assert.rejects(entry.default.scheduled({ cron: FRI[0], scheduledTime: Date.now() }, { ...ENV, DISPATCH_APP_PRIVATE_KEY: "SECRETISH" }));
  await entry.default.scheduled({ cron: FRI[0], scheduledTime: FRI[1] }, { ...ENV, DISPATCH_ENABLED: "false" });
  assert.deepEqual(lines.map((l) => JSON.parse(l).level), ["error", "info"]);
  assert.ok(!lines.join().includes("SECRETISH"));
  assert.deepEqual(Object.keys(entry), ["default"]); // workerd refuses any other plain export
  assert.deepEqual(Object.keys(entry.default), ["scheduled"]);
});

// Cloudflare's rules: UTC; weekday names only (its numbers differ from GitHub's).
function manilaTimes(expr) {
  const [minute, hour, dom, month, day] = expr.split(" ");
  assert.deepEqual([dom, month], ["*", "*"]);
  const weekday = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"].indexOf(day);
  assert.ok(weekday >= 0, "weekdays are named");
  return minute.split(",").map((m) => {
    const at = new Date(Date.UTC(2026, 10, 1 + weekday, Number(hour) + 8, Number(m))); // 1 Nov 2026 is a Sunday
    return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][at.getUTCDay()]} ${at.toISOString().slice(11, 16)}`;
  });
}

test("the slots are Friday staging and Monday promotion after the rollover, Manila time", () => {
  const times = (workflow) => Object.keys(SLOTS).filter((c) => SLOTS[c].workflow === workflow).flatMap(manilaTimes);
  assert.deepEqual(times("dogear-stage.yml"), ["Fri 11:10", "Fri 11:40", "Fri 12:40"]);
  assert.deepEqual(times("dogear-promote.yml"), ["Mon 06:10", "Mon 06:40", "Mon 07:40"]);
});

test("the shipped configuration is enabled for production, private, and matches the slots and the workflows", () => {
  const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  assert.deepEqual(config.triggers.crons, Object.keys(SLOTS));
  assert.deepEqual(config.vars, { DISPATCH_TARGET: "production", DISPATCH_ENABLED: "true" });
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.routes, undefined);
  assert.equal(config.route, undefined);
  for (const [name, count] of [["_dogear-publish.yml", 3], ["dogear-stage.yml", 1], ["dogear-promote.yml", 1]]) {
    const text = readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), "utf8");
    assert.equal(text.split(DISPATCHER).length - 1, count, name);
  }
});
