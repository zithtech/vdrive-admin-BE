// src/modules/finance/finance.validator.ts
import Joi from 'joi';

const paging = {
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  search: Joi.string().allow('').max(100).optional(),
};
const partyType = Joi.string().valid('CUSTOMER', 'DRIVER');
const reason = Joi.string().trim().min(5).max(500).required();

/**
 * Light checks here; the booking API validates every write fully (amount limits,
 * policy shape, ownership) and is the one that decides.
 */
export const FinanceValidation = {
  idParam: Joi.object({ id: Joi.string().uuid().required() }),
  partyParam: Joi.object({
    partyType: Joi.string().lowercase().valid('customer', 'driver').required(),
    partyId: Joi.string().uuid().required(),
  }),
  people: Joi.object({
    party_type: partyType.required(),
    search: Joi.string().trim().min(2).max(100).required(),
  }),
  penalties: Joi.object({
    ...paging,
    status: Joi.string()
      .valid('ALL', 'OUTSTANDING', 'PENDING_REVIEW', 'APPROVED', 'PARTIALLY_PAID', 'PAID', 'WAIVED', 'REJECTED', 'REVERSED')
      .default('ALL'),
    party_type: partyType.optional(),
    party_id: Joi.string().uuid().optional(),
  }),
  refunds: Joi.object({
    ...paging,
    status: Joi.string().valid('ALL', 'PENDING', 'CREDITED', 'REJECTED', 'FAILED').default('ALL'),
    party_type: partyType.optional(),
    party_id: Joi.string().uuid().optional(),
  }),
  cancellations: Joi.object({
    ...paging,
    decision: Joi.string().valid('ALL', 'NO_FEE', 'AUTO_APPROVED', 'NEEDS_REVIEW').default('ALL'),
    stage: Joi.string().valid('ALL', 'BEFORE_ACCEPT', 'AFTER_ACCEPT', 'AFTER_ARRIVAL', 'MID_TRIP').default('ALL'),
    cancelled_by: Joi.string().valid('ALL', 'USER', 'DRIVER', 'ADMIN', 'SYSTEM').default('ALL'),
    from: Joi.date().iso().optional(),
    to: Joi.date().iso().optional(),
  }),
  audit: Joi.object({
    page: paging.page,
    limit: paging.limit,
    entity_type: Joi.string().valid('ALL', 'penalty', 'refund', 'config', 'policy').default('ALL'),
    action: Joi.string().max(60).optional(),
  }),
  note: Joi.object({ note: Joi.string().trim().max(500).allow('').optional() }),
  reason: Joi.object({ reason }),
  createRefund: Joi.object({
    party_type: partyType.required(),
    party_id: Joi.string().uuid().required(),
    trip_id: Joi.string().uuid().allow(null).optional(),
    refund_paise: Joi.number().integer().min(1).max(10000000).required(),
    reason,
    idempotency_key: Joi.string().trim().min(8).max(100).required(),
    approve_now: Joi.boolean().default(false),
  }),
  updateConfig: Joi.object({
    enforcement_mode: Joi.string().valid('OFF', 'SHADOW', 'ENFORCE'),
    driver_min_balance_enabled: Joi.boolean(),
    driver_min_wallet_balance_paise: Joi.number().integer().min(0).max(10000000),
    admin_review_enabled: Joi.boolean(),
    reason,
  }).min(2),
  publishPolicy: Joi.object({
    rules: Joi.object().required(),
    change_note: reason,
  }),
};
