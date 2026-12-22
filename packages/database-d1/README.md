# Local D1 rental store

This local implementation of the [rental contract](../database/src/store.ts) uses disposable databases. Vitest supplies `LOCAL_RENT` and the [offline rehearsal](../../docs/rental-rehearsal.md) uses Miniflare. Only the [staging trial](../../docs/staging-cicd.md#deployment-flow) can bind a remote database. Production remains isolated.

## Reproduce

Use Node 22 and `npm ci` at the repository root. Tests use [fictional rentals](../database/test/walkthrough.ts) and require no credentials.

| Command | What it checks |
|---|---|
| `npm test -- packages/database-d1 store-contract.test.ts` | Schema, shared contracts, atomicity, stale writes, replay, billing and query counts |
| `npm run test:walkthrough` | The same 11 Telegram journeys and 3 repeated January billing scenarios on each backend |
| `npm test -- verified-reads local-performance` | [Verified reads](../../docs/rental-parity.md#verified-reads), failed admission, fresh state and query counts |
| `npm test -- d1-recovery.test.ts` | Failed notification after commit and unavailable payment storage |
| `npm test -- packages/database-d1/test/scale.test.ts` | Local query plans, row counts, size and statement budgets |

The Workers test pool applies [versioned migrations](https://developers.cloudflare.com/d1/reference/migrations/) to local D1. Test isolation supplies an empty database for each case. The upgrade tests add the four nullable property utility columns to a populated version 1 fixture, then test interruption and rollback with a separate test-only migration. The store refuses missing or incompatible schema versions. The installed Workers test pool warns that it uses the 2024-12-30 compatibility fallback for the requested 2026-04-26 date. Local results cannot certify a hosted runtime.

## Rental data

| Source | Local representation and exceptions |
|---|---|
| Properties | `properties` stores original ID, name, rental mode and optional Gas, Electricity, Internet and Water text. Utility details stay out of bot reads. Names may repeat. Rooms link back by property. A whole-property save creates its space atomically. |
| Rooms | `rooms` retains code, optional property, default rent and status. Codes including archived ones are unique under SQLite NOCASE. Its built-in folding is ASCII only. Preserve Maintenance and Archived when deriving physical occupancy from agreement dates. |
| Tenants | `tenants` keeps IDs, names and optional notes. Duplicate names stay separate. Identity documents and attachment storage are outside this adapter. |
| Tenancies | `tenancies` keeps label, optional room and tenant, dates, frequency, due day and baseline monthly cents. One room and renter per supported agreement. A room and a renter can each have many historical agreements. Billing includes the end date while physical departure frees the room that day. |
| Charges | `charges` links to one tenancy. Preserve the due date separately from period. Unique rent coverage excludes bonds. New bonds have no period. Shared scheduling rules reject invalid or ambiguous active data while keeping legitimate historical cross-month bills and older bonds. |
| Payments | `payments` links each immutable receipt to one bill, preserving paid date, amount, method, label and notes. Multiple receipts are supported. A tenancy with receipts cannot be reassigned to a different renter. |
| Rent Changes | `rent_changes` keeps all seven business fields plus ID and creation time. A one-off or restore links to a charge owned by the same tenancy. A new decision advances the recording timestamp even under a frozen clock. The original monthly baseline is unchanged. |

Store monetary values as integer AUD cents. Keep date-only business values separate from UTC creation time. The caller supplies the Melbourne business date. New IDs are short alphanumeric `rec` references. Existing IDs are text keys. Reverse links are queried from children. Payment inserts maintain a verified paid total on each charge so the outstanding index can skip paid history. Compute balance as amount less receipts and sum each bill once for a tenancy. Local status uses paid, overdue, partial and due in that precedence. Overpayments retain a negative balance. The exact live credit policy remains unverified.

See [field coverage and live import prerequisites](../../docs/rental-rehearsal.md#property-utilities-and-deferred-fields) before using any real data.

## Save and recovery semantics

- Open one store per update or billing run. The first read pins a revision. A [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/) checks that revision, reserves the reviewed operation ID and applies the dependent statements together. A failed condition affecting zero rows forces a constraint failure. This rolls back the operation and its entire write set.
- Interactive edits conservatively require review again after any intervening business write. The journal holds a request fingerprint and confirmed IDs and cents. An identical replay returns the original result. A different payload with the same key conflicts. After a missing response the adapter checks the journal and never automatically repeats the write. An unavailable result requires manual verification.
- Generation validates each candidate against the preview revision of its tenancy and inserts eligible bills as a set. A stale or invalid item conflicts without suppressing unrelated valid candidates. A database-level failure can roll back the statement. The rent-only unique index prevents duplicate months from concurrent runs. After a missing batch response, one lookup checks the preallocated IDs, tenancy, due date, period and amount. Report unverifiable outcomes as uncertain. Discord delivery is separate.
- Existing bot authentication, confirmation claims and timing limits still apply. D1 tests use the same commands with local KV and Durable Objects. They verify callback sizes, receipt references and recovery copy. No control route or new bot command is added.

## Local capacity evidence

Synthetic workload with 100 tenancies, 12,000 bills and 11,800 receipts. These are local measurements, not production latency or an account-wide forecast.

| Measurement | Local result |
|---|---:|
| Database with indexes before next generation | 4,296,704 bytes |
| Outstanding query across all tenancies | 200 rows read for 200 results |
| One tenancy's outstanding query | 3 rows read for 2 results, down from 121 before the partial index |
| Preview and issue 100 monthly bills | 6 prepared statements, 900 rows written by the generation batch |
| Maximum move-in with revalidation, four rent bills and bond | 23 prepared statements |

The scale test checks the query planner's selected indexes and counts each prepared statement separately, including statements inside a batch. It excludes fixture seeding and inspection. The index measurement covers the bill query only. Listing all balances, portfolio history and the generation snapshot can read historical rows. New billing rows and index/trigger maintenance consume write quota. Recheck [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and [pricing](https://developers.cloudflare.com/d1/platform/pricing/) before remote work. The Free allowance checked for this exercise was 50 queries per invocation, 500 MB per database, 5 million rows read and 100,000 rows written daily. Hosted latency, account-wide headroom and larger workloads still require separate verification.
