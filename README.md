# workerfuse

A Cloudflare Worker that pauses runaway Workers in your account before they cost much.

Cloudflare has no hard spend cap on the paid plan, and budget alerts only send email. This Worker checks usage every 5 minutes and pauses a script when its estimated cost passes a limit.

It runs in your own Cloudflare account and your API token never leaves it. If you'd rather not run it yourself, [workerfuse.com](https://workerfuse.com) hosts it for you and adds a dashboard, resume buttons and an MCP server. That part is $5/month after a 14-day trial.

## How it works

1. A cron runs every 5 minutes.
2. One GraphQL query reads usage since the start of the UTC day (or the last hour, if that is earlier): Workers, Durable Objects, D1, KV, R2, Queues, Workers AI, Containers, Browser Rendering, Workflows, Vectorize queries and Pipelines, in 5-minute buckets. The data lags real time by about 1–3 minutes.
3. Each resource is charged to the scripts that use it. Durable Object namespaces and Workflows map to the script that defines the class. A Container application maps through its Durable Object namespace. D1, KV, R2, Queues and Vectorize indexes map to every script with a binding to them. A shared resource charges its full cost to each bound script. Workers AI, Browser Rendering and Pipelines analytics do not name the calling script, so all of their usage is charged to every script with an AI, browser or pipelines binding.
4. Cost uses list prices and ignores included allowances, so the estimate is high on purpose. Usage that analytics cannot tie to a script (new scripts and namespaces, for up to ~25 minutes) is summed as "(unattributed)". It triggers an alert at most once an hour, but no pause. Spend at outside model providers through AI Gateway (not Workers AI, which is already counted) is summed per gateway as "(AI Gateway <name>)" and is also alert-only, because no binding ties a gateway to a script.
5. A script is paused when it passes `HOURLY_LIMIT_USD` in the last hour, or `DAILY_LIMIT_USD` since 00:00 UTC, or reads more D1 rows since 00:00 UTC than its `D1_ROWS_PER_DAY` cap. The cap protects a daily quota, not money: on the Free plan, one runaway Worker can use up the account-wide D1 read limit and break D1 for every other Worker, even though the cost estimate stays near zero. Only usage after the script's latest deploy counts, so a fix or a rollback is not paused again for old usage.
6. To pause, the guard uploads and deploys a stub version. The stub exports the same Durable Object classes, so storage is kept. Every handler returns 503 or does nothing, and DO alarms stop rescheduling. Live Workflow instances keep running the old code after a deploy, so the guard terminates the script's queued, running and waiting instances. A rollback does not restart them.
7. The guard emails `ALERT_TO` with the reason and the rollback command.
8. Once a day, in the run just after 00:00 UTC, the guard reads the peak stored size of every R2 bucket, D1 database, SQLite Durable Object namespace, KV namespace and Vectorize index since the previous day. It prices that size as a month of storage and sends one alert that lists every resource above `STORAGE_LIMIT_USD`, with its bound scripts. Stored data grows slowly, so this never pauses anything.
9. Pairing is optional. A paired guard posts each run's per-script estimates, pauses and alerts to the control plane. It never sends the Cloudflare API token. The response is saved in the optional `STATE` KV binding and applied on the next run: active plans use the hosted limits, skip list and dry-run setting; lapsed plans use the wrangler vars. If the control plane fails, the guard logs the failure and keeps enforcing its cached config. With no cached config, it uses the vars. An unpaired guard makes no control-plane or KV calls.
10. Paid MCP clients can read spend and events, replace limits, and queue pause or resume commands. The paired guard executes commands from its cached config and acknowledges them in its next report. A requested pause uses the same stub, Workflow termination and resume reporting as a spend-triggered pause. It respects the effective skip list, dry-run and the guard's own name.
11. Paired guards report their release version. The dashboard shows the latest version for each Cloudflare account and flags missing or outdated versions; customer copies can receive weekly release update PRs.
    A paired guard also reports usage-read errors on every failed run. The dashboard shows the account as blind until its next clean report.
