import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadGuard } from "./load-guard.mjs";

const { guard, runGuard } = await loadGuard();
const now = new Date("2026-10-19T12:10:00Z");
const usage = Object.fromEntries(["w", "doi", "dop", "d1", "kv", "r2", "q", "ai", "ct", "br", "wf", "vq", "pl", "ag"].map(key => [key, []]));
const command = { id: randomUUID(), type: "pause", scriptName: "spend-guard" };
usage.w.push({ sum: { requests: 10000000, cpuTimeUs: 0 }, dimensions: { scriptName: command.scriptName, datetimeFiveMinutes: now.toISOString() } });
const cached = { plan: "active", limits: null, commands: [command] };
let report;
const mutations = [];
const controlRequests = [];
let scripts = [command.scriptName];
let deployedOn = "2020-01-01T00:00:00Z";
let usageError = false;
let usageOutages = 0;
let deploymentError;
let cloudflareRequests = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const path = String(url);
  if (new URL(path).pathname === "/api/report") {
    controlRequests.push({ url: path, authorization: options.headers.authorization });
    report = JSON.parse(options.body);
    return Response.json({ plan: "active", limits: null, commands: [] });
  }
  cloudflareRequests++;
  if (options.method && options.method !== "GET" && !path.endsWith("/graphql")) mutations.push(path);
  if (path.endsWith("/graphql") && usageOutages > 0) { usageOutages--; return new Response("error code: 504\n", { status: 504 }); }
  if (path.endsWith("/graphql")) return usageError ? Response.json({ errors: [{ message: "Authentication error", code: 10000 }] }) : Response.json({ data: { viewer: { accounts: [usage] } } });
  let result;
  if (path.endsWith("/workers/scripts")) result = scripts.map(id => ({ id }));
  else if (path.endsWith("/settings")) result = { bindings: path.includes("/db-") ? [{ type: "d1", name: "DB", id: "db1" }] : [] };
  else if (path.includes("/workflows?") || path.includes("/namespaces?") || path.endsWith("/queues")) result = [];
  else if (path.includes("/containers/applications")) return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 401 });
  else if (path.endsWith("/deployments") && deploymentError) return Response.json({ success: false, errors: [{ code: deploymentError.code }] }, { status: deploymentError.status });
  else if (path.endsWith("/deployments")) result = { deployments: [{ created_on: deployedOn, versions: [{ version_id: randomUUID() }] }] };
  else if (path.includes("/versions/")) result = { annotations: {} };
  else if (path.endsWith("/versions")) result = { id: randomUUID() };
  else throw new Error(`Unexpected API call: ${path}`);
  return Response.json({ success: true, result });
};
const env = { ACCOUNT_ID: "c".repeat(32), CF_API_TOKEN: "mock", GUARD_NAME: "spend-guard", CONTROL_URL: "https://control.example", CONTROL_KEY: "mock", HOURLY_LIMIT_USD: "0.25", DAILY_LIMIT_USD: "2", STORAGE_LIMIT_USD: "1", SKIP: "", DRY_RUN: "false", ALERT_FROM: "guard@example.com", ALERT_TO: "owner@example.com", ALERT: { async send() {} }, STATE: { async get() { return cached; }, async put() {} } };
try {
  await guard(env, now);
  assert.deepEqual(mutations, [], "A renamed guard must never upload or deploy its own pause stub");
  assert.deepEqual(report.acknowledgedCommands, [command.id]);
  assert.equal(report.guardVersion, "1.3.0", "Reports identify the deployed guard release");
  assert.equal(report.fallbackHourlyUsd, 0.25, "Reports carry the wrangler hourly limit");
  assert.equal(report.fallbackDailyUsd, 2, "Reports carry the wrangler daily limit");
  assert.ok(report.alerts.some(alert => alert.subject === "workerfuse refused pause spend-guard"));
  assert.deepEqual(report.pauses, [], "Automatic spend enforcement must also skip the renamed guard");
  usage.w = [];
  const requestsBefore = cloudflareRequests;
  await assert.rejects(guard({ ...env, ACCOUNT_ID: "" }, now), /ACCOUNT_ID is required/);
  await assert.rejects(guard({ ...env, CF_API_TOKEN: "" }, now), /CF_API_TOKEN is required/);
  assert.equal(cloudflareRequests, requestsBefore, "Missing credentials fail before Cloudflare calls");
  assert.equal(report.usageError, "CF_API_TOKEN is required", "A missing token still reports blindness");
  usageError = true;
  await guard(env, now);
  assert.match(report.usageError, /Authentication error/);
  const managed = await runGuard(env, { plan: "active", limits: null, commands: [] }, now);
  assert.match(managed.usageError, /Authentication error/, "Managed runs also record usage failures");
  usageError = false;
  usageOutages = 2;
  await guard(env, now);
  assert.equal(report.usageError, undefined, "Two Cloudflare 5xx responses in a row are retried");
  usageOutages = 3;
  await guard(env, now);
  assert.match(report.usageError, /error code: 504/, "A third 5xx response records the outage");
  usageOutages = 0;
  const openPause = { id: randomUUID(), scriptName: "deleted", stubVersionId: randomUUID() };
  cached.openPauses = [openPause];
  for (const error of [{ status: 404, code: 10007 }, { status: 400, code: 10007 }]) {
    deploymentError = error;
    await guard(env, now);
    assert.deepEqual(report.resumedPauses, [openPause.id], "Deleted scripts close their pauses");
  }
  deploymentError = { status: 403, code: 10000 };
  await guard(env, now);
  assert.equal(report.resumedPauses, undefined, "Permission errors must not close pauses");
  deploymentError = undefined;
  cached.openPauses = [];
  await guard(env, now);
  assert.equal(report.usageError, undefined, "A clean run clears the usage error");
  usage.ct = [{ sum: { cpuTimeSec: 1, allocatedMemory: 0, allocatedDisk: 0, txBytes: 0 }, dimensions: { applicationId: "app1", datetimeFiveMinutes: now.toISOString() } }];
  await guard(env, now);
  assert.equal(report.usageError, undefined, "A token without Containers Read must not blind the guard");
  usage.ct = [];
  cached.limits = { hourlyUsd: 9, dailyUsd: 8, storageUsd: 1, skip: [], dryRun: false };
  await guard(env, now);
  assert.equal(report.fallbackHourlyUsd, 0.25, "Hosted limits do not replace the reported wrangler fallback");
  assert.equal(report.fallbackDailyUsd, 2);
  cached.limits = null;
  controlRequests.length = 0;
  const realWarn = console.warn;
  const warnings = [];
  let cacheReads = 0;
  console.warn = message => warnings.push(message);
  try {
    for (const CONTROL_URL of ["http://example.com", "http://localhost.example.com", "ftp://localhost", "not a URL", "http://example.com"]) {
      await guard({ ...env, CONTROL_URL, STATE: { async get() { cacheReads++; return cached; }, async put() {} } }, now);
    }
    assert.deepEqual(controlRequests, [], "Insecure or invalid control URLs must never receive the key");
    assert.equal(cacheReads, 0, "An invalid control URL must ignore cached hosted settings and commands");
    assert.equal(warnings.length, 1, "Invalid pairing logs only once per Worker isolate");
    assert.match(warnings[0], /CONTROL_URL/);
    for (const CONTROL_URL of ["http://127.0.0.1:8788", "http://localhost:8788", "https://control.example"]) {
      await guard({ ...env, CONTROL_URL, STATE: undefined }, now);
    }
    assert.deepEqual(controlRequests, ["http://127.0.0.1:8788/api/report", "http://localhost:8788/api/report", "https://control.example/api/report"].map(url => ({ url, authorization: "Bearer mock" })));
  } finally { console.warn = realWarn; }

  // D1 row caps: only the capped script pauses, and reads before its latest deploy do not count.
  scripts = ["db-capped", "db-uncapped"];
  usage.d1 = [{ sum: { rowsRead: 3000, rowsWritten: 0 }, dimensions: { databaseId: "db1", datetimeFiveMinutes: "2026-10-19T12:00:00Z" } }];
  const capped = { ...env, CONTROL_URL: "", CONTROL_KEY: "", D1_ROWS_PER_DAY: "db-capped:2000" };
  mutations.length = 0;
  await guard(capped, now);
  assert.deepEqual(mutations.map(p => p.replace(/.*\/scripts\//, "")), ["db-capped/versions", "db-capped/deployments"]);
  mutations.length = 0;
  deployedOn = "2026-10-19T12:05:00Z";
  await guard(capped, now);
  assert.deepEqual(mutations, [], "Reads before the latest deploy must not pause a fixed script");
  deployedOn = "2020-01-01T00:00:00Z";
  await guard({ ...capped, D1_ROWS_PER_DAY: "db-capped:3000" }, now);
  assert.deepEqual(mutations, [], "Reads at the cap are allowed");
  const alerts = [];
  await guard({ ...capped, D1_ROWS_PER_DAY: "db-capped", ALERT: { async send(m) { alerts.push(m); } } }, new Date("2026-10-19T12:02:00Z"));
  assert.deepEqual(mutations, [], "An invalid cap list disables caps, not the guard");
  assert.equal(alerts.length, 1);
} finally { globalThis.fetch = realFetch; }
console.log("Guard checks passed: renamed self-pause refusal, HTTPS control reporting, loopback HTTP, invalid URLs unpaired and one warning per isolate, D1 row caps.");
