import { z } from 'zod';
import type { AirtableRecord } from './client';

const link = z.string().regex(/^rec[A-Za-z0-9_-]+$/);
const amount = z.number().positive().refine(value => {
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && cents / 100 === value;
}, 'Expected a positive amount in whole cents');

export const TenancySchema = z.object({
  Label:          z.string(),
  'Monthly Rent': z.number().optional(),
  'Start Date':   z.string().optional(),
  'End Date':     z.string().optional(),
  'Due Day':      z.number().int().min(1).max(28).optional(),
  Balance:        z.number().optional(),
  Room:           z.array(z.string()).optional(),
  Tenant:         z.array(z.string()).optional(),
  Frequency:      z.string().optional(),
});
export type Tenancy = z.infer<typeof TenancySchema>;

export const ChargeSchema = z.object({
  Label:      z.string(),
  Period:     z.string().optional(),
  'Due Date': z.string().optional(),
  Amount:     z.number().optional(),
  Balance:    z.number().optional(),
  Status:     z.enum(['Due', 'Unpaid', 'Partial', 'Paid', 'Overdue']).optional(),
  Type:       z.string().optional(),
  Tenancy:    z.array(z.string()).optional(),
  Payments:   z.array(link).optional(),
});
export type Charge = z.infer<typeof ChargeSchema>;

export const PaymentSchema = z.object({
  Label:       z.string(),
  Charge:      z.array(z.string()).optional(),
  Amount:      z.number().optional(),
  'Paid Date': z.string().optional(),
  Method:      z.string().optional(),
  Notes:       z.string().optional(),
});
export type Payment = z.infer<typeof PaymentSchema>;

export const RoomSchema = z.object({
  Code:           z.string().trim().regex(/^\S+$/),
  'Default Rent': amount.optional(),
  Status:         z.enum(['Vacant', 'Occupied', 'Maintenance', 'Archived']).optional(),
  Property:       z.array(link).max(1).optional(),
});
export type Room = z.infer<typeof RoomSchema>;

export const TenantSchema = z.object({
  Name:  z.string(),
  Notes: z.string().optional(),
});
export type Tenant = z.infer<typeof TenantSchema>;

export const RENTAL_MODES = ['Entire property', 'By room', 'By unit'] as const;
export const RENT_CHANGE_TYPES = ['Ongoing', 'One-off', 'Cancel', 'Restore'] as const;

export const PropertySchema = z.object({
  Name: z.string().trim().min(1),
  'Rental Mode': z.enum(RENTAL_MODES),
});
export type Property = z.infer<typeof PropertySchema>;

export const RentChangeSchema = z.object({
  'Effective Date': z.string().date(),
  Tenancy: z.array(link).length(1),
  Type: z.enum(RENT_CHANGE_TYPES),
  'Previous Amount': amount,
  'New Amount': amount,
  Charge: z.array(link).max(1).optional(),
  Reason: z.string().trim().optional(),
}).superRefine((fields, ctx) => {
  const targetsBill = fields.Type === 'One-off' || fields.Type === 'Restore';
  if (Boolean(fields.Charge?.length) !== targetsBill) {
    ctx.addIssue({ code: 'custom', path: ['Charge'], message: 'Only One-off and Restore require a bill' });
  }
  if (targetsBill && !fields.Reason) {
    ctx.addIssue({ code: 'custom', path: ['Reason'], message: 'A bill adjustment requires a reason' });
  }
});
export type RentChange = z.infer<typeof RentChangeSchema>;

/** Cross-check the bill's tenancy and date against the linked records in the caller. */
export function toRentChange(record: AirtableRecord<RentChange>) {
  const fields = RentChangeSchema.parse(record.fields);
  const chargeId = fields.Charge?.[0];
  return {
    id: link.parse(record.id),
    createdTime: z.string().datetime().parse(record.createdTime),
    effectiveDate: fields['Effective Date'],
    tenancyId: fields.Tenancy[0]!,
    type: fields.Type,
    previousCents: Math.round(fields['Previous Amount'] * 100),
    newCents: Math.round(fields['New Amount'] * 100),
    ...(chargeId ? { chargeId } : {}),
    ...(fields.Reason ? { reason: fields.Reason } : {}),
  };
}
