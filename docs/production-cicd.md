# Production CI/CD

For optional Telegram portfolio adoption, follow the [per-environment setup and rollback order](runbook.md#telegram-portfolio-rollout). Verify persistent Worker mappings before enabling management.

## Release controls

Use GitHub Actions for production releases. A push to `main` runs CI and deploys staging. After explicit release approval, dispatch `deploy-production.yml` on the same tested `main` revision with the input `deploy-production`. Check the run SHA against the approved staging SHA. Stop if main advances. The workflow repeats tests and dry builds before either production deployment. It does not check the staging result itself.

**Cloudflare automatic production deployment was disabled on 9 December 2026.** This setting lives in Workers Builds outside the repository. Verify it before merging, especially after reconnecting the repository.

| Worker or branch | Expected configuration |
|---|---|
| Production charge generator, main | The rule named `Production disabled - GitHub Actions only` excludes all paths (`*`). Its deploy command is `echo Use GitHub Actions`. Keep the build command limited to the dry build. |
| Charge generator, other branches | Preview rule excludes main and runs `npx wrangler versions upload`. This uploads a version without routing production traffic to it. |
| Payment bot and staging Workers | No separate Cloudflare production deploy trigger. |

Cloudflare can bypass [path filtering](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/) for some pushes. The harmless deploy command prevents such a build from releasing the Worker. Verify that active production versions stay unchanged after merging. The monthly billing cron remains independent of code deployment.

## GitHub environment

The production environment allows the `main` branch only. As checked on 9 December 2026, it has no required reviewer. The manual dispatch and typed input are the release decision. GitHub will proceed without a second approval unless reviewers are configured later.

Set these environment secrets:

| Secret | Purpose |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token allowed to deploy Workers and read/write Worker settings |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account id |
| `PRODUCTION_TELEGRAM_BOT_TOKEN` | Production Telegram bot token |
| `PRODUCTION_TELEGRAM_WEBHOOK_SECRET` | Production Telegram webhook `secret_token`; must match the Cloudflare `TELEGRAM_WEBHOOK_SECRET` on `payment-bot` |
| `PRODUCTION_CF_ACCESS_CLIENT_ID` | Cloudflare Access service-token client id required for production smoke tests |
| `PRODUCTION_CF_ACCESS_CLIENT_SECRET` | Cloudflare Access service-token client secret required for production smoke tests |

Set these environment variables:

| Variable | Example |
|---|---|
| `PRODUCTION_CHARGE_GENERATOR_URL` | `https://charge-generator.<subdomain>.workers.dev` |
| `PRODUCTION_PAYMENT_BOT_URL` | `https://payment-bot.<subdomain>.workers.dev` |

Do not store Airtable PATs, Discord webhooks, or Telegram bot tokens as plaintext GitHub variables.

The current production Worker URLs are protected by Cloudflare Access. Create an Access service token, allow that token in the relevant Access application policies with action `Service Auth`, and set both `PRODUCTION_CF_ACCESS_CLIENT_ID` and `PRODUCTION_CF_ACCESS_CLIENT_SECRET`. The production smoke test always sends those headers to `/health`. Manual `/run` calls to the same hostname must also include those Access headers in addition to `Authorization: Bearer <RUN_TOKEN>`.

Production has three distinct authentication layers:

| Layer | Used by | What it proves |
|---|---|---|
| Cloudflare Access `Allow` policy with an email selector | Browser sessions | The signed-in human is allowed to reach the Worker hostname |
| Cloudflare Access `Service Auth` policy with a service token | CI smoke tests and scripted calls | The automated caller is allowed to reach the Worker hostname |
| Worker `RUN_TOKEN` bearer check | Manual `/run` only | The caller intentionally has permission to execute the mutating charge-generation job |

Keep `RUN_TOKEN` even though production already uses Cloudflare Access. The Access policies decide whether a request can reach the Worker; `RUN_TOKEN` decides whether a request that reached the Worker may trigger `/run`. This prevents an authenticated browser session or a broad service-token policy from accidentally executing charge generation.

## Cloudflare Production Secrets

These production Worker secrets should already exist. If rotating or setting them up from scratch, use:

For `charge-generator`:

```bash
cd charge-generator
npx wrangler secret put AIRTABLE_TOKEN --env=""
npx wrangler secret put DISCORD_WEBHOOK_URL --env=""
npx wrangler secret put RUN_TOKEN --env=""
```

For `payment-bot`:

```bash
cd payment-worker
npx wrangler secret put TELEGRAM_BOT_TOKEN --env=""
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET --env=""
npx wrangler secret put AIRTABLE_TOKEN --env=""
npx wrangler secret put AUTHORIZED_USER_ID --env=""
```

`--env=""` deliberately targets the top-level production Wrangler configuration.

For manual `charge-generator` production reruns behind Cloudflare Access, send both authentication layers:

```bash
curl \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Authorization: Bearer $RUN_TOKEN" \
  "$PRODUCTION_CHARGE_GENERATOR_URL/run"
```

Debug Access separately before triggering `/run`:

```bash
curl --include \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  "$PRODUCTION_CHARGE_GENERATOR_URL/health"
```

This must return `200` before `/run` can work. A `302` here means the Access service token is missing, wrong, expired, or not included by a `Service Auth` policy on the Access application.

If `/health` returns `200` with the Access headers but `/run` still returns `302`, check for a separate or more-specific Cloudflare Access application/path policy protecting `/run`. Add the same service token to that `/run` policy with action `Service Auth`.

## Deployment Flow

The production workflow does:

1. Confirm it is running from `refs/heads/main`.
2. Confirm the manual input is exactly `deploy-production`.
3. Wait for GitHub Environment `production` approval if reviewers are configured.
4. Install dependencies.
5. Run `npm run typecheck`.
6. Run `npm run lint --if-present`.
7. Run `npm run test`.
8. Run `npm run build`.
9. Run `npm run build:production`.
10. Deploy `charge-generator` to production.
11. Deploy `payment-bot` to production.
12. Register the production Telegram webhook to `PRODUCTION_PAYMENT_BOT_URL`.
13. Smoke test both production `/health` endpoints with Cloudflare Access service-token headers.
14. Verify Telegram webhook registration with `getWebhookInfo`.

## Manual Run

From GitHub Actions:

1. Open `deploy-production`.
2. Choose `Run workflow`.
3. Select branch `main`.
4. Enter `deploy-production`.
5. Confirm the run is on the reviewed SHA. If environment reviewers are configured, obtain their approval. Monitor both deploy steps, health checks and webhook verification.

From the GitHub CLI:

```bash
gh workflow run deploy-production.yml --ref main -f confirm=deploy-production
```

## Local Verification

Before running production deployment:

```bash
npm run typecheck
npm run lint
npm run test
npm run build
npm run build:staging
npm run build:production
```

Direct Wrangler or local production deployment can bypass GitHub checks. Use the GitHub workflow for releases. Access for direct configuration and recovery remains unchanged.

## Closed production builds

The ordinary manual workflow checks both Workers’ settings before deploying either. A nonempty production environment variable `PRODUCTION_MAINTENANCE`, unreadable metadata, missing Airtable bindings or any protected installation blocks it. Keep the manual main-only gate, environment approval, Access policies and external deploy hold. Never bypass them with direct Wrangler deploys.

[Release preparation](../scripts/production-release.ts) is offline. `guardRelease` requires the expected single active versions, closed and drained Workers and zero pending updates. `closedConfigs` prepares matched configurations for fixed Airtable, fixed D1 or an emergency stop. Review the protected account, commit, database, manifest, production bot username, webhook URL, portfolio flag, session KV, ConfirmLock migration, service binding, secrets, notification destination and UTC schedule. Provision required secrets separately. D1 rejects an Airtable credential. Keep the existing table mappings on the Airtable pair. Both Workers require the same Rent Changes table. The bot also requires a distinct Properties table. Neither mapping may reuse a built-in table ID. The Workers check these IDs locally before opening. Preserve the bot menu and never discard pending Telegram updates.

The [disposable-pair test](../scripts/test/production-cutover.test.ts) builds all six bundles with Wrangler dry runs. A future guarded installation must keep traffic fenced independently, update the bot owner before the generator, then verify both actual versions, bindings, routes and schedules. Use the [separate manual workflow](#manual-d1-cutover) for the journal pair. The emergency pair refuses ingress and scheduled work independently of the gate and database. It cannot cancel work already admitted.

On guarded builds only, protect `/__maintenance` with Access and a dedicated shared `PRODUCTION_CONTROL` bearer secret of at least 32 characters. GET on the bot returns generation, claims and release identity. POST `close` with the observed generation prevents new claims. Wait for zero active claims. Closing an already drained pair invalidates any concurrent opening by advancing the generation. Read the latest generation before proceeding. The generator endpoint is read-only. The archive-backed pair must reach the same [independent archive](runbook.md#independent-recovery-archive) at the current D1 journal sequence. Supply `ARCHIVE_URL`, `ARCHIVE_TOKEN` and `ARCHIVE_KEY` separately to both archive builds. Never put these in generated configs or staging. A separately approved `open` requires the exact generation, release SHA, botVersion, billingVersion, database and manifest. Both sides must agree on the gate and dataset. Telegram must report the expected webhook and an empty queue. A nonempty queue blocks opening. Follow the [pending message procedure](runbook.md#pending-messages) before retrying. Do not let the maintenance window exceed verified retention.

Changing databases requires a new closed pair. Every opening advances the session generation. [Reconcile before returning to Airtable](runbook.md#production-recovery-rehearsal). Never reopen on a health response alone.

## Manual D1 cutover

[Production cutover](../.github/workflows/cutover-production.yml) is manual, main-only and uses the protected production environment and the ordinary release lock. A merge still deploys staging only. The journal builds have no archive dependency and cannot be selected by a request. Do not use the ordinary Airtable release workflow for this transition.

**Before any dispatch**, keep the external deployment hold, Access and webhook protections in place. Obtain approval for the window and exact main SHA. Preserve the current Worker versions, configuration and credentials for recovery. Freeze direct writers, hold webhook delivery without discarding updates, suspend billing and drain old requests outside both Workers. Confirm the previous jobs have finished. Record any uncertain outcomes. The workflow cannot establish this external freeze.

In the production GitHub environment, set `PRODUCTION_MAINTENANCE` to `frozen` only after confirming the hold. This also blocks the ordinary workflow. Use the existing account, Cloudflare deploy token, bot URL and Access credentials plus a dedicated `PRODUCTION_CONTROL` secret of at least 32 characters. Protect both maintenance paths with Access. The generator uses the same workers.dev subdomain as the bot. Keep the queue and backup keys out of GitHub.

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
