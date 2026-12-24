# Runbook

Operational notes for the productionized Workers.

## Rental data access

Both Workers use [D1](../packages/database-d1/README.md). Production uses the recovery journal. [Staging](staging-cicd.md) uses persistent fictional records. Keep the archived source, deferred data and verified backup private.

Use protected read-only GET `/__maintenance?verify=1` and `/health` for production. Check the installed pair, D1 identity, generation, billing state, queue, totals and journal progression against the last verified checkpoint. Use existing receipts and independent payment evidence for individual transactions. Record any missing evidence as pending. Never give the monitor database credentials or trigger a billing run as a probe.

For a partial or uncertain save, check the affected records and receipt IDs before manually retrying. Once D1 has changed, close both roles and recover forward from the verified backup and journal. Never reopen the frozen source as a writer.

Run `npm test -- store-contract.test.ts` to exercise these contracts offline. The [billing preview](../packages/database/src/generation.ts) uses the scheduled time and performs reads only. The authenticated `/run` route still saves charges and posts a summary.

## Local D1 rehearsal

Run `npm test -- packages/database-d1 store-contract.test.ts d1-recovery.test.ts` and `npm run test:walkthrough`. The [mapping, safety checks and measured budgets](../packages/database-d1/README.md) describe the disposable Vitest database. Run from the repository root without live credentials. The D1 walkthrough injects a fresh store for each update and uses local storage, synthetic records and intercepted Telegram and Discord requests. The Airtable walkthrough remains offline. No environment setup, remote migration or release is needed.

