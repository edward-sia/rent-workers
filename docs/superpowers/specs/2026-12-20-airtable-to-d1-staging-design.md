# Rental database migration design

Sanitized extract of the December 20 design. The staging switch described here was a migration tool. See [current staging](../../staging-cicd.md) for operations.

Use one rental operations interface for the Telegram bot and scheduler. Keep review, authorization and confirmation at the Worker boundary. Preserve tenancy rules, linked IDs, exact cents, dates, receipts, historical bonds and issued bills. Transfer seven tables including four optional property utilities. Leave the deferred fields and attachments in the source archive.

Use identical fictional snapshots for isolated tests. Select a single store for each operation and share one selection across Workers. Pause and drain before switching. Fence stale sessions, preserve uncertain claims and never duplicate financial writes. Compare complete journeys, errors, balances and reruns before measuring latency. No dual writes.

See the [test matrix](../../regression-coverage.md), [database builder](../../production-cicd.md#building-a-production-database) and [comparison](../../rental-parity.md) for the retained evidence.
