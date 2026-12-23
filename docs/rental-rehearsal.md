# Rental snapshot rehearsal

This is an offline migration rehearsal. The Workers still use Airtable. No live schema, deployed binding, selector, release workflow or live destination is changed by these tools. CI uses fictional records only. A successful local comparison is evidence about that snapshot alone. The recovery helper checks the entire restored dataset plus one approved receipt, so unrelated edits block recovery.

## Offline verification

From the repository root with Node 22 and `npm ci`, run:

```sh
npm run typecheck
npm test -- export-rental-data.test import-d1.test reconcile-databases.test property-utilities.test
```

Miniflare creates all seven tables from the versioned SQL migrations. The snapshot tests add computed fields and a dated rent decision to the [shared fictional rentals](../packages/database/test/walkthrough.ts).

| Check | Evidence |
|---|---|
| M02 | Reject unknown format or source, inconsistent passes, repeated offsets, schema or data drift, missing files and unsafe destinations. |
| M03 | Resume after each of seven entity boundaries. A matching repeat writes no records. A different manifest or a changed partial load cannot be certified. |
| M04 | Detect wrong owners even for equal receipts, one cent, changed IDs, timestamps, links and notes. Trial comparison requires explicit one-to-one creation-step pairs. |
| M05 | Compare simulated Airtable rollups, Health, status, credits and overdue days at a fixed business date. Hosted formula verification remains separate. |
| M08 | Restore the synthetic original, simulate one extra D1 receipt and recover it twice into a disposable in-memory copy. Verify one linked payment, the balance and unchanged original. This is not a live rollback procedure. |

## Local command interface

Use a private, non-symlink directory outside the repository, owned by the operator and accessible only to that account (mode 0700). The input file must be private (0600). Use absolute physical paths. The following commands assume an already authorised snapshot. They do not fetch any live records.

```sh
node --import tsx scripts/import-d1.ts --validate "$PRIVATE_DIR/snapshot.json"
node --import tsx scripts/import-d1.ts --local "$PRIVATE_DIR/snapshot.json" "$PRIVATE_DIR" rehearsal-one
node --import tsx scripts/reconcile-databases.ts "$PRIVATE_DIR/snapshot.json" "$PRIVATE_DIR" rehearsal-one
```

- Validation checks the version, staging identity, timestamps, checksums, field mappings, monetary precision, relationship ownership, historical billing rules, computed values and forward billing. Stop on any error.
- The importer accepts a local name beginning with `rehearsal-` and a fresh directory or a previously marked rehearsal. It has no remote mode and needs no credentials. Never point it at an existing application database.
- Installation and marking the destination unavailable happen in one transaction. Each bounded insert batch advances a cursor in the same transaction. Resume with exactly the same snapshot and name. If review is required, preserve the interrupted destination and use a fresh name for corrected data.
- Only a reconciled, unchanged revision can leave quarantine. Verification checks the exact manifest, installed SQL definitions, completion marker, and cursor. It compares the D1 reader’s grouped reminders, room occupancy and monthly preview with expectations from the source. Billing uses the UTC capture timestamp and reminders use the Melbourne day. No Worker is routed to it. Comparisons check source IDs and creation times exactly. Generated trial IDs are compared separately using an explicit pairing. User notes are never ignored.
- Output is limited to counts, categories and status. A failed command exits nonzero. Never publish a snapshot, record values, credential or raw error in CI, Discord or a PR. The operator owns retention. Remove disposable targets after review and keep the protected source only through the approved recovery window.

## Read-only exporter for a future approved staging exercise

Do not run this as part of development, CI, deployment or a routine staging smoke test. Obtain explicit approval, verify recovery and pause writes, automation and billing first. Use a separately provisioned staging-only token with read access to records and schema, supplied via `STAGING_RENT_READ_TOKEN`. Never use the production token.

```sh
node --import tsx scripts/export-rental-data.ts "$STAGING_BASE_ID" "$PRIVATE_DIR/snapshot.json"
node --import tsx scripts/export-rental-data.ts "$STAGING_BASE_ID" "$PRIVATE_DIR/snapshot.json" --verify-fresh
```

The exporter checks the exact staging base, disallows redirects, performs two paginated GET passes, sorts records by ID and compares the results. It requests only mapped and derived fields on each record page. The new file contains those values, their schema, creation times, supported links and SHA-256 checksums. A checksum detects accidental modification. It does not authenticate the operator or source. Two matching passes cannot prove a provider returned every page if both passes omit the same records. Compare source counts separately and keep the source quiescent. Recheck freshness immediately before a future trial. A change to supported data, a different Melbourne business day or age over 24 hours requires a fresh comparison or snapshot. Edits confined to the Airtable-only fields do not invalidate a new snapshot.

## Property utilities and deferred fields

Local D1 schema version 2 adds four nullable text columns to `properties`. The snapshot file format remains version 1. Use a fresh local target name for an older rehearsal. A paused version 2 import resumes only against the same snapshot and schema. The application still uses Airtable.

| Airtable property field | Local column |
|---|---|
| Gas | `gas` |
| Electricity | `electricity` |
| Internet | `internet` |
| Water | `water` |