Run `npm test -- bot-username verified-reads local-performance` offline to check [single-statement trial reads](rental-parity.md#verified-reads). A failed dataset check stops dispatch. Reconcile the sealed snapshot before resuming. No binding, migration or activation step is required for the optimization.

A D1 conflict leaves the logical save unapplied. A missing acknowledgement requires checking the saved records before retrying. A D1 reference identifies a record. Staging uses the same save rules. Do not use the live generator to verify this test path.

## Rental snapshot tools

See [Rental snapshot rehearsal](rental-rehearsal.md) for the local commands, quarantine rules and Airtable-only fields. Only the synthetic tests belong in CI. Do not move staging data during a deployment check. A cleared local rehearsal does not enable a Worker or authorise a cutover.

Use a fresh rehearsal name for schema version 2. Never resume a version 1 import. Verify the four utility fields by property ID and check Bond charges and payment links. The [snapshot reader](../scripts/export-rental-data.ts) excludes [13 deferred fields](rental-rehearsal.md#property-utilities-and-deferred-fields), including `Tenancies.Bond`. Keep the original Airtable base accessible. Stop on unknown fields.

## Offline regression checks

See the [case matrix and baseline](regression-coverage.md) for full verification and known failures. Run `npm test -- financial-parity history-scale billing-race` for receipt precision, replay, long histories and overlapping generation. Keep manual generation separate from cron. If a payment response is lost, verify the receipt before attempting another save.

Run `npm run test:parity` to compare the matched Telegram, ledger and generator cases. See [rental parity and performance](rental-parity.md) for local measurements, the private evidence template and a list of checks that still require hosted testing.

## Automated portfolio walkthrough

Run this from the repository root after installing dependencies with `npm ci`.

```sh
npm run test:walkthrough
npm run test:walkthrough -- -t '09 move out'
```

The first command runs the whole walkthrough. The second runs one numbered case with its prerequisites. The normal `npm test` command discovers the same file in PR checks and in both GitHub deployment workflows. A failing test stops those workflows before their deploy steps. Cloudflare automatic production deployment is disabled. Verify the external settings in the [production guide](production-cicd.md) before merging.

The [suite](../payment-worker/test/integration/portfolio-lifecycle.test.ts) fixes the date at 9 December 2026. Every case starts with a fresh fictional base and local Worker storage. It sends authenticated webhook requests, follows the returned Telegram buttons and checks the writes after every interaction. An unexpected write during browsing, input, review or cancellation fails the case.

| Case | What a passing result establishes |
|---|---|
| 01 Browse | Existing rooms, receipts and history open without writes. |
| 02 Property | Demo Lane appears only after confirmation, with By room selected. |
| 03 Room | DEMO-R1 links to the property. Cancelling a second room preserves the first. |
| 04 Move in | Demo Alex gets a monthly agreement, one $900 December bill, an occupied room and no bond charge. |
| 05 Ongoing rent | January is scheduled at $950. December, the baseline and the room default stay at $900. |
| 06 One-off | December falls to $850 on the same bill. January remains $950. |
| 07 Reverse | Restore returns December to $900. Cancel removes the January increase. All four decisions remain linked. |
| 08 Partial payment | A typed $300 receipt leaves $600 in reminders. The bill is protected against further adjustments. |
| 09 Move out | The room becomes vacant. The ended agreement, receipt and $600 debt remain accessible. |
| 10 Settlement | The full-balance button records $600. The former tenant clears from reminders and the payment picker. |
| 11 Maintenance | Changing default rent, renaming, archiving and restoring preserve financial history. |

The full journey checks the original records after each step and ends with 2 properties, 4 rooms, 5 tenants, 5 tenancies, 16 charges, 6 payments and 4 rent decisions. Three additional cases run the 15 December generator twice on separate copies of the journey. Expect one $950 January bill after the discount, one $900 bill after cancellation, or no January bill after departure. Repeating a run must leave the same bills.

**If a case fails**, start with the earliest failing step named in the error. Later cases replay that step and can fail for the same reason. Compare the expected buttons, record links and writes with the intended behaviour before changing an assertion.

**Limits.** The [fixture](../payment-worker/test/integration/portfolio-lifecycle-fixture.ts) intercepts outbound requests, simulates the specific Airtable filters and rollups used here, and captures Telegram replies and Discord summaries. No service credentials or cleanup are needed. Keep the existing timing, failure and schema checks. Use staging to verify actual Airtable formulas and permissions, the Telegram menu and phone rendering, and deployment configuration. The walkthrough never sends a live message or creates a real bill.

## Telegram portfolio rollout

Use the private authorized chat. The staging bot enables management for fictional records. Production takes `portfolio` from the reviewed release configuration. Disabling management hides the entry point. Continue to read existing rent decisions and issued bills.

### Saving and recovery

One confirmation claims an operation before saving. Restart after an expired session. Check the actual outcome of an uncertain operation before opening a new wizard. Never replay a held Telegram update or clear a claim to force a second save.

### Telegram timing limits

The bot checks its remaining budget before claiming a save. A timeout during reply delivery can occur after a commit. Inspect receipts before trying again.

## Staging database switch

Staging is fixed to the fictional D1 dataset. The old switch exists only for offline comparisons.

### Inspect an interrupted operation

Check the role, operation, invocation reference and completion evidence. Do not replay writes. Keep uncertain claims paused until the matching transaction and any reply have been checked.

## Staging deploy failed

Follow the [paired staging checks](staging-cicd.md#check-or-recover).

## Production deploy failed

Stop at the failed step. Check active versions and bindings for both Workers. The latest uploaded settings can differ from the versions serving traffic. Confirm the journal database, release identity, gate and generation before resuming. Follow [guarded releases](production-cicd.md) and [pending messages](#pending-messages). Keep the source archive frozen.

## charge-generator did not run on the 15th

Production is scheduled at 00:00 UTC on the 15th to generate next month's rent. Check invocation logs, billing admission, period, issued bills and Discord delivery separately. Check the protected preview and journal against the expected tenancies, due dates, rent changes and amounts. Confirm one rent bill per eligible tenancy. Preserve bonds and existing bills.

Do not overlap a manual run with cron. A missing summary does not establish a missing run. Reconcile first and obtain approval before any manual write. Staging has no cron.

## Manual `/run` returns 401

Check the target, Access policy and environment-specific `RUN_TOKEN` privately. Use POST for an approved staging run. This endpoint creates records and sends a Discord notification. Use `/health` for a probe.

## All charges errored

Check D1 verification and the billing gate first. For a conflict, inspect tenancy links, prior coverage, rent history and period boundaries. Never change existing bills to make a retry succeed.

## Discord webhook failed

Check the destination and delivery status without logging the webhook. Confirm saved bills before deciding how to report the outcome. Do not trigger generation to retry a notification.

## Telegram bot returns 401 or stops responding

Verify the environment, webhook URL, secret and authorized user. Check delivery errors and pending count. Keep the queue intact. If the gate is closed, follow [recovery](#production-recovery-rehearsal).

## `/reminder` fails to load

Check the active binding, verified schema, gate and redacted Worker logs. A slow command logs `d1ReadMs` and `telegramMs` separately. A delivery failure can follow a successful read.

## `/reminder` output is empty or incorrect

Check the Melbourne date, positive outstanding balance, bill ownership and due date. Compare each bill with its linked receipts. A tenant can appear in both the overdue and next-14-day groups. Each group sorts by its earliest unpaid bill.

## Recording a full or partial payment

Start a fresh `/pay`, choose the tenant and bill, review the exact amount, date and method and confirm once. If the reply is uncertain, check D1 receipts and the outstanding balance against bank or cash evidence. Retry manually only after ruling out a committed payment. Never round fractional cents.

### How the payment list is ordered

The picker uses verified D1 reads. Selecting a tenant refreshes the list of charges before review.

Positive balances come first, ordered by the oldest unpaid or partially paid charge across all dates and charge types. Other tenants follow by their next regular rent date, including today in Melbourne, even if that date was prepaid. Missing dates sort last within each group. Ties use the tenant label.

If the Charges read fails, the list still opens with positive balances in label order. Check Worker logs for `sort by outstanding charges` and reopen `/pay` to refresh.

## `/pay` does not list a tenant

Check the tenancy dates, tenant link and outstanding balance. Ended tenancies that still owe money remain selectable. Reopen the wizard after correcting any record in a separate approved operation.

## `/moveout` and `/movein` workflows

### `/moveout`

Check the reviewed end date, linked room and any bills due after departure. A future departure keeps the room occupied until departure. Preserve archived and maintenance states. Review bond deductions separately.

### `/movein`

Check the selected tenant, room, start date, monthly rent, first charges and optional bond. Only Confirm can save. A new bond has no rental period.

## Finishing a half-done move-in

D1 saves the move-in in one transaction. Verify the entire tenant, tenancy, charges, room and bond set before retrying. Missing links or a partial set require investigation. Never fill gaps by hand as part of a retry.

## Fixing charges due after an end date

Issued charges remain visible. Inspect their periods, linked payments and rent decisions. Obtain approval for any correction. Never delete history to match a forecast.

## BotFather command list

Telegram shows the command menu from BotFather, not from the Worker. After adding `/movein` and `/moveout`, open @BotFather, send `/setcommands`, choose the bot, and send this text:

```text
portfolio - Manage properties and rent privately
pay - Record a tenant payment
reminder - Show overdue and upcoming payments
movein - Start a new tenancy
moveout - End a tenancy
help - Show available commands
cancel - Cancel current operation
```

Do this once for the production bot and once for the staging bot (`@ChwqueudciBot`). Only the menu needs it.

If plain commands work but addressed commands fail, compare the staging bot’s username with `TELEGRAM_BOT_USERNAME` in the fictional staging configuration. Store the username without the leading `@`. Run `npm test -- bot-username verified-reads staging-isolation` offline.

## Tests warn about compatibility date fallback

The current `@cloudflare/vitest-pool-workers` dependency bundles an older local Workers runtime and may warn that it falls back from the configured compatibility date during tests.

Current handling:

- Keep the warning visible.
- Trust `npm run build` / Wrangler dry-run for deploy bundling.
- Treat upgrading the Workers Vitest pool and Vitest major version as a separate tooling task.

## Documentation drift

When behavior, secrets, commands, file layout, or operational steps change, update the matching README / `AGENTS.md` in the same phase.

Do not wait for the final documentation sweep unless the change is purely editorial.

## Production recovery rehearsal

Keep live writes fenced. Follow the [closed-build checks](production-cicd.md#closed-production-builds). An interrupted claim stays visible while paused. Independently verify the invocation has ended, then use `confirm-termination` with the generation, role, claim token, invocation reference and `terminated: true`. Inspect the original records before `resolve` with generation, token and `inspected: true`. A notification error does not authorize another financial save.

1. Preserve the frozen source and the independently reconciled, [approved D1 baseline](rental-rehearsal.md#production-snapshot-checks). Apply approved corrections only to a disposable source copy. Unexplained source differences stop recovery.
2. [Read the frozen journal](../scripts/recover-live.ts) with `readRecovery`. Business mutations and ordered before/after records commit in the same batch. On a newly sealed target, a missing write context aborts the change even with `OR IGNORE`. Rebuild any earlier disposable target before testing this guard. Use `saveCheckpoint` for the snapshot and subsequent progress in a private directory outside Git. It creates a new encrypted file and refuses overwrite. Keep the 32-byte key separately and verify authenticated restoration.
3. Use `planRecovery` with the approved baseline, normalized frozen source, current D1 snapshot and expected manifest. Require complete replay and approve the resulting digest independently. `applyRecovery` simulates the reviewed changes on a disposable array. Supply explicit destination IDs for every create, retain the returned rows and mapping ledger together, then resume from that checkpoint. A second complete pass must apply zero effects. Stop on missing links, unexpected state or unclear acknowledgements. Never replay customer messages.
4. Do not reopen after D1 writes until independent encrypted storage, recovery of the interval after the last checkpoint, a timed full restore and the destination-specific write and verification procedure are proven. If any committed change is unaccounted for, remain closed. The offline helper has no live reverse-write transport.

### Journal recovery for initial cutover

Follow the [manual release steps](production-cicd.md#manual-d1-cutover). Each operation, including a billing batch, writes its business rows and journal entries in the same D1 transaction. The initial release does not wait for a second service. Keep the verified baseline and regular encrypted checkpoints outside D1. Between checkpoints, changes depend on the D1 journal. If both D1 and its recovery history are lost, later changes may be unrecoverable.

Close and drain on a discrepancy. Restore the [verified backup](rental-rehearsal.md#verified-cutover-backup) on a disposable copy and use `reconstruct(baseline, frozen.changes)` with the complete ordered journal. Compare every reconstructed row with the frozen state and inspect the first legitimate operation after each reopening. Prefer fixing forward in D1. If the journal is unavailable or incomplete, stay closed and reconcile independent receipts before proceeding. Never switch to the frozen original after writes without a separate reconciliation and decision.

### Independent recovery archive

Only the separate archive-backed D1 builds use this path. Each business write reserves the next position in a separate encrypted log. D1 returns the ordered changes in the same batch as the write. Both the operation and its changes must be recorded independently before the Worker reports success. The receiver allows one outstanding reservation. Contention or loss of confirmation can pause both Workers. Never retry a financial write automatically.

1. Before a separately approved installation, choose a durable host and backup location outside the D1 account. Keep one receiver per archive. Use a private directory outside Git, restricted to its owner. Generate a dedicated random 32-byte AES key as 64 lowercase hex characters in `ARCHIVE_KEY` and an independent bearer secret of at least 32 characters in `ARCHIVE_TOKEN`. Escrow the key separately from the receiver. Use a fixed HTTPS `ARCHIVE_URL` ending in `/append`.
2. With the pair closed, call [`initializeArchive`](../scripts/recovery-archive.ts) offline with a new file, the sealed `readRecovery` snapshot, the matching release configuration and the verified importer's baseline row digest. Supply the approved account, database, release and manifest. Rehearse `restoreArchive` against the original before opening. A changed endpoint, release or key requires a separately reconciled archive transition.
3. Transfer only the encrypted file to the receiver, with owner-only permissions. On Node 22.13+ with project dependencies installed, run `node --import tsx scripts/recovery-archive.ts "$ARCHIVE_FILE"` with only the bearer secret and optional `PORT`. The listener binds to loopback on port 8080 by default. Expose only POST `/append` behind authenticated TLS. Disable request logging, protect the host and test its offline backups. Each request has a 4.5-second Worker timeout. Rehearse with representative loads and real network latency before approval.
4. On failure, close and drain the pair. Verify the original invocation ended. Preserve the receiver file and an independent record of its latest committed sequence. On a restricted offline copy, `restoreArchive` decrypts and verifies the history and reconstructs business rows for `planRecovery`. Match the latest sequence and check for outstanding claims before relying on it. Keep full D1 backups and control records separately. The archive alone cannot detect an entire file replaced with an older valid copy.
5. A pending reservation blocks restoration and reopening. If D1 is unavailable, stay closed. Once available, freeze it, take a fresh `readRecovery` snapshot, and inspect the operation and row count from `reviewPending`. Compare the affected records, receipts and bills. Only after independent approval, call `resolvePending` offline with that same frozen snapshot and the reviewed digest. It repairs only the archive. Repeat recovery and verify the frozen D1 state before restoring the inspected copy to the stopped receiver. Resolve the Worker claim separately.

### Pending messages

Use a separate private directory, encryption key and verified bot identity for each maintenance window. [The helper](../scripts/pending-messages.ts) takes an injected reader and has no live Telegram transport. The test exercises fictional updates only.

1. Keep admission and billing closed. Preserve the webhook URL, secret reference, allowed update types and pending count. Before a separately authorized drain, stop webhook delivery with pending updates preserved. Confirm no other poller is running.
2. Follow [Telegram's update confirmation rules](https://core.telegram.org/bots/api#getupdates). Use `drainPending` with a read-only poller starting at the first unconfirmed update and a `holdMessage` callback. The next offset acknowledges the previous page only after every update is encrypted, flushed and verified. On interruption, restart at the first unconfirmed update using the same directory. Stop on conflicting duplicate IDs, storage errors or unknown ordering.
3. Review `readHeld` against the invocation log and receipts. Mark previously completed operations, expire old confirmations, and investigate uncertain saves. Record any missed payment separately for an authorized manual decision. Never feed these messages to the bot.
4. Restore the verified webhook without dropping updates. Recheck pending count while still closed. If anything arrived, repeat the drain and review. Only request a fresh command after a separately approved reopening. Keep billing fenced until its own reconciliation passes.

## Retiring legacy access and copies

These are separate operator changes. Merging the cleanup does not remove hosted credentials or databases.

1. Remove D1 privileges from the shared analytics token while keeping its unrelated analytics scopes. Verify access is denied without inspecting records. Keep Worker bindings and the deployment credential intact.
2. After confirming both active staging versions, remove `AIRTABLE_TOKEN` and `RENT_CHANGES_TABLE_ID` from both staging Workers and `PROPERTIES_TABLE_ID` from the staging bot. Check the resulting versions, both health responses, zero staging cron triggers and the retained webhook queue. Keep Telegram, Discord, run and operator secrets. Check repository and environment secret inventories separately for unused provider entries.
3. Check the first genuine receipts and the first scheduled billing cycle against balances, the forecast and journal. Keep production, the fictional staging database, independent backups and required recovery keys. Confirm ownership, active bindings and retention requirements before separately approving deletion of any inactive review, candidate or temporary copy.
4. Retain the frozen original base, attachments and 13 deferred fields. Keep the offline financial regression fixtures. Retire private working files only after restoring the retained backup and accounting for subsequent journal entries.