12. The hosted dashboard at [workerfuse.com](https://workerfuse.com) can also run this same guard for you (managed guarding), so you don't deploy anything. Self-hosting stays fully supported.

## Resume a paused script

```sh
npx wrangler rollback <previous-version-id> --name <script> --message "resume after workerfuse"
```

The alert email has the exact command.

A paired guard detects a resume outside workerfuse, such as a rollback, a new deploy or deletion of the script. On each run, it checks the current deployment of every open pause. When that deployment no longer contains the stub version, or the script no longer exists, the dashboard marks the pause resumed. Guards older than 1.1.0 do not check deployments. Deleted scripts need guard 1.3.0 or later.

With a paired guard and an active trial or subscription, click **Resume** on a pause in the dashboard. The email also has a signed link, valid for seven days, that opens a resume confirmation without sign-in. Opening the link does not change anything, so email scanners cannot resume a script. Confirm to queue the command. The guard restores the pre-pause version on its next run, usually within five minutes, and acknowledges it in that run's report. Repeated clicks do not create another command or deployment.

Resume requires the guard's `STATE` KV binding. Only usage after the restored deployment counts toward the next pause. A script changed since the pause is not overwritten; use the manual command after checking its current deployment. A previous traffic split still needs the manual versions command from the email. Resume does not restart terminated Workflow instances or replay consumed alarms.

The guard refuses resume commands for itself, skipped scripts or dry-run mode. Before restoring a version, it checks that the current version is tagged `workerfuse-stub` and that the target version is not. Refusals are logged and are not acknowledged as completed.

## Settings (`wrangler.jsonc` vars)

| Var | Meaning |
|---|---|
| `ACCOUNT_ID` | Cloudflare account ID to monitor. Use the same account you deploy into. |
| `HOURLY_LIMIT_USD` | Pause a script above this estimated cost in the last hour. |
| `DAILY_LIMIT_USD` | Pause a script above this estimated cost since 00:00 UTC. |
| `STORAGE_LIMIT_USD` | Alert once a day for each resource whose stored data would cost more than this per month. |
| `D1_ROWS_PER_DAY` | Optional per-script D1 read caps, as `script:rows` pairs separated by commas, such as `my-worker:2000000`. A script is paused when its bound databases report more rows read than its cap since 00:00 UTC. Scripts not listed have no cap. An invalid list sends an alert at most once an hour and turns the caps off; USD limits keep working. |
| `SKIP` | Comma-separated scripts never to pause. The guard always skips itself. |
| `GUARD_NAME` | This guard's deployed Worker name. Defaults to `workerfuse`, the wrangler name. Set this to the chosen name when renaming the Worker, including Deploy to Cloudflare deployments. Never paused, even by a hosted command. |
| `DRY_RUN` | `true` sends the alert but does not pause. |
| `ALERT_FROM`, `ALERT_TO` | Alert sender and recipient. `ALERT_TO` must be a verified Email Routing address. |
| `CONTROL_URL` | Optional control-plane origin, such as `https://control.example.com`. Requires HTTPS; HTTP is allowed only for `localhost` and `127.0.0.1`. An invalid or insecure URL logs once per Worker isolate and runs standalone, ignoring cached hosted settings and commands. Leave empty for the standalone guard. |

Secret: `CF_API_TOKEN`, an account API token with **Account Analytics: Read**, **Workers Scripts: Edit**, **Queues: Read**, and, on Workers Paid, **Containers: Read**. Without Containers: Read, container spend counts as unattributed: it alerts but does not pause.

To pair, set `CONTROL_URL` and store the signup API key with `npx wrangler secret put CONTROL_KEY`. Create a KV namespace with `npx wrangler kv namespace create STATE`, then add the returned namespace ID as `{"binding": "STATE", "id": "<namespace-id>"}` in a `kv_namespaces` array in `wrangler.jsonc`. The key stays on the guard. Both the URL and key are required to enable reporting; `STATE` is optional, but without it the guard reports using the wrangler limits and cannot retain hosted settings. Hosted changes and a lapse take effect on the run after the response is received, up to 5 minutes later. Queued commands are ignored.

## Limits

- Worst case before a pause: about 5 minutes between runs, plus 1–3 minutes of data lag, plus about 5 minutes for a busy Durable Object to switch to the stub. Measured on a test DO with a 1-second alarm loop: the loop stopped 5 minutes after the stub deploy.
- A new script or DO namespace shows up in analytics as unknown for about 20–25 minutes. During that time the guard can only alert.
- Not covered: Images, Stream, Vectorize writes, stored data of KV-backed Durable Objects and Workflow state, and Browser Rendering concurrent browsers (billed on a monthly average). Hyperdrive has no usage charge, and Cloudflare does not bill Analytics Engine yet.
- D1 row caps count `rowsRead` from D1 analytics only, not SQLite rows read inside Durable Objects. A database bound to several scripts counts all of its reads against each capped script, so one script's traffic can pause another script that shares the database.
- Pipelines bills SQL transforms and sinks, not ingest. The guard charges every ingested byte as if it were transformed and written as Parquet, so the estimate is high. It is tested only against mocked usage, because Pipelines needs Workers Paid.
- Workflow steps are counted with sleeps and waits included, and CPU time is read as milliseconds, so the Workflow estimate is high.
- Each run terminates at most 100 instances per Workflow and status. While the paused script stays over its limit, later runs terminate the rest.
- Containers are tested only against mocked usage, because this account is on the Free plan. Container egress is priced at the highest regional rate. It is not yet verified that the stub stops a running container instance.
- Workers AI and Browser Rendering calls made through the REST API, not a binding, are also charged to every script with that binding. With no bound script, they count as "(unattributed)".
- Browser Rendering usage appears in analytics 10 minutes or more after a session, so a browser runaway is paused later than a Workers one.
- DO alarms that fire while a script is paused are consumed. Queue messages are retried with a 12-hour delay and count against `max_retries`.
- The guard runs on Cloudflare. A platform outage stops it too.
- GraphQL has a small per-user query budget. If the guard cannot read usage, it logs the error and sends at most one alert per hour. Each paired report records the error. The dashboard shows the account as blind until a clean report arrives. Empty `ACCOUNT_ID` or `CF_API_TOKEN` stops the run with a cron error. A missing token still produces a blind report when paired. A guard with no `ACCOUNT_ID` cannot report; its previous reports become stale.
- MCP commands need an up-to-date paired guard with `STATE`. A queued command is not proof of execution: check subsequent reports and alerts. Delivery and execution can take two cron runs (about 10 minutes). Failed commands retry on later runs; skipped or dry-run pauses are acknowledged without changing the script.
- Release updates do not change customer Wrangler configuration, bindings or secrets. New configuration requirements need manual review. An update PR is not a deployed update: check Workers Builds and the next guard report.

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/paymog/workerfuse)

