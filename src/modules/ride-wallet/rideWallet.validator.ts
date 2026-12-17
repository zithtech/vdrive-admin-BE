// src/modules/ride-wallet/rideWallet.validator.ts
import { Joi } from 'celebrate';

export const RideWalletValidation = {
  idParam: Joi.object({
    id: Joi.number().integer().positive().required(),
  }),

  driverIdParam: Joi.object({
    driverId: Joi.string().uuid().required(),
  }),

  createPlan: Joi.object({
    plan_name: Joi.string().trim().min(2).max(100).required(),
    description: Joi.string().trim().max(500).allow('', null).optional(),
    recharge_amount: Joi.number().positive().precision(2).required(),
    conversion_multiplier: Joi.number().positive().precision(2).optional().default(10),
    ride_value: Joi.number().positive().precision(2).optional(),
    is_active: Joi.boolean().optional().default(true),
    display_order: Joi.number().integer().min(0).optional().default(0),
  }),

  updatePlan: Joi.object({
    plan_name: Joi.string().trim().min(2).max(100).optional(),
    description: Joi.string().trim().max(500).allow('', null).optional(),
    recharge_amount: Joi.number().positive().precision(2).optional(),
    conversion_multiplier: Joi.number().positive().precision(2).optional(),
    ride_value: Joi.number().positive().precision(2).optional(),
    is_active: Joi.boolean().optional(),
    display_order: Joi.number().integer().min(0).optional(),
  }),

  toggleStatus: Joi.object({
    is_active: Joi.boolean().required(),
  }),

  updateConfig: Joi.object({
    low_balance_threshold: Joi.number().min(0).optional(),
    min_required_balance: Joi.number().min(0).optional(),
    default_conversion_multiplier: Joi.number().positive().optional(),
    deduction_mode: Joi.string().valid('PERCENTAGE', 'FLAT', 'PLATFORM_FEE', 'TOTAL_FARE').optional(),
    commission_percentage: Joi.number().min(0).max(100).optional(),
    flat_ride_charge: Joi.number().min(0).optional(),
    min_ride_charge: Joi.number().min(0).optional(),
    max_ride_charge: Joi.number().min(0).allow(null).optional(),
    use_trip_platform_fee: Joi.boolean().optional(),
  }),

  adjustWallet: Joi.object({
    adjustment_type: Joi.string().valid('CREDIT', 'DEBIT').required(),
    amount: Joi.number().positive().precision(2).required(),
    reason: Joi.string().trim().min(3).max(500).required(),
    idempotency_key: Joi.string().trim().max(128).optional(),
  }),
};
