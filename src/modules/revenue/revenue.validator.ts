// src/modules/revenue/revenue.validator.ts
import Joi from 'joi';

const day = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).message('must be a date YYYY-MM-DD');
const range = { from: day.optional(), to: day.optional() };
const paging = {
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  search: Joi.string().allow('').max(100).optional(),
};
const partyType = Joi.string().valid('CUSTOMER', 'DRIVER');

export const RevenueValidation = {
  range: Joi.object(range),
  timeseries: Joi.object({ ...range, group: Joi.string().valid('day', 'week', 'month').default('day') }),
  payments: Joi.object({
    ...range,
    ...paging,
    source: Joi.string()
      .pattern(/^(RIDE_RECHARGE|DRIVER_TOPUP|CUSTOMER_TOPUP)(,(RIDE_RECHARGE|DRIVER_TOPUP|CUSTOMER_TOPUP))*$/)
      .message('source must be RIDE_RECHARGE, DRIVER_TOPUP, CUSTOMER_TOPUP or a comma list of them')
      .optional(),
    party_type: partyType.optional(),
    party_id: Joi.string().uuid().optional(),
  }),
  credits: Joi.object({
    ...range,
    ...paging,
    type: Joi.string().max(40).optional(),
    unit: Joi.string().valid('CASH', 'RIDE_VALUE').optional(),
    party_type: partyType.optional(),
  }),
  topPayers: Joi.object({
    ...range,
    party_type: partyType.default('DRIVER'),
    limit: Joi.number().integer().min(1).max(50).default(10),
  }),
  statement: Joi.object({ year: Joi.number().integer().min(2020).max(2100).optional() }),
};
