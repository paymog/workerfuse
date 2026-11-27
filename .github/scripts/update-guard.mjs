import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const run = (command, args) => execFileSync(command, args, { encoding: "utf8" }).trim();
const git = (...args) => run("git", args);
const dryRun = process.argv.includes("--dry-run");
const repository = process.env.GITHUB_REPOSITORY;
if (!repository) throw new Error("GITHUB_REPOSITORY is required");
if (repository.toLowerCase() === "paymog/workerfuse") {
  console.log("Upstream repository: no update needed");
  process.exit(0);
}
if (git("status", "--porcelain")) throw new Error("Update requires a clean checkout");
const tag = dryRun && process.env.TEST_RELEASE_TAG ? process.env.TEST_RELEASE_TAG : run("gh", ["api", "repos/paymog/workerfuse/releases/latest", "--jq", ".tag_name"]);
if (!/^v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(tag)) throw new Error("Latest release must have a stable vMAJOR.MINOR.PATCH tag");
const source = dryRun && process.env.TEST_UPSTREAM ? process.env.TEST_UPSTREAM : "https://github.com/paymog/workerfuse.git";
git("fetch", "--no-tags", source, `refs/tags/${tag}`);
const release = git("rev-parse", "FETCH_HEAD^{commit}");
const releaseVersion = git("show", `${release}:shared/version.ts`).match(/GUARD_VERSION\s*=\s*"([^"]+)"/)?.[1];
if (`v${releaseVersion}` !== tag) throw new Error("Release tag and guard version disagree");
const currentVersion = existsSync("shared/version.ts") ? readFileSync("shared/version.ts", "utf8").match(/GUARD_VERSION\s*=\s*"([^"]+)"/)?.[1] : undefined;
if (currentVersion) {
  const current = currentVersion.split(".").map(Number);
  const latest = releaseVersion.split(".").map(Number);
  const difference = current.findIndex((part, index) => part !== latest[index]);
  if (difference === -1 || current[difference] > latest[difference]) {
    console.log(`Already at ${currentVersion}; latest release is ${tag}`);
    process.exit(0);
  }
}
const paths = ["src", "shared", "package.json", "package-lock.json", "tsconfig.json"];
git("restore", `--source=${release}`, "--staged", "--worktree", "--", ...paths);
if (!git("diff", "--cached", "--name-only")) {
  console.log(`Already up to date with ${tag}`);
  process.exit(0);
}
git("config", "user.name", "workerfuse updater");
git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
git("commit", "-m", `Update guard to ${tag}`, "-m", "Keep the self-hosted guard current without replacing customer deployment settings.");
if (dryRun) {
  console.log(`Dry run: prepared ${tag}; no push or PR`);
  process.exit(0);
}
const base = process.env.DEFAULT_BRANCH;
if (!base) throw new Error("DEFAULT_BRANCH is required");
if (process.env.WORKERFUSE_AUTO_UPDATE === "true") {
  git("push", "origin", `HEAD:refs/heads/${base}`);
} else {
  const branch = `workerfuse-update/${tag}`;
  const existing = run("gh", ["pr", "list", "--repo", repository, "--head", branch, "--state", "open", "--json", "number", "--jq", "length"]);
  if (existing !== "0") {
    console.log(`Update PR already open for ${tag}`);
    process.exit(0);
  }
  git("push", "origin", `HEAD:refs/heads/${branch}`);
  run("gh", ["pr", "create", "--repo", repository, "--base", base, "--head", branch, "--title", `Update guard to ${tag}`, "--body", `Update self-hosted guard runtime files from https://github.com/paymog/workerfuse/releases/tag/${tag}. Customer Wrangler configuration, bindings and secrets are unchanged. Review source customizations and release configuration requirements before merging; Workers Builds deploys the default-branch push.`]);
}
