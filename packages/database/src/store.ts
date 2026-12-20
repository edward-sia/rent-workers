import type {
  Arrival, BillingSnapshot, Charge, Departure, Portfolio, Property, PropertyEdit, ReadHooks,
  Receipt, RentBill, RentDecision, Room, RoomEdit, Row, SaveResult, Tenancy,
} from './types';

/** A single webhook update or generation run owns the store. Never share it across requests. */
export interface RentalStore {
  readPortfolio(today: string): Portfolio;
  readRooms(): Promise<{ rooms: Row<Room>[]; agreements: Row<Tenancy>[]; properties: Row<Property>[] }>;
  listRooms(roomId?: string): Promise<Row<Room>[]>;
  findTenants(name: string): Promise<string[]>;
  listActiveTenancies(today: string): Promise<Row<Tenancy>[]>;
  listMoveOutCharges(endDate: string, tenancyId: string): Promise<Row<Charge>[]>;
  reminderLabels(hooks: ReadHooks): Promise<Row<Tenancy>[]>;
  listOutstanding(query: { purpose: 'pay' | 'reminder'; tenancyId?: string; today: string }, hooks?: ReadHooks): Promise<Row<Charge>[]>;
  listPaymentTenancies(today: string): Promise<Row<Tenancy>[]>;
  getPaymentTenancy(id: string): Promise<Tenancy | undefined>;
  getTenantName(id: string): Promise<string | undefined>;
  getCharge(id: string): Promise<Charge | undefined>;
  reviewPayment(chargeId: string, tenancyId: string): Promise<{ charge?: Charge; tenancy?: Tenancy }>;
  recordPayment(input: Receipt): Promise<SaveResult>;
  moveIn(input: Arrival): Promise<SaveResult>;
  moveOut(input: Departure): Promise<SaveResult>;
  saveProperty(input: PropertyEdit): Promise<SaveResult>;
  saveRoom(input: RoomEdit): Promise<SaveResult>;
  applyRentDecision(input: RentDecision): Promise<SaveResult>;
  readGeneration(period: string): Promise<BillingSnapshot>;
  /** Optional set-based generation, with one outcome per input bill in order. */
  generateRents?(bills: RentBill[]): Promise<SaveResult[]>;
  generateRent(bill: RentBill): Promise<SaveResult>;
}
