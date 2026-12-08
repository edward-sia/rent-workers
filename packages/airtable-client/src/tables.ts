export const TABLES = {
  TENANCIES: 'tblvVmo12VikITRH6',
  CHARGES:   'tblNCw6ZxspNxiKCu',
  PAYMENTS:  'tbl8Zl9C9fzBDPllu',
  TENANTS:   'tblsesIqj1VuokNcP',
  ROOMS:     'tblBrzawaTuwahBQg',
} as const;

export type TableId = typeof TABLES[keyof typeof TABLES];

export interface PortfolioTableEnv {
  PROPERTIES_TABLE_ID?: string;
  RENT_CHANGES_TABLE_ID?: string;
}

function configuredTable(id: string): string {
  if (!/^tbl[A-Za-z0-9]{14}$/.test(id) || Object.values(TABLES).some(existing => existing === id)) {
    throw new Error('Invalid or overlapping Airtable portfolio table ID');
  }
  return id;
}

/** The generator only needs rent history, including when management is disabled. */
export function rentChangesTable(env: Pick<PortfolioTableEnv, 'RENT_CHANGES_TABLE_ID'>): string | undefined {
  return env.RENT_CHANGES_TABLE_ID === undefined ? undefined : configuredTable(env.RENT_CHANGES_TABLE_ID);
}

export function portfolioTables(env: PortfolioTableEnv) {
  const changes = rentChangesTable(env);
  const properties = env.PROPERTIES_TABLE_ID;
  if (properties === undefined && changes === undefined) return undefined;
  if (!properties || !changes || properties === changes) {
    throw new Error('Configure distinct Properties and Rent Changes table IDs together');
  }
  return { PROPERTIES: configuredTable(properties), RENT_CHANGES: changes };
}
