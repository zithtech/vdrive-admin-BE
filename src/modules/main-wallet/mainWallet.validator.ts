// src/modules/main-wallet/mainWallet.validator.ts
import Joi from 'joi';

const paging = {
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  search: Joi.string().allow('').max(100).optional(),
};

export const MainWalletValidation = {
  driverIdParam: Joi.object({ driverId: Joi.string().uuid().required() }),
  wallets: Joi.object({ ...paging, balance: Joi.string().valid('ALL', 'POSITIVE', 'ZERO').default('ALL') }),
  transactions: Joi.object({
    ...paging,
    type: Joi.string().max(60).optional(),
    direction: Joi.string().valid('ALL', 'CREDIT', 'DEBIT').default('ALL'),
    driver_id: Joi.string().uuid().optional(),
  }),
  adjustments: Joi.object({ ...paging, type: Joi.string().valid('ALL', 'CREDIT', 'DEBIT').default('ALL') }),
  adjust: Joi.object({
    adjustment_type: Joi.string().valid('CREDIT', 'DEBIT').required(),
    amount: Joi.number().positive().precision(2).required(),
    reason_code: Joi.string()
      .valid('COMPENSATION', 'REFUND', 'PAYMENT_ISSUE', 'PROMOTION', 'CORRECTION', 'OTHER')
      .required(),
    note: Joi.string().trim().min(5).max(500).required(),
    idempotency_key: Joi.string().trim().min(8).max(128).required(),
  }),
};
