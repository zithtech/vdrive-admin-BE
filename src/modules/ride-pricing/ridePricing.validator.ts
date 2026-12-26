import { Joi } from 'celebrate';

// Upper bounds catch typos (e.g. rupees typed into a paise field), not business limits.
const hourly = Joi.number().integer().min(1).max(10_000_000); // ≤ ₹1,00,000 / hour
const pickupRate = Joi.number().integer().min(0).max(1_000_000); // ≤ ₹10,000 / minute
const haltAmount = Joi.number().integer().min(0).max(100_000_000); // ≤ ₹10,00,000 / halt
const seconds = Joi.number().integer().min(0).max(60 * 24 * 3600); // ≤ 60 days

export const RidePricingValidation = {
  id: Joi.object({ id: Joi.string().uuid().required() }),

  switchSystem: Joi.object({
    system: Joi.string().valid('time_based', 'legacy').required(),
    config_id: Joi.string().uuid().optional(),
  }),

  list: Joi.object({
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(20),
  }),

  history: Joi.object({
    limit: Joi.number().integer().min(1).max(200).default(50),
    config_id: Joi.string().uuid().optional(),
  }),

  create: Joi.object({
    name: Joi.string().trim().min(2).max(120).required(),
    hourly_rate_paise: hourly.required(),
    pickup_rate_paise_per_min: pickupRate.required(),
    day_halt_enabled: Joi.boolean().required(),
    day_halt_amount_paise: haltAmount.required(),
    notes: Joi.string().trim().max(1000).allow('', null).optional(),
  }),

  update: Joi.object({
    name: Joi.string().trim().min(2).max(120),
    hourly_rate_paise: hourly,
    pickup_rate_paise_per_min: pickupRate,
    day_halt_enabled: Joi.boolean(),
    day_halt_amount_paise: haltAmount,
    notes: Joi.string().trim().max(1000).allow('', null),
  }).min(1),

  preview: Joi.object({
    pickup_seconds: seconds.required(),
    ride_seconds: seconds.required(),
    day_halt_count: Joi.number().integer().min(0).max(100).required(),
    config_id: Joi.string().uuid().optional(),
    rates: Joi.object({
      hourly_rate_paise: hourly.required(),
      pickup_rate_paise_per_min: pickupRate.required(),
      day_halt_enabled: Joi.boolean().required(),
      day_halt_amount_paise: haltAmount.required(),
    }).optional(),
  }).oxor('config_id', 'rates'),
};
