import { walkthrough } from './walkthrough';

const ROOMS = 'tblBrzawaTuwahBQg';
const TENANTS = 'tblsesIqj1VuokNcP';
const TENANCIES = 'tblvVmo12VikITRH6';
const CHARGES = 'tblNCw6ZxspNxiKCu';
const PAYMENTS = 'tbl8Zl9C9fzBDPllu';
export const PROPERTIES = 'tblProperties0001';
export const CHANGES = 'tblRentChanges001';
export const tableIds = {
  Properties: PROPERTIES, Rooms: ROOMS, Tenants: TENANTS, Tenancies: TENANCIES,
  Charges: CHARGES, Payments: PAYMENTS, 'Rent Changes': CHANGES,
};
export const order: string[] = Object.values(tableIds);
type Fields = Record<string, string | number | string[] | undefined>;
type Row = { id: string; fields: Fields; createdTime?: string };
export function startingRecords(): Record<string, Row[]> {
  const data = walkthrough();
  return {
    [PROPERTIES]: data.properties,
    [ROOMS]: data.rooms,
    [TENANTS]: data.tenants,
    [TENANCIES]: data.tenancies,
    [CHARGES]: data.charges,
    [PAYMENTS]: data.payments,
    [CHANGES]: [],
  };
}