Preserve the original single-line text, including leading zeroes, punctuation and whitespace. A missing value becomes SQL NULL and an empty string remains empty. Reconciliation checks each property and column individually. Only counts and field categories appear in reports. Utility details are excluded from Telegram's property projection.

The separate `Tenancies.Bond` field is deferred. Never convert it into a charge. Existing `Charges` rows of type `Bond`, including valid historical bonds with a period, retain their original IDs, dates, amounts and linked receipts. New bonds remain periodless.

**Keep the original Airtable base accessible.** The [exporter](../scripts/export-rental-data.ts) excludes the following fields from new snapshots even when populated. It rejects unexpected fields. The [import mapping](../scripts/rental-snapshot.ts) contains only supported fields.

The exclusion is specific to each table. For example, tenant and payment notes still migrate, as do room status and charge status. Reconciliation covers the supported data only. A snapshot cannot restore the original base in full.

| Table | Deferred fields |
|---|---|
| Properties | Council, Max Residents, Status |
| Tenants | Phone, Emergency Contact, Languages, ID_Documents |
| Rooms | Notes |
| Tenancies | Bond, Notes |
| Charges | Notes |
| Payments | Receipt, Incoming_Transactions |

## Boundaries before live use

Existing files are not rewritten. Older snapshots can contain deferred values. Their original checksums are verified before those fields are ignored. Keep those files protected and use a fresh filtered snapshot and a fresh rehearsal name for new comparisons. Never retire the original base or remove deferred values as part of this process.

Before a live trial, compare the [source schema](../scripts/check-airtable-schema.ts), [reads](../packages/database-airtable/src/store.ts) and [writes](../packages/database-airtable/src/writes.ts) with the full field inventory. Check missing and multiple links, Unicode room codes, labels, receipts and balances. Inventory related tables, views, attachments and incoming transactions. D1 has no replacement for external automations or Health and overdue reports.

Reject ambiguous financial ownership, unsupported charge types, duplicate rental periods and invalid rent history. The formula checks use a common business date and model the tenancy overdue rollup as the maximum overdue days. Confirm live rollup settings, account time boundaries, manual overrides, credits, external reports and automation separately. Investigate differences without editing the original or silently filling missing values. A real staging export, import, recovery, remote target or switch requires a later decision.

## Production snapshot checks

[The production importer](../scripts/live-migration.ts) takes an injected database and a separately approved frozen export. It has no network client or remote CLI. Keep private materials outside the checkout. See [fictional inputs](../scripts/test/production-fixture.ts).

1. Supply a trusted Ed25519 public key, allowed source and target, reviewed release and independently observed destination account, name, ID and zero Worker bindings. Verify the handle belongs to this database before passing it in. Use a fresh `rent-production-*` target. Never relabel a review copy. Keep the signing and import credentials out of both Workers.
2. The operator signs the UTF-8 hex digest of the run. It binds the run ID, release, schema, identities, capture time, Melbourne day, call ceiling and digest of normalized rows, independent ID inventory and approved exception IDs. A fresh read would require a separate authorization. Wrap each transport attempt in one shared `limitedReads` budget, including pagination, schema and verification. Do not hide retries inside the transport.
3. `stageProduction` checks identity, inventory and business rules before installation. Only explicitly listed expired agreements without bills may lack rent. Historical zero rent bills and linked zero receipts require individual approval. New financial writes must be positive. Keep deferred fields in the source. The production schema adds journal protections without modifying staging migrations.
4. The importer copies signed inputs before starting asynchronous work. On interruption, use the same signed run and verify the existing prefix. An orphan write context or existing journal entry blocks sealing. Stop on drift. The version remains unavailable until all rows, relationships, balances, reminders and generation previews match at one revision. Record the manifest, baseline digest, counts and revision privately. A repeat before any new write must insert zero rows. Keep the original source, approved corrections and resulting baseline separately.

A handle and metadata supplied by a caller cannot prove the provider account or the completeness of an external inventory. Independent discovery and a fresh freeze check remain release prerequisites.

### Verified cutover backup

For the [manual journal release](production-cicd.md#manual-d1-cutover), use a fresh unbound production target with both production migrations. Retain the separately verified full original base, attachments and deferred fields. The encrypted journal backup covers the seven imported tables only.

1. In a separately authorized private operator session, call `stageProduction` with the verified destination handle and fresh signed input. Save its result, including the baseline digest and revision. Repeat before opening and require zero inserts. A review copy or an expired export cannot be substituted.
2. Take `readRecovery(db)` and use `saveCheckpoint(privateDirectory, snapshot, key)` with an independent 32-byte key. Preserve the encrypted file and key separately, copy the backup outside D1 and restore it on a disposable target. Confirm counts, links, cents, utilities, bond history, reminders and the next billing forecast.
3. Call [`confirmBackup(db, imported, file, key)`](../scripts/cutover-backup.ts) against the exact protected file and verified import result. It decrypts and compares every business row, requires an unchanged revision and empty journal, and registers the encrypted file digest once. Rechecking the same file is safe. A different backup cannot replace it. Retain the returned `backup` and `importRelease` for the workflow.

The operator supplies the authenticated D1 handle. Application Workers and the deployment workflow never receive the import credential or the backup key.
