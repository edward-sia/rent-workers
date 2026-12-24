# Staging migration sequence

Sanitized historical extract. The [design](../specs/2026-12-20-airtable-to-d1-staging-design.md) describes the original switch.

1. Freeze the baseline. Add regression coverage for payment precision, uncertain outcomes and overlapping billing.
2. Move both Workers behind RentalStore while preserving user-visible behavior.
3. Verify indexed D1 queries, constraints and atomic writes locally.
4. Import fictional snapshots, repeat the load, interrupt it and reconcile all records.
5. Exercise shared selection, pause, drain, replay protection and recovery.
6. Compare the [paired journeys and workloads](../../rental-parity.md). Separate database, Worker and end-to-end time.
7. Rehearse isolated fictional traffic and rollback. Keep the live migration separately approved.

The [regression matrix](../../regression-coverage.md) and [walkthrough scenarios](../../runbook.md#automated-portfolio-walkthrough) retain the test inventory. Current staging uses [fictional D1](../../staging-cicd.md).
