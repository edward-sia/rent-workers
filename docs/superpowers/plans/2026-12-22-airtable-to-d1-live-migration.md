# Live migration sequence

Sanitized historical extract from December 22. This document records the staged approvals. It grants no new access.

1. Freeze both writers, establish a verified full backup and agree exclusions.
2. Capture a consistent source snapshot. Validate IDs, links, amounts, dates, decisions and utilities. Isolate exceptions for owner review.
3. Prepare a fresh unbound candidate. Reconcile each table, financial totals, outstanding balances and the next billing preview. Keep review copies ineligible for promotion.
4. Recheck the freeze and latest source state, seal the final dataset and verify the encrypted backup.
5. Fence traffic, inspect pending messages and install both closed releases. Verify identities before admitting the bot, then approve scheduled billing separately.
6. Check real receipts and the next billing cycle before retiring old copies. After the first write recover forward from D1 and the journal. Preserve the original archive for deferred values.

See the [production procedure](../../production-cicd.md#manual-d1-cutover) and [recovery checks](../../runbook.md#journal-recovery-for-initial-cutover). Keep identifiers, exception records and operator evidence outside Git.
