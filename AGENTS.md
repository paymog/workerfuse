# workerfuse

A Cloudflare Worker that pauses runaway Workers before they cost much. [README.md](README.md) explains how it works and its limits. The guard is in `src/index.ts`. `shared/` holds the report protocol it shares with the hosted control plane at workerfuse.com.

## Repo facts

- The maintainer's test account is on the Free plan. Free-plan products stop at their daily limits and do not charge. R2 bills past its free tier on any plan.
- Cost uses list prices and ignores included allowances, so the estimate is high on purpose. Keep it that way.
- A new product needs three parts: a GraphQL usage query, a list price, and a map from its bindings to scripts. Usage that cannot be mapped to a script only sends an alert, the same as "(unattributed)" usage.
- Slow-growing cost, such as stored data billed per GB-month, sends an alert and does not pause.
- Pause works by deploying a stub version. A script with a class the stub cannot export, such as a Workflow, fails to pause.
- Checks: `npm run check` (type-check, guard test, updater test) and `npx wrangler deploy --dry-run`. CI runs both.
- A change to `shared/protocol.ts` must stay compatible with the hosted control plane. Older guards keep reporting after an update.

## Delivery

- Finish coding work with a pull request. Commit and push the branch, then open a PR before reporting the work done.
- Update the README "How it works" and "Limits" sections in the same PR when coverage changes.
