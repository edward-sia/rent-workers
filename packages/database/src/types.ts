import type { PlannedCharge, RentChange } from '@rent/tenancy';

// Preserve the existing read projections, including missing fields and multiple links.
// The names and dollar amounts here are consumed by the original rules and screens.
export interface Row<T> { id: string; fields: T; createdTime?: string }
export interface Tenancy {
  Label: string; 'Monthly Rent'?: number; 'Start Date'?: string; 'End Date'?: string;
  'Due Day'?: number; Balance?: number; Room?: string[]; Tenant?: string[]; Frequency?: string;
}
export interface Charge {
  Label: string; Period?: string; 'Due Date'?: string; Amount?: number; Balance?: number;
  Status?: 'Due' | 'Unpaid' | 'Partial' | 'Paid' | 'Overdue'; Type?: string;
  Tenancy?: string[]; Payments?: string[];
}
export interface Property { Name: string; 'Rental Mode': 'Entire property' | 'By room' | 'By unit' }
export interface Room {
  Code: string; 'Default Rent'?: number; Property?: string[];
  Status?: 'Vacant' | 'Occupied' | 'Maintenance' | 'Archived';
}
export interface Tenant { Name: string; Notes?: string }
export interface Payment {
  Label: string; Charge?: string[]; Amount?: number; 'Paid Date'?: string; Method?: string; Notes?: string;
}

export interface ReadHooks {
  onRetry?: () => void;
  onTimeout?: (details: { page: number; attempt: number; headersReceived: boolean }) => void;
}
export interface Portfolio {
  properties(): Promise<Row<Property>[]>;
  rooms(): Promise<Row<Room>[]>;
  tenancies(): Promise<Row<Tenancy>[]>;
  renters(): Promise<Row<Tenant>[]>;
  charges(): Promise<Row<Charge>[]>;
  changes(): Promise<Array<RentChange & { id: string }>>;
  payments(): Promise<Row<Payment>[]>;
}
export interface BillingSnapshot {
  tenancies: Row<Tenancy>[];
  existing: Row<Charge>[];
  changes?: RentChange[];
}

// The caller re-reads and authorises the operation before claiming it. The keys
// represent the reviewed and revalidated state. They do not replace ConfirmLock.
export interface Review {
  operationId: string;
  expected: string;
  current: string;
}
interface Effects {
  /** Verified records in write order and their amounts when representable in whole cents. */
  ids: string[];
  amounts: { id: string; cents: number }[];
}
export type SaveResult = Effects & (
  | { status: 'committed' }
  | { status: 'unchanged' | 'conflict' | 'unknown'; error: Error }
  | { status: 'partial'; error: Error; uncertain: boolean }
);

export interface Receipt extends Review {
  expectedBalanceCents?: number;
  chargeId: string; amountCents: number; paidDate: string; method: string; label: string; notes: string;
}
export interface Arrival extends Review {
  name: string; tenantId?: string; notes?: string; roomId: string; label: string;
  // Preserve legacy move-in amounts without adding a new rounding policy.
  monthlyRent: number; start: string; dueDay: number; bills: PlannedCharge[];
  roomStatus?: 'Vacant' | 'Occupied'; bond: number;
}
export interface Departure extends Review {
  tenancyId: string; endDate: string; room?: { id: string; status: 'Vacant' | 'Occupied' };
}
export interface NewRoom { code: string; rentCents: number }
export type PropertyEdit = Review & (
  | { kind: 'rename'; id: string; name: string }
  | { kind: 'addProperty'; name: string; mode: Property['Rental Mode']; room?: NewRoom }
);
export type RoomEdit = Review & { propertyId: string } & (
  | { kind: 'addRoom'; room: NewRoom }
  | { kind: 'editRoom'; id: string; patch: { code: string } | { rentCents: number } | { status: 'Archived' | 'Vacant' } }
);
export interface RentBill {
  tenancyId: string; tenancyLabel: string; period: string; dueDate: string; amountCents: number;
  /** Legacy generation historically passed unrounded values through. */
  legacyAmount?: number;
}
export interface RentDecision extends Review {
  change: Omit<RentChange, 'createdTime' | 'id'>;
  updates: { id: string; due: string; previousCents?: number; newCents: number }[];
  missing: RentBill[];
}
