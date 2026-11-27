import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "workerfuse-update-check-"));
const script = resolve(".github/scripts/update-guard.mjs");
const run = (cwd, command, args, env = {}) => execFileSync(command, args, { cwd, encoding: "utf8", env: { ...process.env, ...env } }).trim();
const git = (cwd, ...args) => run(cwd, "git", args);
try {
  const upstream = join(root, "upstream");
  const customer = join(root, "customer");
  mkdirSync(upstream);
  git(upstream, "init", "-b", "main");
  git(upstream, "config", "user.name", "Check");
  git(upstream, "config", "user.email", "check@example.com");
  mkdirSync(join(upstream, "src"));
  mkdirSync(join(upstream, "shared"));
  for (const file of ["package.json", "package-lock.json", "tsconfig.json"]) writeFileSync(join(upstream, file), "{}\n");
  writeFileSync(join(upstream, "src/index.ts"), "old guard\n");
  writeFileSync(join(upstream, "wrangler.jsonc"), '{"vars":{"ACCOUNT_ID":"upstream"}}\n');
  git(upstream, "add", ".");
  git(upstream, "commit", "-m", "Initial");
  git(root, "clone", upstream, customer);
  writeFileSync(join(upstream, "src/index.ts"), "new guard\n");
  writeFileSync(join(upstream, "shared/version.ts"), 'export const GUARD_VERSION = "1.0.0";\n');
  git(upstream, "add", ".");
  git(upstream, "commit", "-m", "Release");
  git(upstream, "tag", "v1.0.0");
  git(customer, "config", "user.name", "Customer");
  git(customer, "config", "user.email", "customer@example.com");
  const settings = '{"name":"custom-guard","vars":{"ACCOUNT_ID":"customer","HOURLY_LIMIT_USD":"0.01"},"kv_namespaces":[{"binding":"STATE","id":"custom"}]}\n';
  writeFileSync(join(customer, "wrangler.jsonc"), settings);
  git(customer, "add", "wrangler.jsonc");
  git(customer, "commit", "-m", "Customer settings");
  const before = git(customer, "rev-parse", "origin/main");
  const env = { GITHUB_REPOSITORY: "customer/guard", TEST_UPSTREAM: upstream, TEST_RELEASE_TAG: "v1.0.0" };
  assert.match(run(customer, process.execPath, [script, "--dry-run"], env), /Dry run: prepared v1.0.0; no push or PR/);
  assert.equal(readFileSync(join(customer, "wrangler.jsonc"), "utf8"), settings);
  assert.equal(readFileSync(join(customer, "src/index.ts"), "utf8"), "new guard\n");
  assert.equal(git(customer, "rev-parse", "origin/main"), before, "No remote push");
  assert.equal(git(customer, "status", "--porcelain"), "");
  assert.match(run(customer, process.execPath, [script, "--dry-run"], env), /Already at 1.0.0/);
  assert.match(run(customer, process.execPath, [script], { GITHUB_REPOSITORY: "paymog/workerfuse" }), /Upstream repository/);
  console.log("Updater scratch-clone dry run passed: release applied, settings preserved, repeat/upstream no-op, no push or PR");
} finally {
  rmSync(root, { recursive: true, force: true });
}
