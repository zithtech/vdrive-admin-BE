import { query } from '../../shared/database';
import { getRedisClient } from '../../shared/redis';
import { logger } from '../../shared/logger';
import { notifyUserBackend } from '../../shared/eventBus';
import { DriverManagementRepository } from './driverManagement.repository';
import { DriverAdminRepository } from './driverAdmin.repository';

export interface Actor {
  id?: string | null;
  role?: string | null;
}

/** Statuses an admin can set from the Drivers page (onboarding flows set others). */
export const MANAGED_STATUSES = ['active', 'inactive', 'suspended', 'blocked'] as const;
export type ManagedStatus = (typeof MANAGED_STATUSES)[number];

/** Statuses that must not stay online: the driver is taken offline when given one of these. */
const TAKE_OFFLINE_STATUSES = new Set(['inactive', 'suspended', 'blocked', 'rejected', 'deleted']);

export const BULK_MAX = 100;

export type ForceOfflineOutcome = 'requested' | 'not_online' | 'on_ride';

export class DriverAdminError extends Error {
  statusCode: number;
  code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Whether a driver is online, and whether they are on (or heading to) a ride, from Redis. */
async function liveState(driverId: string): Promise<{ online: boolean; onRide: boolean }> {
  const redis = getRedisClient();
  const [online, rideStatus] = await Promise.all([
    redis.sismember('online_drivers', driverId),
    redis.hget(`driver_info:${driverId}`, 'ride_status'),
  ]);
  return {
    online: online === 1,
    onRide: rideStatus === 'ON_RIDE' || rideStatus === 'ARRIVING_PICKUP',
  };
}

export const DriverAdminService = {
  /**
   * Takes a driver offline. The user API does the actual go-offline (session, Redis, database) and
   * tells the driver's app, so the result here is "requested". Refused while the driver is on a ride
   * or heading to a pickup: ending that from the admin panel would strand a customer.
   */
  async forceOffline(
    id: string,
    reason: string | null,
    actor: Actor,
    opts: { record?: boolean } = {}
  ): Promise<ForceOfflineOutcome> {
    const driverId = await DriverManagementRepository.resolveUuid(id);
    const state = await liveState(driverId);
    if (!state.online) return 'not_online';
    if (state.onRide) return 'on_ride';

    notifyUserBackend('FORCE_DRIVER_OFFLINE', { driverId, reason: reason || null });
    if (opts.record !== false) {
      await DriverAdminRepository.addHistory({
        driverId,
        action: 'forced_offline',
        reason,
        actorId: actor.id,
        actorRole: actor.role,
      });
    }
    return 'requested';
  },

  /**
   * Changes a driver's account status, records it in the history, and tells the driver's app.
   * Statuses that shouldn't stay online also take the driver offline (unless they're on a ride).
   */
  async changeStatus(
    id: string,
    status: string,
    reason: string | null | undefined,
    actor: Actor
  ): Promise<{ driverId: string; changed: boolean; offline: ForceOfflineOutcome | null }> {
    const driverId = await DriverManagementRepository.resolveUuid(id);
    const current = await query('SELECT status::text AS status FROM drivers WHERE id = $1 AND is_deleted = false', [
      driverId,
    ]);
    if (!current.rows[0]) throw new DriverAdminError('Driver not found', 404, 'DRIVER_NOT_FOUND');
    const oldStatus: string = current.rows[0].status;

    await DriverManagementRepository.updateStatus(driverId, status, reason ?? undefined);
    const changed = oldStatus !== status;

    // History and side effects should never undo a status change that already happened.
    try {
      await DriverAdminRepository.addHistory({
        driverId,
        action: 'status_change',
        oldStatus,
        newStatus: status,
        reason: reason ?? null,
        actorId: actor.id,
        actorRole: actor.role,
      });
    } catch (err) {
      logger.error(`Driver ${driverId}: status changed but history wasn't saved: ${(err as Error).message}`);
    }

    const t2d = await query('SELECT t2d_id FROM drivers WHERE id = $1', [driverId]);
    notifyUserBackend('ACCOUNT_STATUS_UPDATE', {
      driverId,
      vdriveId: t2d.rows[0]?.t2d_id ?? null,
      status,
      reason: reason || null,
    });

    let offline: ForceOfflineOutcome | null = null;
    if (TAKE_OFFLINE_STATUSES.has(status)) {
      try {
        offline = await this.forceOffline(driverId, reason || `Account ${status}`, actor, { record: false });
      } catch (err) {
        logger.error(`Driver ${driverId}: couldn't take offline after '${status}': ${(err as Error).message}`);
      }
    }
    return { driverId, changed, offline };
  },

  /** Changes several drivers' status, one by one; one failure doesn't stop the rest. */
  async bulkChangeStatus(ids: string[], status: ManagedStatus, reason: string | null, actor: Actor) {
    const results: {
      id: string;
      ok: boolean;
      error?: string;
      offline?: ForceOfflineOutcome | null;
    }[] = [];
    for (const id of ids) {
      try {
        const r = await this.changeStatus(id, status, reason, actor);
        results.push({ id, ok: true, offline: r.offline });
      } catch (err) {
        const e = err as { message?: string };
        results.push({ id, ok: false, error: e.message || 'Failed' });
      }
    }
    return results;
  },
};
