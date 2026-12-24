import type { SessionStore } from './session';
import type { RentalStore } from '@rent/database';
import type { FirstPaymentOption, PlannedCharge } from '@rent/tenancy';
import type { PortfolioState } from './portfolio-view';
import type { ConfirmLock } from './confirm-lock';

// ── Cloudflare Worker env bindings ───────────────────────
export type RentalTable = 'TENANTS' | 'TENANCIES' | 'ROOMS' | 'CHARGES' | 'PAYMENTS';

export interface Env {
  generation?: number;
  trackStore?: (store: RentalStore) => RentalStore;
  rentalStore?: () => RentalStore;
  PORTFOLIO_ENABLED?: string;
  comparison?: {
    store: () => RentalStore;
    properties: boolean;
    rentChanges: boolean;
    link: (table: RentalTable, id: string | null, label: string) => string;
  };
  TELEGRAM_BOT_USERNAME?: string;
  TELEGRAM_BOT_TOKEN: string;   // from @BotFather
  TELEGRAM_WEBHOOK_SECRET: string;
  AUTHORIZED_USER_ID: string;  // your Telegram numeric user ID
  SESSION_KV: SessionStore;
  CONFIRM_LOCK: DurableObjectNamespace<ConfirmLock>; // one Confirm write per operation
}

// ── Wizard session — persisted in KV between Telegram messages ──
export type WizardStep =
  | 'idle'
  | 'portfolio'
  | 'select_charge'
  | 'enter_amount'
  | 'select_method'
  | 'select_date'
  | 'enter_date'
  | 'confirm'
  | 'mo_select_date'
  | 'mo_enter_date'
  | 'mo_confirm'
  | 'mi_select_room'
  | 'mi_enter_name'
  | 'mi_choose_tenant'
  | 'mi_enter_notes'
  | 'mi_enter_rent'
  | 'mi_select_start'
  | 'mi_enter_start'
  | 'mi_select_first'
  | 'mi_enter_first_amount'
  | 'mi_enter_bond'
  | 'mi_confirm'
  | 'saving';

export type Flow = 'portfolio' | 'pay' | 'movein' | 'moveout';

export interface SessionChoice {
  roomCode?: string;
  label: string;
  startDate?: string;
  roomId?: string;
  defaultRent?: number;
  occupied?: boolean;
}

export interface WizardSession {
  privateChatId?: number;
  roomPropertyId?: string;
  roomReview?: string;
  roomAction?: 'Vacant' | 'Occupied' | 'preserve';
  handoverAllowed?: boolean;
  tenantMatches?: string[];
  portfolio?: PortfolioState;
  step: WizardStep;
  flow?: Flow;
  tenancyId?: string;
  tenancyLabel?: string;
  chargeId?: string;
  chargeLabel?: string;
  chargeBalance?: number;   // outstanding on selected charge
  amount?: number;
  method?: string;          // "Cash" | "Bank Transfer"
  date?: string;            // YYYY-MM-DD

  // Set when a confirm screen is shown. Its Confirm button carries the same ID.
  opId?: string;

  // move-out
  endDate?: string;
  startDate?: string;
  roomId?: string;
  roomCode?: string;

  // move-in
  roomOccupied?: boolean;
  defaultRent?: number;
  tenantId?: string;
  tenantName?: string;
  tenantNotes?: string;
  monthlyRent?: number;
  firstOption?: FirstPaymentOption;
  firstAmount?: number;
  bond?: number;            // 0 means no bond
  plannedCharges?: PlannedCharge[]; // the charges the confirm screen showed

  // list picks, keyed by the short id used in callback data
  choices?: Record<string, SessionChoice>;
}