1. Enable Email Routing on a domain in your Cloudflare account and verify the destination address for alerts.
2. Create an account API token with the permissions listed above, scoped to the account to protect.
3. Click the button and select that Cloudflare account. The setup reads vars from `wrangler.jsonc` and secrets from `.dev.vars.example`, as described in [Cloudflare's Deploy button docs](https://developers.cloudflare.com/workers/platform/deploy-buttons/#worker-environment-variables-and-secrets).
4. Set `ACCOUNT_ID`, `ALERT_FROM` (an address on your Email Routing domain), `ALERT_TO` (the verified destination) and the `CF_API_TOKEN` secret. Keep or adjust the spend limits before deploying. The token stays on your guard Worker; do not put it in a var or commit it.
5. Deploy. The cron starts checking every 5 minutes. Check the Worker's logs after its first run.

The `ALERT` binding has no fixed destination so it works with your verified address. To restrict it to one recipient, add `"destination_address": "you@example.com"` to the `send_email` entry in your cloned config, matching `ALERT_TO`.

### Command-line install

Clone the repo, fill in `ACCOUNT_ID`, `ALERT_FROM` and `ALERT_TO` in `wrangler.jsonc`, then run:

```sh
npm ci
npx wrangler login
npx wrangler secret put CF_API_TOKEN
npx wrangler deploy
```

Select the same account for the secret and deploy. You can check the config first with `npx wrangler deploy --dry-run`.

## Updating

Self-hosting remains fully supported; the guard and its Cloudflare API token stay in your account.

The [Deploy to Cloudflare button](https://developers.cloudflare.com/workers/platform/deploy-buttons/) **clones the source into a newly created repository** in your GitHub/GitLab account, rather than promising a GitHub fork relationship. [Workers Builds' Git integration](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/) deploys pushes; keep its production branch set to your copy's default branch. Merging an update PR (or opting into direct updates) pushes that branch and triggers a deployment.

### GitHub copies

1. Enable GitHub Actions in your copy. Under **Settings → Actions → General**, allow read/write workflow permissions and **Allow GitHub Actions to create and approve pull requests**.
2. The **Update guard** workflow checks the latest published stable release in `paymog/workerfuse` weekly, or immediately through **Actions → Update guard → Run workflow**. It is disabled in the upstream repository itself.
3. Review the release and merge its PR. The updater copies only guard source, shared code, dependency manifests and TypeScript configuration from the release, preserving your entire `wrangler.jsonc` byte-for-byte. It does not import control-plane files or workflows. Local edits to these source files are replaced: review the PR rather than enabling automatic updates if you customize them.
4. Check the successful Workers Builds deployment and the dashboard's next report (usually within five minutes). Unversioned guards appear as **older than 1.x**.

Optional: set the repository Actions variable `WORKERFUSE_AUTO_UPDATE` to `true` to push the generated update commit directly to the default branch instead of opening a PR. This is a normal fast-forward push, never a force push; branch protection may reject it. Leave the variable unset for review-first updates. GitHub's workflow token does not trigger other GitHub Actions workflows on its pushes/PRs; Workers Builds uses its separate Git integration.

The updater never edits vars. Keep your customer-specific settings and resource IDs in your copy's `wrangler.jsonc`. Root config has `"keep_vars": true`: [Wrangler documents](https://developers.cloudflare.com/workers/wrangler/configuration/#source-of-truth) that this preserves dashboard-managed variables on deploy and that secrets are not deleted by deploy. For dashboard-managed settings, remove those keys from your config's `vars` so explicit config values cannot override them; leave `keep_vars` enabled. This does not preserve arbitrary bindings/routes changed only in the dashboard. Explicit `--var` flags still override them.

GitLab copies and command-line installs: compare the [latest release](https://github.com/paymog/workerfuse/releases/latest), update `src/`, `shared/`, `package.json`, `package-lock.json` and `tsconfig.json`, preserve your Wrangler config, then run `npm ci` and `npx wrangler deploy`. Enable Git integration for automatic deployment from GitLab.

### Publishing releases

Bump `GUARD_VERSION` in `shared/version.ts` to a stable numeric `MAJOR.MINOR.PATCH` before merging a guard release; both the guard report and control-plane build use it. After green CI and merge to `main`, run `gh release create vMAJOR.MINOR.PATCH --target main --generate-notes`. Never tag the unmerged feature branch. The hosted control plane learns the new version when it is next deployed; no runtime GitHub lookup is needed. Existing copies need the update workflow/script installed once; subsequent releases update only guard runtime files.

## License

MIT
