# Production CI/CD

Production runs the [guarded D1 journal release](#manual-d1-cutover). Keep the live database and import identity stable across updates. Production changes need independent approval. The original installation procedure is historical and must not be repeated against an active dataset.

## Release controls

**Cloudflare automatic production deployment was disabled on 9 December 2026.** This setting lives in Workers Builds outside the repository. Verify it before merging, especially after reconnecting the repository.

| Worker or branch | Expected configuration |
|---|---|
| Production charge generator, main | The rule named `Production disabled - GitHub Actions only` excludes all paths (`*`). Its deploy command is `echo Use GitHub Actions`. Keep the build command limited to the dry build. |
| Charge generator, other branches | Preview rule excludes main and runs `npx wrangler versions upload`. This uploads a version without routing production traffic to it. |
| Payment bot and staging Workers | No separate Cloudflare production deploy trigger. |

Cloudflare can bypass [path filtering](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/) for some pushes. The harmless deploy command prevents such a build from releasing the Worker. Verify that active production versions stay unchanged after merging. The monthly billing cron remains independent of code deployment.

## Closed production builds

The production workflow uses [generated configurations](../scripts/production-release.ts) for the reviewed pair. The default local configurations dry-build the journal entrypoints without credentials, production names, live KV, D1 bindings or cron. Never use a raw Wrangler deployment for production.

The release guard requires the two expected active versions, closed and drained Workers and an empty Telegram queue before opening. Each opening advances the session generation. Keep the verified import identity, backup digest and original gate and KV bindings. Never substitute a review, staging or trial database.

Use `npm test -- production-cutover cutover-release d1-only` for the offline release boundaries. The [independent archive](runbook.md#independent-recovery-archive) remains a separately tested recovery option. Only the journal release and the closed fence are published by the production workflow.

## Manual D1 cutover

[Production cutover](../.github/workflows/cutover-production.yml) is manual, main-only and uses the protected production environment and the production release lock. A merge still deploys staging only. The journal builds have no archive dependency and cannot be selected by a request.

**Before any dispatch**, keep the external deployment hold, Access and webhook protections in place. Obtain approval for the window and exact main SHA. Preserve the current Worker versions, configuration and credentials for recovery. Freeze direct writers, hold webhook delivery without discarding updates, suspend billing and drain old requests outside both Workers. Confirm the previous jobs have finished. Record any uncertain outcomes. The workflow cannot establish this external freeze.

In the production GitHub environment, set `PRODUCTION_MAINTENANCE` to `frozen` only after confirming the hold. Use the existing account, Cloudflare deploy token, bot URL and Access credentials plus a dedicated `PRODUCTION_CONTROL` secret of at least 32 characters. Protect both maintenance paths with Access. The generator uses the same workers.dev subdomain as the bot. Keep the queue and backup keys out of GitHub.

Each dispatch requires the reviewed main SHA, both **currently active** version UUIDs in bot/generator order, the observed generation (initially 0) and `production-` followed by the exact action. Refresh version IDs after each deployment or secret change. A mismatched version or partial rollout requires inspection. Do not rerun blindly.

| Action | Result and checks |
|---|---|
| `fence` | Publishes maintenance builds, bot first. Both reject work and the generator has no cron. Confirm both are closed. While fenced, preserve then remove old Airtable and archive credentials from the Worker bindings. Never delete the original data. Keep Telegram, authorized user, Discord and run secrets. |
| `install` | Requires both maintenance markers and the [registered backup](rental-rehearsal.md#verified-cutover-backup). Installs the journal pair, checks D1 bindings and verifies readiness. The scheduled trigger is configured but the gate blocks all work. Installation cannot open either role. |
| `verify` | Reads metadata and protected readiness only. Compare private counts, financial totals, journal length and next-month forecast against the signed baseline and current changes. A first opening requires the approved initial revision, zero new journal entries and an empty queue. |
| `open` | After owner approval, opens bot operations, advances the generation and leaves billing blocked. Verify the first legitimate payment or other operation with the journal. Never send a test payment. |
| `enable-billing` | After separate approval of the current UTC forecast, opens the manual and scheduled billing paths. It does not run a job. Check missed periods independently. |
| `close` | Stops new work. Wait for active operations to finish and inspect uncertain outcomes. Reopening requires billing approval again. Keep the external hold available if the gate cannot respond. |

Before installation set `PRODUCTION_CUTOVER_CONFIG` to a JSON object containing the exact `account`, `database` UUID, `name` beginning with `rent-production-`, approved `manifest`, encrypted file digest `backup`, original `importRelease` SHA, production bot `username`, `webhook` URL ending in a slash and boolean `portfolio`. Restore the verified webhook with pending updates preserved while the pair is closed. Resolve [pending messages](runbook.md#pending-messages) before opening. The workflow never registers a webhook, sends messages, runs billing or transfers records.

GET `/__maintenance?verify=1` on each Worker with Access and the operator bearer token. The bot returns the seven table counts, billed and paid cents, journal length and queue size. The generator returns next month's UTC period, count, cents and conflicts. Workflow logs omit financial values. Confirm menu, operator identity, role secrets and notification destination independently. Keep the original source frozen after opening. For a later fix, close and drain first, rerun the fenced installation with the new code SHA and keep the original data release, database, manifest and backup identity.
