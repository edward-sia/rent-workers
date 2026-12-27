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
| `fence` | Publishes maintenance builds, bot first. Both reject work and the generator has no cron. Confirm both are closed. `install` stops if either Worker still has a binding that starts with `AIRTABLE_`, `ARCHIVE_` or `RENT_`. Keep Telegram, authorized user, Discord and run secrets. |
| `install` | Requires both maintenance markers and the [registered backup](#verified-cutover-backup). Installs the journal pair, checks D1 bindings and verifies readiness. Cloudflare can serve the old build briefly after publishing, so the readiness check runs up to 12 times, five seconds apart. Nothing is published twice. The scheduled trigger is configured but the gate blocks all work. Installation cannot open either role. |
| `verify` | Reads metadata and protected readiness only. Compare private counts, financial totals, journal length and next-month forecast against the signed baseline and current changes. A first opening requires the approved initial revision, zero new journal entries and an empty queue. |
| `open` | After owner approval, opens bot operations, advances the generation and leaves billing blocked. Verify the first legitimate payment or other operation with the journal. Never send a test payment. |
| `enable-billing` | After separate approval of the current UTC forecast, opens the manual and scheduled billing paths. It does not run a job. Check missed periods independently. |
| `close` | Stops new work. Wait for active operations to finish and inspect uncertain outcomes. Reopening requires billing approval again. Keep the external hold available if the gate cannot respond. |

Before installation set `PRODUCTION_CUTOVER_CONFIG` to a JSON object containing the exact `account`, `database` UUID, `name` beginning with `rent-production-`, approved `manifest`, encrypted file digest `backup`, original `importRelease` SHA, production bot `username`, `webhook` URL ending in a slash and boolean `portfolio`. Restore the verified webhook with pending updates preserved while the pair is closed. Resolve [pending messages](runbook.md#pending-messages) before opening. The workflow never registers a webhook, sends messages, runs billing or transfers records.

GET `/__maintenance?verify=1` on each Worker with Access and the operator bearer token. The bot returns the seven table counts, billed and paid cents, journal length and queue size. The generator returns next month's UTC period, count, cents and conflicts. Workflow logs omit financial values. Confirm menu, operator identity, role secrets and notification destination independently. Keep the original source frozen after opening.

For a later release, run `close`, `fence`, `install`, `open` and `enable-billing` in that order with the new main SHA. Confirm active operations have finished after `close`. Keep the original data release, database, manifest and backup identity.

The gate accepts only the two versions it was opened with. Rotating a secret creates a new version. The gate then refuses that Worker until the pair is closed and opened again.

## Building a production database

[The builder](../scripts/production-database.ts) installs the schema, the rental rows and the journal triggers in an empty D1 database. Use it to replace a lost database from the [backup and journal](runbook.md#journal-recovery). It takes an injected database and has no network client or command line. Keep private materials outside the checkout. See the [fictional inputs](../scripts/test/production-fixture.ts) and the [rebuild test](../scripts/test/production-database.test.ts).

1. Supply a trusted Ed25519 public key, the source name, the reviewed release and the independently observed destination account, name, ID and zero Worker bindings. Verify the handle belongs to this database before passing it in. Use a fresh `rent-production-*` target. Never relabel a review copy. Keep the signing and database credentials out of both Workers.
2. The operator signs the UTF-8 hex digest of the run. It binds the run ID, release, schema, identities, capture time, Melbourne day and digest of the rows, independent ID inventory and approved exception IDs.
3. `stageProduction` checks identity, inventory and business rules before installation. Only explicitly listed expired agreements without bills may lack rent. Historical zero rent bills and linked zero receipts require individual approval. New financial writes must be positive.
4. On interruption, use the same signed run. The builder verifies the rows already loaded, then continues. An orphan write context or existing journal entry blocks sealing. Stop on drift. The version remains unavailable until all rows, relationships, balances, reminders and generation previews match at one revision. Record the manifest, baseline digest, counts and revision privately. A repeat before any new write must insert zero rows.

A handle and metadata supplied by a caller cannot prove the provider account or the completeness of an external inventory. Check both independently. A rebuilt database has a new manifest and backup digest, so the release configuration needs both.

### Verified cutover backup

For the [manual journal release](#manual-d1-cutover), use a fresh unbound production target with both production migrations. The encrypted backup covers the seven rental tables only.

1. In a separately authorized private operator session, call `stageProduction` with the verified destination handle and fresh signed input. Save its result, including the baseline digest and revision. Repeat before opening and require zero inserts. A review copy cannot be substituted.
2. Take `readRecovery(db)` and use `saveCheckpoint(privateDirectory, snapshot, key)` with an independent 32-byte key. Preserve the encrypted file and key separately, copy the backup outside D1 and restore it on a disposable target. Confirm counts, links, cents, utilities, bond history, reminders and the next billing forecast.
3. Call [`confirmBackup(db, imported, file, key)`](../scripts/cutover-backup.ts) against the exact protected file and verified result. It decrypts and compares every business row, requires an unchanged revision and empty journal, and registers the encrypted file digest once. Rechecking the same file is safe. A different backup cannot replace it. Retain the returned `backup` and `importRelease` for the workflow.

The operator supplies the authenticated D1 handle. Application Workers and the deployment workflow never receive the database credential or the backup key.
