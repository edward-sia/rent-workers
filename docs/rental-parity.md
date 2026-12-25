# Do the rental stores agree?

Run these checks from the repository root with Node 22 and `npm ci`. They need no credentials. All records are fictional.

| Command | Evidence |
|---|---|
| `npm run test:walkthrough` | Each of the 14 journeys runs independently on both stores. |
| `npm run test:parity` | Matched journeys, financial edge cases, scale, negative controls and the offline benchmark. |
| `npm run benchmark:local` | Aggregate timings and D1 usage for a single synthetic workload. |
| `npm test` | Full suite, including the shared tenancy rules and provider-specific checks. |

## What is compared

The [shared steps](../payment-worker/test/integration/portfolio-scenarios.ts) check their own expected results. The [paired runner](../payment-worker/test/integration/database-parity.test.ts) also compares each input, Telegram message, button row, callback, write and ledger state after every action. This includes the three January branches, each scheduled twice. Each pair uses the same starting records and simulated time. Replaying W08 saves a $300 receipt on the selected $900 bill. Both reminders must show $600.

The comparator pairs generated records by table and creation order, rewrites their links consistently and matches callback nonces by first use. It preserves historical IDs, seeded times, notes and dated decisions. Generated database times can vary. Airtable links correspond to D1 record references and the baseline caption differs by provider. A deliberately swapped pair of equal receipts must fail despite identical totals.

A failed room update during move-in has distinct expected results. The Airtable simulation retains the confirmed tenant, tenancy and charge and reports the partial save. D1 rolls all three back. Replaying Confirm must add nothing. Lost payment responses exercise the existing manual Airtable check and D1 operation journal. The [legacy billing race](regression-coverage.md#safety-checks-and-one-deferred-billing-defect) remains an expected failure.

CI runs the entire suite once, then [checks the Vitest inventory](../scripts/check-parity-suite.ts) for missing suites, skips and unmatched financial or walkthrough names. Raw test reports stay on the runner.

## Workload and timing

| Case | Local check |
|---|---|
| P01, P05 | Follow every Telegram history page forward and back across 120 receipts. |
| P02, P03 | Load 100 tenancies, 12,000 bills and 11,800 receipts. Both reminder paths must deliver 200 open bills in order, subtotal $189,900. [D1 scale tests](../packages/database-d1/test/scale.test.ts) also inspect query plans. |
| P04 | Confirm four rents and one bond in a maximum move-in. The [deadline tests](../payment-worker/test/integration/handoff.test.ts) simulate slow reads and check that a save is refused when too little time is left. Verify the 50-second deadline on hosted Workers before acceptance. |
| P06 | Repeat reads with stable results. Use a fresh financial fixture for every payment and billing sample. |

The [local runner](../scripts/test/measure-local.ts) exercises the rental adapters and a local SQLite selector. Airtable requests are intercepted in memory. D1 uses Miniflare. Local delivery is JSON encoding and decoding. Database time includes selector calls, schema checks and application work on the measured path. It excludes seeding, switching and the independent state check. The portfolio path includes the Airtable adapter's existing request spacing. The two transports have different overhead. **Local results cannot establish a hosted speedup.**

## Verified reads

The D1 trial reads the revision and requested rows in one SQL statement. Each result depends on a matching manifest, sealed import, both schema versions and the installed schema. A valid empty result still carries its revision. The adapter consumes each result once for the matching query and parameters. Later requests load fresh records. Saves retain the revision check.

Run `npm test -- verified-reads local-performance`. The bot tests cover the reminder, payment tenant picker, charge tap and private portfolio home. Commands addressed to this bot use the same query as plain commands. An unfinished portfolio edit blocks the payment picker, and an active payment picker blocks opening the portfolio. Both rejections verify the dataset without fetching rental rows or changing the session.

The paired workload requires one D1 query and zero rental writes for each of 120 D1 read samples. Selector, session and message operations are separate. The test establishes no hosted latency claim.

## Protected staging evidence

No command in this guide sends staging requests. Only collect live evidence after separate approval and verification of isolated, equivalent copies. Preserve the original base. Never use the billing endpoint for a preview.

```sh
PRIVATE_DIR="$(mktemp -d)"
PRIVATE_DIR="$(cd "$PRIVATE_DIR" && pwd -P)"
npm run benchmark:compare -- --template "$PRIVATE_DIR/run.json"
npm run benchmark:compare -- --compare "$PRIVATE_DIR/run.json"
```

The first command creates an owner-only template without overwriting existing files. Populate it before comparison. The comparator rejects incomplete inputs, unexpected fields, a changed workload or mismatched evidence. Keep files out of the checkout, CI logs and chat. Share only the aggregate report.

1. Record the reviewed 40-character commit, shared snapshot checksum and maximum observed D1 size in bytes. Use the same business date and scheduled time on both sides. Capture the inactive store before and after each trial. Preserve independent reconciliation evidence.
2. Follow the generated order, alternating which backend starts each round. Use 30 samples per store for each read and five for each write path, 260 observations in total. Restore each numbered write fixture independently. Round one is the first observation, with repeats reported separately. A first call alone does not establish a cold isolate.
3. Set `observed` from verified routing. Enter HTTP `status` and independent application `success` including delivery. Use status zero for a transport failure. Retain failures and use nulls for unobserved timings or hashes. Record the SHA-256 digests of the canonical response and resulting records in `response` and `records`. Never include raw receipts, identifiers or messages. Check actual ownership and use consistent generated-ID mappings.
4. Record `selectorMs` and `storeMs` separately, with no double counting. Use elapsed wall time for parallel reads. Measure Telegram or Discord in `deliveryMs` and end-to-end time in `totalMs`. Report D1 calls, rows read and rows written including index and trigger work. Use zeros for D1 counters on Airtable. Record any fallback as a failure.
5. Review sample counts, errors, first and repeat timings, median, nearest-rank p95 and all p95 regressions. The tool withholds the speed comparison on mismatches. A successful report alone never authorizes activation or release.

| Path | D1 median target including selector |
|---|---|
| Reminder and tenant list | Each below 200 ms |
| Charge selection | Below 150 ms |
| Initial portfolio | Below 300 ms |
| Payment | Below 250 ms |
| Monthly generation | Faster than matched Airtable generation |
| Fixed six-path mix | At least 70% lower median than A |

## Capacity

The report estimates the measured workload's share of [D1 Free daily allowances](https://developers.cloudflare.com/d1/platform/pricing/) of five million rows read and 100,000 written. It checks [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) of 50 calls per invocation, counting a batch once, and 500 MB per database. It excludes fixture setup and other applications.

Before live adoption, include imports, reconciliation and other account activity in the daily projection. Check account storage and database count, [selector usage](https://developers.cloudflare.com/durable-objects/platform/pricing/), [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/) and independent recovery beyond the seven-day D1 Free history. Hosted measurements, capacity headroom and recovery remain pending.

## Hosted read results

The 22 December 2026 comparison used 30 fictional samples per path across four reads. Over 120 matched reads the previous median was 356.2 ms. Native D1 measured 110.5 ms from the client (69% lower) and 82.0 ms inside the Worker. Only the client comparison includes the round trip. It fell just short of the 70% target. These numbers do not measure Telegram delivery, payment writes or scheduled billing. No production records were used.
