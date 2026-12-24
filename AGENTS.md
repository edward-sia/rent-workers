# rent-workers Agent Notes

Production uses the D1 journal. [Continuous staging](docs/staging-cicd.md) uses the fictional D1 pair in `src/fictional.ts` in each Worker. Keep staging billing manual and staging records fictional. Treat Airtable setup and switch instructions below as historical references for offline tests only.

This is a TypeScript Cloudflare Workers monorepo. Prefer repo-root checks before claiming changes are done:

```bash
npm run typecheck
npm run lint
npm run test
npm run build
```

Use `npm run build:staging` after changing Wrangler environments or staging CI/CD.
Use `npm run build:production` after changing production deploy workflows or top-level Wrangler production config.

`charge-generator` owns scheduled rent charge creation and Discord notifications. Its worker-specific guidance lives in `charge-generator/AGENTS.md`.

`payment-worker` owns the Telegram payment-recording webhook, the `/pay` wizard, the read-only due-date-sorted `/reminder` outstanding-payment summary, the `/movein` and `/moveout` flows, and its staging KV binding. Its worker-specific guidance lives in `payment-worker/AGENTS.md`.

In `/pay`, list positive balances by earliest outstanding charge, then other tenancies by next scheduled rent date. Refresh charges on selection. Keep the outstanding balance shortcut and typed amounts on the same method, date and Confirm path. Reject fractional cents in `/pay`, including old Confirm sessions. Report uncertain creates and ask the operator to check Airtable before manually retrying.

Keep due-date, charge and tenancy rules in `packages/tenancy`; it stays free of I/O.

Route rental reads and saves through `RentalStore` in `packages/database`. Keep Airtable queries, response checks and ordered writes in `packages/database-airtable` and HTTP retries in `packages/airtable-client`. Preserve existing review keys, deadlines and partial-save messages.

Keep Airtable timeout retries in `packages/airtable-client`. The attempt includes reading the response body. GET and PATCH can retry. Send a create (POST) only once.
The payment Worker logs timeout warnings and a timing summary for slow `/reminder` commands. Keep the log fields limited to those listed in `payment-worker/AGENTS.md`.

`/movein` and `/moveout` live in `payment-worker/src/movein.ts` and `moveout.ts`. `/movein` also records the bond as a Charges record with `Type` = `Bond` and no `Period`, written last. Keep new bonds periodless. Exclude a legacy Bond with a period from rent coverage only when its link is valid and both its period and due month are valid and strictly earlier than the relevant month. Keep its record, balance and receipts intact.

A Confirm's Airtable writes must fit inside the bot's 50 s webhook timeout. `payment-worker/src/budget.ts` adds up the slowest move-in Confirm, and a test checks it. Update it when a Confirm gains an Airtable call.

When behavior, configuration, secrets, commands, file layout, or operations change, update the relevant README plus `docs/runbook.md` in the same change. Keep `CLAUDE.md` aligned with this file when adding agent-facing instructions.

Keep schema-check reports in GitHub Actions and Discord limited to a fixed description and the HTTP status when available. Field-level drift details belong in local output.

Use the [offline regression matrix](docs/regression-coverage.md) to compare test discovery against the original 535 cases. Keep existing IDs stable and report new safety failures explicitly.

Run `npm run test:walkthrough` for the offline Telegram rental lifecycle and January generator checks. Keep it discoverable by the root test suite. Run `npm run test:parity` for matched journeys and the [measurement checks](docs/rental-parity.md). Keep fixture differences explicit and never treat local timings as hosted evidence. When a flow changes, update its numbered assertions and the [walkthrough coverage](docs/runbook.md#automated-portfolio-walkthrough). Never use live credentials or records in these tests.

Use the shared `validateBillPeriod` rule for cross-month bills. Leave historical records alone. Use the manual GitHub Actions production workflow from the verified main revision after explicit release approval. Keep the Cloudflare production deploy trigger disabled. Check the [release controls](docs/production-cicd.md) before merging. Use the [guarded staging workflow](docs/staging-cicd.md) on reviewed main.

Keep `/portfolio` private and opt-in. Share due-date pricing in `packages/tenancy` between Telegram reviews and generation. Preserve Monthly Rent as the baseline and keep compatible readers active when management is disabled. See [rollout and recovery](docs/runbook.md#telegram-portfolio-rollout).

Use the fixed D1 entrypoints. Keep the two-store switch offline. Authenticate before admission and keep one ticket through all work, including scheduled billing. Track writes at the [store boundary](packages/database/src/selection.ts). Use a fresh selector stub for cleanup. Never retry a save or clear a live claim. [Confirm termination and inspect the original records](docs/runbook.md#inspect-an-interrupted-operation) before resolving abandoned work. Run `npm test -- staging-selector staging-isolation saving-session`, both walkthroughs and both environment dry builds. A failed required write must still roll back.

Run `npm test -- bot-username verified-reads local-performance` when changing [D1 trial reads](docs/rental-parity.md#verified-reads). Keep input values bound, verify the dataset in the same statement and scope results to one update. Check command targeting and session eligibility before requesting rental rows.

Keep [snapshot rehearsals](docs/rental-rehearsal.md) local and synthetic in tests. The staging-only exporter is read-only and separately authorised. Preserve private file checks, manifest identity, the incomplete-database guard, and redacted reports. Run `npm run typecheck` and `npm test -- export-rental-data.test import-d1.test reconcile-databases.test property-utilities.test` after changes.

Keep the 13 deferred fields in the original base. Handle exclusions in the [exporter](scripts/export-rental-data.ts) and reject unknown fields. Preserve Gas, Electricity, Internet and Water as private optional text. Keep them out of Telegram. Preserve Bond charges and linked payments without billing `Tenancies.Bond`.

Keep [production migration preparation](docs/production-cicd.md#closed-production-builds) separate from ordinary releases. Use fictional records, injected transports and dry builds. Run `npm test -- live-migration.test production-cutover.test recover-live.test independent-recovery pending-messages`. The [manual cutover](docs/production-cicd.md#manual-d1-cutover) uses fixed journal builds and a verified backup. Keep the independent archive mandatory on the separate archive builds. Run `npm test -- cutover-release production-cutover` after changing either gate. Never dispatch held updates. Preserve the signed inventory, fixed backends, shared gate, independent stop and transactional change journal. Test untracked `OR IGNORE` writes and validate rollback mappings with the adapter’s table helpers. Never use a review database as a production target.
