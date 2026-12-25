import { logger } from '../../shared/logger';
import { notifyUserBackend } from '../../shared/eventBus';
import { RiderAdminRepository } from './riderAdmin.repository';
import { TRIP_IN_PROGRESS } from './riderList.repository';

export interface Actor {
  id?: string | null;
  role?: string | null;
}

/** Statuses an admin can set from the Riders page. */
export const RIDER_MANAGED_STATUSES = ['active', 'inactive', 'suspended', 'blocked'] as const;
export type RiderManagedStatus = (typeof RIDER_MANAGED_STATUSES)[number];

export const RIDER_BULK_MAX = 100;

export class RiderAdminError extends Error {
  statusCode: number;
  code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface RiderStatusResult {
  userId: string;
  changed: boolean;
  /** The rider has a trip under way: it carries on, but they can't book another. */
  onTrip: boolean;
}

const notFound = () => new RiderAdminError('Rider not found', 404, 'RIDER_NOT_FOUND');

/** History and the app message must never undo a change that already happened. */
async function afterChange(userId: string, entry: Parameters<typeof RiderAdminRepository.addHistory>[0], status: string, reason: string | null) {
  try {
    await RiderAdminRepository.addHistory(entry);
  } catch (err) {
    logger.error(`Rider ${userId}: status changed but history wasn't saved: ${(err as Error).message}`);
  }
  // The user API tells the rider's app at once (it also refuses them at the next session check).
  notifyUserBackend('RIDER_ACCOUNT_STATUS_UPDATE', { userId, status, reason });
}

export const RiderAdminService = {
  /** Changes a rider's account status, records it, and tells the rider's app. */
  async changeStatus(
    userId: string,
    status: RiderManagedStatus,
    reason: string | null | undefined,
    actor: Actor
  ): Promise<RiderStatusResult> {
    const oldStatus = await RiderAdminRepository.currentStatus(userId);
    if (!oldStatus) throw notFound();

    const text = reason?.trim() || null;
    // What the app shows a refused rider; an activated rider has nothing to be told.
    const updated = await RiderAdminRepository.setStatus(userId, status, status === 'active' ? null : text);
    if (!updated) throw notFound();

    await afterChange(
      userId,
      { userId, action: 'status_change', oldStatus, newStatus: status, reason: text, actorId: actor.id, actorRole: actor.role },
      status,
      text
    );

    let onTrip = false;
    try {
      onTrip = await RiderAdminRepository.hasTripInProgress(userId, TRIP_IN_PROGRESS);
    } catch (err) {
      logger.warn(`Rider ${userId}: couldn't check for a trip in progress: ${(err as Error).message}`);
    }
    return { userId, changed: oldStatus !== status, onTrip };
  },

  /** Changes several riders' status, one by one; one failure doesn't stop the rest. */
  async bulkChangeStatus(ids: string[], status: RiderManagedStatus, reason: string | null, actor: Actor) {
    const results: { id: string; ok: boolean; error?: string; onTrip?: boolean }[] = [];
    for (const id of ids) {
      try {
        const r = await this.changeStatus(id, status, reason, actor);
        results.push({ id, ok: true, onTrip: r.onTrip });
      } catch (err) {
        results.push({ id, ok: false, error: (err as Error).message || 'Failed' });
      }
    }
    return results;
  },

  /**
   * Deletes a rider's account as the user API always has (status 'deleted'; trips, payments and
   * the row stay for the records), and records who did it and why.
   */
  async deleteRider(userId: string, reason: string | null, actor: Actor): Promise<void> {
    const oldStatus = await RiderAdminRepository.currentStatus(userId);
    if (!oldStatus) throw notFound();
    if (await RiderAdminRepository.hasTripInProgress(userId, TRIP_IN_PROGRESS)) {
      throw new RiderAdminError(
        "This rider has a trip under way. Delete the account once it's over.",
        409,
        'RIDER_ON_TRIP'
      );
    }
    const updated = await RiderAdminRepository.setStatus(userId, 'deleted', reason?.trim() || null);
    if (!updated) throw notFound();
    await afterChange(
      userId,
      { userId, action: 'deleted', oldStatus, newStatus: 'deleted', reason, actorId: actor.id, actorRole: actor.role },
      'deleted',
      reason
    );
  },
};
