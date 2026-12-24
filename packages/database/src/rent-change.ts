import { z } from 'zod';

export const link = z.string().regex(/^rec[A-Za-z0-9_-]+$/);
export const amount = z
  .number()
  .positive()
  .refine((value) => {
    const cents = Math.round(value * 100);
    return Number.isSafeInteger(cents) && cents / 100 === value;
  }, 'Expected a positive amount in whole cents');

export const RENT_CHANGE_TYPES = ['Ongoing', 'One-off', 'Cancel', 'Restore'] as const;
export const RentChangeSchema = z
  .object({
    'Effective Date': z.string().date(),
    Tenancy: z.array(link).length(1),
    Type: z.enum(RENT_CHANGE_TYPES),
    'Previous Amount': amount,
    'New Amount': amount,
    Charge: z.array(link).max(1).optional(),
    Reason: z.string().trim().optional(),
  })
  .superRefine((fields, ctx) => {
    const targetsBill = fields.Type === 'One-off' || fields.Type === 'Restore';
    if (Boolean(fields.Charge?.length) !== targetsBill) {
      ctx.addIssue({ code: 'custom', path: ['Charge'], message: 'Only One-off and Restore require a bill' });
    }
    if (targetsBill && !fields.Reason) {
      ctx.addIssue({ code: 'custom', path: ['Reason'], message: 'A bill adjustment requires a reason' });
    }
  });
