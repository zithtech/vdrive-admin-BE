import { logger } from '../shared/logger';

/**
 * Subscription expiry notification scheduler is permanently disabled under the
 * non-expiring 10x Ride Wallet system.
 */
export const initSubscriptionScheduler = () => {
  logger.info('ℹ️ Subscription expiry scheduler disabled (Ride Wallet balances never expire).');
};
