# D1 reads and scale

Run these checks from the repository root with Node 22 and `npm ci`. They need no credentials. All records are fictional.

| Case | Local check |
|---|---|
| P01, P05 | Follow every Telegram history page forward and back across 120 receipts. |
| P02, P03 | Load 100 tenancies, 12,000 bills and 11,800 receipts. The reminder must deliver 200 open bills in order, subtotal $189,900. [D1 scale tests](../packages/database-d1/test/scale.test.ts) also inspect query plans. |
| P04 | Confirm four rents and one bond in a maximum move-in. The [deadline tests](../payment-worker/test/integration/handoff.test.ts) simulate slow reads and check that a save is refused when too little time is left. |
| P06 | Repeat reads with stable results. |

## Verified reads

The bot reads the revision and requested rows in one SQL statement. Each result depends on a matching manifest, sealed import, both schema versions and the installed schema. A valid empty result still carries its revision. The adapter consumes each result once for the matching query and parameters. Later requests load fresh records. Saves retain the revision check.

Run `npm test -- verified-reads`. The bot tests cover the reminder, payment tenant picker, charge tap and private portfolio home. Commands addressed to this bot use the same query as plain commands. An unfinished portfolio edit blocks the payment picker, and an active payment picker blocks opening the portfolio. Both rejections verify the dataset without fetching rental rows or changing the session.

Each of those reads must take one D1 query. Selector, session and message operations are separate. The tests establish no hosted latency claim.

## Capacity

The scale tests hold billing and the largest move-in under the [D1 limit](https://developers.cloudflare.com/d1/platform/limits/) of 50 queries per invocation. They also check the database stays well under 500 MB. Check [D1 daily allowances](https://developers.cloudflare.com/d1/platform/pricing/) and [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/) against hosted usage separately.

## Hosted read results

The 22 December 2026 comparison used 30 fictional samples per path across four reads. Over 120 matched reads the Airtable median was 356.2 ms. Native D1 measured 110.5 ms from the client (69% lower) and 82.0 ms inside the Worker. Only the client comparison includes the round trip. It fell just short of the 70% target. These numbers do not measure Telegram delivery, payment writes or scheduled billing. No production records were used.
