export type RidePricingStatus = 'DRAFT' | 'ACTIVE' | 'INACTIVE';

export interface RidePricingConfig {
  id: string;
  version: number;
  name: string;
  hourly_rate_paise: number;
  pickup_rate_paise_per_min: number;
  pickup_calculation_type: 'estimated';
  day_halt_enabled: boolean;
  day_halt_amount_paise: number;
  day_halt_charge_type: 'per_event';
  partial_minute_policy: 'exact';
  currency: string;
  status: RidePricingStatus;
  notes: string | null;
  effective_from: string | null;
  effective_until: string | null;
  created_by: string | null;
  created_by_name?: string | null;
  activated_by: string | null;
  deactivated_by: string | null;
  created_at: string;
  updated_at: string;
}

/** Fields an admin may set on a draft. Rates are immutable once a version has been activated. */
export interface RidePricingInput {
  name: string;
  hourly_rate_paise: number;
  pickup_rate_paise_per_min: number;
  day_halt_enabled: boolean;
  day_halt_amount_paise: number;
  notes?: string | null;
}

export interface LegacyPricingState {
  enabled: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

export interface RidePricingAuditEntry {
  id: string;
  config_id: string | null;
  action: string;
  actor_id: string | null;
  actor_name?: string | null;
  before: any;
  after: any;
  created_at: string;
}
