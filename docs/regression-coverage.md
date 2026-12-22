# Rent regression baseline

On 20 December 2026 the unmodified [34ef09b](https://github.com/edward-sia/rent-workers/commit/34ef09b414e8ac9712a4f06db2bfb2a55cf10f1c) passed 535 tests in 42 files on Node 22.22.1. The 14 walkthroughs passed independently and are part of those 535. Type checking, lint and the Wrangler dry build passed. This is the offline Airtable baseline for PR 1. No database, Telegram, Discord or deployed Worker was contacted by the tests.

The [manifest](regression-baseline.tsv) preserves one row per original result, its layer, file and Vitest full name. E001–E038 cover generation, E039–E106 Airtable transport and schemas, E107–E206 shared tenancy rules, E207–E524 the payment Worker and E525–E535 operational checks. A name fixture is redacted and E224 marks the empty input explicitly. Repeated names in E064–E069 and E075–E083 follow the [parameter table order](https://github.com/edward-sia/rent-workers/blob/34ef09b414e8ac9712a4f06db2bfb2a55cf10f1c/packages/airtable-client/test/portfolio.test.ts#L25-L86). Compare occurrences as well as names.

Run `npm ci`, `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:walkthrough` and `npm run build` from the root. For discovery use `npm test -- --reporter=json` locally. Check every original file, suite, title, parameter row and status, then review additions separately. Do not commit raw reports or regenerate the baseline to hide a difference.

For the new Worker cases run `npm test -- billing-race financial-parity history-scale`. The clock is simulated. The walkthrough fixture skips provider spacing and computes linked balances independently. Separate deadline tests simulate request costs and retries. Elapsed Worker, Airtable and Telegram times require authorised staging measurements.

## Safety checks and one deferred billing defect

| Case | Reproduction and expected outcome | PR 1 outcome |
|---|---|---|
| C03 | Schedule and manually request the same month. Hold both charge reads at the same empty snapshot. Expect one January rent. | Two $900 creates for one lease. A sequential repeat succeeds without a duplicate. Do not overlap these jobs. |
| C06 | Commit a $100 payment but return HTTP 504. Expect verified success or a warning about an uncertain result. | The bot reports “Payment status uncertain” and asks the operator to check Airtable before any manual retry. Replaying the exact same Confirm preserves a single receipt. |
| F07 | Type `1.005` in /pay. Reject the amount or write exactly the reviewed cents. | The bot rejects the entry, accepts a corrected $1.01 and submits exactly $1.01. |

C03 is a deferred defect. CI runs the overlap scenario and prints a warning. Only its single-bill assertion uses Vitest `it.fails`. Setup, routing, bill contents and sequential reruns remain regular checks. An unexpected pass requires removing the marker and verifying the fix. [Check completion before manual generation](runbook.md#charge-generator-did-not-run-on-the-15th). For F06 the bot displays zero outstanding on a $901 payment against $900 and transmits $901. The simulated subtraction yields −$1. Confirm the live rollup and credit policy separately. Check records before retrying an uncertain write.

## Matched database checks

The [paired tests](rental-parity.md) reuse the original journeys and financial cases with disposable D1 storage. The original evidence below remains the Airtable baseline. Keep HTTP retries, formulas and provider-specific error behavior in their own suites.

## Forty regression scenarios

New tests carry the IDs below. E numbers refer to unchanged baseline tests. W01–W14 are E310–E323 in [walkthrough order](runbook.md#automated-portfolio-walkthrough). W12–W14 each run generation twice.

| ID | Offline evidence | What is verified |
|---|---|---|
| F01 | financial-parity | $900 unpaid in the charge, tenancy, reminder and picker. |
| F02 | financial-parity | Three linked $300 receipts give $600, $300 and zero owing. |
| F03 | financial-parity | $299.99 paid leaves $600.01. |
| F04 | financial-parity | Only the selected bill changes on each receipt. |
| F05 | financial-parity | Separate bond and rent with no double counting. |
| F06 | financial-parity | Overpayment preserved in full. See policy limitation above. |
| F07 | financial-parity, E493 | Invalid inputs and comparison of confirmed and posted precision. |
| F08 | financial-parity, E037, E172 | Existing adjusted amounts and old paid records are preserved. |
| F09 | financial-parity, W09 | Former debt remains payable after departure. |
| F10 | financial-parity, W10, E495 | Settlement clears the reminder, updates the active picker and removes a settled former tenant. |
| B01 | move-in | Leap day included in part-month rent using the existing 365-day divisor. |
| B02 | billing-race, W12–W14 | December to January year rollover and sequential rerun. |
| B03 | format, E180, E509 | Melbourne midnight, both DST transitions, overdue versus due today and UTC cutoffs. |
| B04 | E154–E155, E245 | Same-day conflict review, nine vacant days and prior debt. |
| B05 | E154, E293 | Future departure leaves the room occupied until applicable. |
| B06 | financial-parity | One room with former and current leases and equal debts. |
| B07 | E032–E034, E159–E171, E324 | Historical bonds, receipts and ambiguous overlap. |
| B08 | move-in | 16 January start at $1,200 monthly yields $631.23. |
| D01 | financial-parity, E241, E347–E348 | Same names, distinct IDs and rejection of a relink. |
| D02 | financial-parity, E114–E116, E509 | Optional type, missing bounds and invalid dates. |
| D03 | E034, E037, E344 | Broken or ambiguous links block unsafe billing. Import validation belongs to M02. |
| D04 | E034, E159–E170 | Conflicting rent periods are flagged without deleting source records. |
| D05 | financial-parity | Unicode, punctuation, currency parsing, escaped text and intact receipt labels. |
| D06 | E242–E243, E248, E254–E255, E330 | Maintenance, archived rooms, stale booking and restore. |
| D07 | E036–E037, E156–E158, E178–E182 | Dated ordering, ties, replacement, cancellation and restore. |
| D08 | E035, E172–E177 | Cross-month historical exceptions and invalid current coverage. |
| C01 | E256, E501 | Two taps on one operation record one payment. |
| C02 | financial-parity | Redeliver the exact Confirm update. One receipt. |
| C03 | billing-race | Concurrent cron and manual job. Expected failure above. |
| C04 | financial-parity, E334–E335, E347 | A separate receipt for one cent or a changed linked renter invalidates review. |
| C05 | handoff, E304–E306 | Stop at each of eight move-in writes. Verify completed links and remaining work. |
| C06 | financial-parity, E353 | Commit, simulate a lost response, verify operator feedback and replay without duplicating the create. |
| C07 | billing-race, E030 | Discord fails, recorded rent survives and rerun skips it. |
| C08 | handoff, E303–E306, E500 | Failure at save boundaries, status-only errors and uncertain outcomes. |
| P01 | history-scale | More than 100 linked charges and payments through paginated Airtable responses. |
| P02 | history-scale | 100 tenancies × 120 monthly bills in memory. Independently check $189,900 outstanding. |
| P03 | history-scale, E508–E516 | Every row and subtotal in order across messages under the Telegram limit. |
| P04 | E147, E240, E246, E521–E524 | Maximum move-in, retry budget, refusal before unsafe saves and 50-second deadline with eight seconds reserved. |
| P05 | history-scale | All 120 dated receipts once on forward navigation, exact pages on return. |
| P06 | financial-parity | Repeat picker, reminder and payment selection. Only confirmed saves write records. |

The manual portfolio checks also retain help and access restrictions, session isolation, handoff, cancellation, private browsing, payment and move-out checks (E245–E255, E310–E354, E362–E505). The new complete whole-property and unit saves supplement W02–W03. The historical $900 → $950 change, $850 override and restoration are exercised separately from generation. Phone rendering, live menus, actual field formulas and hosted performance remain unverified.

Three temporary fixture mutations independently broke B06 (move the former tenant's receipt to the current $900 bill), F03 (change $299.99 to $299.98) and C07 (add another January bill). The three checks passed again after removing only the mutations.

## Future acceptance matrix

These are planned failing tests for later PRs. They are excluded from the executable count. Each owner must write the failing case before implementing the corresponding feature. No selection, import or staging infrastructure exists in PR 1.

| ID | Owner | Fixture and required outcome |
|---|---|---|
| T01 | PR 5 | Initial OFF. Both Workers access Airtable only. |
| T02 | PR 5 | ON with verified target. Both Workers access D1 only. |
| T03 | PR 5 | OFF again. Each store keeps its own receipts. |
| T04 | PR 5 | Invalid, missing or inaccessible configured selector blocks all data access. Test first installation separately. |
| T05 | PR 5 | D1 unavailable during a save. Zero fallback writes. |
| T06 | PR 5 | Switch during review. Old payment confirmation rejected. |
| T07 | PR 5 | Hold a save in flight. Switching waits or refuses. |
| T08 | PR 5 | Hold scheduled or manual work open. Never split one run across stores. |
| T09 | PR 5 | Replay entry buttons, handoffs and text after A → B → A. No takeover or write. |
| T10 | PR 5 | Redeploy either Worker. Preserve selection and block version mismatch. |
| T11 | PR 5 | Race two switches and new requests. Only one switch wins and no operation spans stores. |
| T12 | PR 5 | Production configuration rejects D1 and control access offline. |
| M01 | PR 3 | Empty, older, repeated and interrupted schemas. Only the verified version may activate. |
| M02 | PR 4 | Omitted page, altered snapshot, source drift or wrong environment. Reject unsafe import. |
| M03 | PR 4 | Interrupt each entity group and repeat. Match fresh state without publishing partial data. |
| M04 | PR 4 | Swap receipts or alter a cent, timestamp, link or formula. Detect each field mismatch. |
| M05 | PR 4, PR 7 live | Compare settled formulas including Health, blanks, bonds and overrides against independent values. |
| M06 | PR 3 | Failed statement, stale independent review or zero-row condition leaves no dependent writes. |
| M07 | PR 5 | Crash or lose selector reply mid-deploy. Keep admissions paused and preserve queued updates. |
| M08 | PR 4, PR 7 rehearsal | Restore a disposable copy and reconcile the same B-only receipt twice. One linked payment. |
| M09 | PR 3 and PR 5 | Check A links, B references, denied controls and sanitised errors without leaking data. |
| M10 | PR 7 | Exercise both portfolio modes and all eight commands on an authorised staging phone. Production stays unchanged. |
