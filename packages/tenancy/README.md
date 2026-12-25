# @rent/tenancy

Pure rules for due dates, rent charges and tenancy dates. `charge-generator` and `payment-worker` both use it.

The package does no I/O. It has no database client, no `fetch`, no KV, and no clock. Callers pass today's date in, so every function gives the same answer for the same input and can be tested without mocks.

## What It Holds

| File | Exports | What they do |
|---|---|---|
| `src/due-date.ts` | `resolveDueDate` | Picks a tenancy's due date for a month: `Due Day` if set (1 to 28), else the day of `Start Date` capped at 28, else the 1st. |
| `src/dates.ts` | `periodOf`, `addMonths`, `daysInMonth`, `addDaysISO`, `endOfMonthISO` | Date arithmetic on `YYYY-MM-DD` dates and `YYYY-MM` periods. |
| `src/rent-charge.ts` | `buildRentCharge` | Builds the Charges fields for one month of rent. |
| `src/charge-window.ts` | `isWithinTenancy` | True when a due date falls inside `Start Date` to `End Date`. Both bounds are inclusive. A missing bound means no limit on that side. |
| `src/move-in.ts` | `tenancyLabel`, `dueDayFor`, `partMonthAmount`, `checkStartDate`, `generatedThrough`, `planMoveInCharges` | Rules for `/movein`: the tenancy label, the due day for each first-payment option, the part-month amount (rent x 12 / 365 per day), the 60-day limit on how far back a start date may be, and which charges to create. |
| `src/occupancy.ts` | `occupancy`, `vacantDays` | Departure frees a space that day. Count full vacant days strictly between stays. Reject overlap and show a handover warning in the caller when the dates match. |
| `src/rates.ts` | `resolveSchedule`, `effectiveRent`, `hasOverride`, `regularDue`, `nextDueDates`, `eligibleBill`, `previewRentChange` | Resolve one agreement's recorded decisions and review changes in integer AUD cents. |
| `src/move-out.ts` | `checkEndDate`, `chargesAfter`, `owedThrough` | Rules for `/moveout`: the end date may not be before the start date, which charges fall due after the end date, and how much is owed up to the end date. |

`planMoveInCharges` always returns the first charge. It adds one regular charge per month after that, up to the last month the charge generator has already covered. The generator runs on the 15th (UTC), so that month is the current one before the 15th and the next one from the 15th onward (`generatedThrough`).

## Rent reviews

Pass all linked bills and decisions for one agreement. Preserve missing bill types as an empty string. Supply the Melbourne date for eligibility and the UTC date for the generation cutoff. A review with conflicts contains no writes. Rebuild it at confirmation. The caller must check ownership, receipts and the available request time before saving.

For each date, the latest recorded Ongoing decision sets a rate and Cancel removes that boundary. For each bill, One-off and Restore act independently. Equal recording times on one target need manual review. The baseline stays unchanged. A cancellation uses the remaining schedule even if an older cancellation recorded another amount.

A review lists affected issued bills, missing periods already due for generation, the next bill if any, and the next independent rate. Changing a schedule stops at that boundary. Restore and Cancel may remove a decision even when the resulting amount is identical. Entering an unchanged replacement amount is rejected. For Telegram, a period and due month may differ if both precede the current Melbourne month. The generator uses its target month as the boundary. Keep checking calendar validity, duplicate periods, ownership and decision links. A mismatch touching the boundary or a later month still requires review.

Keep new bonds periodless. Exclude a legacy Bond with a period from rent coverage only when its link is valid and both its period and due month are valid and strictly earlier than the relevant month. Keep its record, balance and receipts intact. Telegram uses the current Melbourne month. Generation uses its target month. Duplicate Rent rows and rent decisions linked to bonds still fail validation.

The move-in convention identifies part-month first rent by a start after day one and subsequent rent on day one. Verify unusual legacy agreements before adoption. Full first rent uses the actual start date even after day 28. Physical departure and inclusive billing remain separate.

## Rule For Contributors

Keep due-date, charge and tenancy rules here, and keep this package free of I/O. Code that reads or writes Telegram or KV belongs in a Worker. Database code belongs in `@rent/database-d1`.

## Usage

```ts
import { isWithinTenancy, resolveDueDate } from '@rent/tenancy';

const dueDate = resolveDueDate({ 'Due Day': 5 }, 2026, '12'); // '2026-12-05'
isWithinTenancy(dueDate, { 'Start Date': '2026-06-01', 'End Date': '2026-11-30' }); // false
```

## Tests

```bash
npm run test -- packages/tenancy
```

Tests live in `test/`, one file per source file.
