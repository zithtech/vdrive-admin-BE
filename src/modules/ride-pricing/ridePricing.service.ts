import { logger } from '../../shared/logger';
import { calculateFare, perMinutePaise, type FareInput, type FareRates } from './ridePricing.engine';
import type { RidePricingConfig, RidePricingInput } from './ridePricing.model';
import { RidePricingRepository as Repo } from './ridePricing.repository';

const notFound = () => ({ statusCode: 404, message: 'Pricing version not found' });
const conflict = (message: string) => ({ statusCode: 409, message });

/** Adds derived values the clients display (never stored, always computed from the hourly rate). */
const present = (c: RidePricingConfig | null) =>
  c && { ...c, per_minute_rate_paise: perMinutePaise(c.hourly_rate_paise) };

const snapshot = (c: RidePricingConfig) => ({
  version: c.version,
  name: c.name,
  status: c.status,
  hourly_rate_paise: c.hourly_rate_paise,
  pickup_rate_paise_per_min: c.pickup_rate_paise_per_min,
  day_halt_enabled: c.day_halt_enabled,
  day_halt_amount_paise: c.day_halt_amount_paise,
});

export const RidePricingService = {
  async list(page: number, limit: number) {
    const { data, total } = await Repo.list(page, limit);
    return { data: data.map(present), total };
  },

  async getById(id: string) {
    const c = await Repo.findById(id);
    if (!c) throw notFound();
    return present(c);
  },

  /** What the page header needs: the live new version, and whether the old pricing is still on. */
  async getOverview() {
    await Repo.ensureTables();
    const [active, lastLive, legacy, legacyRuleCount] = await Promise.all([
      Repo.findActive(),
      Repo.findLastLive(),
      Repo.getLegacyState(),
      Repo.countLegacyRules().catch(() => null),
    ]);
    return {
      active: present(active),
      // What switching (back) to the new pricing will use when nothing is live.
      last_live: active ? null : present(lastLive),
      legacy: { ...legacy, rule_count: legacyRuleCount },
      live_system: active ? 'time_based' : 'legacy',
    };
  },

  async createDraft(input: RidePricingInput, actorId: string | null) {
    const created = await Repo.withTransaction(async (tx) => {
      const c = await Repo.insertDraft(input, actorId, tx);
      await Repo.addAudit({ config_id: c.id, action: 'CREATED', actor_id: actorId, after: snapshot(c) }, tx);
      return c;
    });
    logger.info(`💰 Ride pricing v${created.version} drafted by ${actorId}`);
    return present(created);
  },

  async updateDraft(id: string, patch: Partial<RidePricingInput>, actorId: string | null) {
    const updated = await Repo.withTransaction(async (tx) => {
      const before = await Repo.findById(id, tx, true);
      if (!before) throw notFound();
      if (before.status !== 'DRAFT') {
        throw conflict('Only drafts can be edited. Create a new version to change live or past pricing.');
      }
      const after = await Repo.updateDraft(id, patch, tx);
      await Repo.addAudit(
        { config_id: id, action: 'UPDATED', actor_id: actorId, before: snapshot(before), after: snapshot(after) },
        tx
      );
      return after;
    });
    return present(updated);
  },

  async deleteDraft(id: string, actorId: string | null) {
    await Repo.withTransaction(async (tx) => {
      const c = await Repo.findById(id, tx, true);
      if (!c) throw notFound();
      if (c.status !== 'DRAFT') {
        throw conflict('Only drafts can be deleted. Activated versions are kept for ride history.');
      }
      await Repo.deleteDraft(id, tx);
      await Repo.addAudit({ config_id: id, action: 'DRAFT_DELETED', actor_id: actorId, before: snapshot(c) }, tx);
    });
  },

  /**
   * Makes this version the live pricing for new bookings. The previous live version becomes
   * inactive and the old distance-based pricing is switched off, in one transaction.
   * Idempotent: activating the live version again changes nothing.
   */
  async activate(id: string, actorId: string | null) {
    const result = await Repo.withTransaction(async (tx) => {
      const target = await Repo.findById(id, tx, true);
      if (!target) throw notFound();
      if (target.status === 'ACTIVE') return target;

      const current = await Repo.findActive(tx);
      if (current) {
        await Repo.setInactive(current.id, actorId, tx);
        await Repo.addAudit(
          { config_id: current.id, action: 'DEACTIVATED', actor_id: actorId, after: { replaced_by: target.version } },
          tx
        );
      }

      await Repo.setActive(id, actorId, tx);

      const legacy = await Repo.getLegacyState(tx);
      if (legacy.enabled) {
        await Repo.setLegacyEnabled(false, actorId, tx);
        await Repo.addAudit({ config_id: null, action: 'LEGACY_DISABLED', actor_id: actorId }, tx);
      }

      await Repo.addAudit(
        {
          config_id: id,
          action: 'ACTIVATED',
          actor_id: actorId,
          after: { ...snapshot(target), status: 'ACTIVE', replaced: current?.version ?? 'legacy' },
        },
        tx
      );
      return (await Repo.findById(id, tx)) as RidePricingConfig;
    });
    logger.info(`💰 Ride pricing v${result.version} activated by ${actorId}`);
    return present(result);
  },

  /**
   * Takes the live version off. New bookings go back to the old distance-based pricing, so exactly
   * one pricing system is live at any time (the rollback path). Only the live version can be deactivated.
   */
  async deactivate(id: string, actorId: string | null) {
    const result = await Repo.withTransaction(async (tx) => {
      const c = await Repo.findById(id, tx, true);
      if (!c) throw notFound();
      if (c.status === 'INACTIVE') return c;
      if (c.status !== 'ACTIVE') throw conflict('Only the live version can be deactivated. Delete the draft instead.');

      await Repo.setInactive(id, actorId, tx);
      await Repo.setLegacyEnabled(true, actorId, tx);
      await Repo.addAudit({ config_id: id, action: 'DEACTIVATED', actor_id: actorId, after: { replaced_by: 'legacy' } }, tx);
      await Repo.addAudit({ config_id: null, action: 'LEGACY_ENABLED', actor_id: actorId }, tx);
      return (await Repo.findById(id, tx)) as RidePricingConfig;
    });
    logger.warn(`⚠️ Ride pricing v${result.version} deactivated by ${actorId}; old pricing is live again`);
    return present(result);
  },

  /**
   * The pricing switch: picks which system prices new bookings. Exactly one is live at a time.
   * - 'time_based': makes config_id live, or the version that was live last (switch back).
   * - 'legacy': takes the live version off; the old distance-based pricing prices new bookings.
   * Nothing is deleted either way, and every ride keeps the pricing it was booked with.
   */
  async switchSystem(system: 'time_based' | 'legacy', configId: string | null, actorId: string | null) {
    if (system === 'legacy') {
      const active = await Repo.findActive();
      if (active) await this.deactivate(active.id, actorId);
      return this.getOverview();
    }
    const targetId = configId ?? (await Repo.findLastLive())?.id ?? null;
    if (!targetId) {
      const active = await Repo.findActive();
      if (active) return this.getOverview();
      throw conflict('No time-based version to switch to. Create a version first, or pick a draft to make live.');
    }
    await this.activate(targetId, actorId);
    return this.getOverview();
  },

  /** Fare preview for the admin calculator. Uses a saved version, or unsaved rates from the form. */
  async preview(body: FareInput & { config_id?: string; rates?: FareRates }) {
    let rates: FareRates | undefined = body.rates;
    let version: number | null = null;
    if (body.config_id) {
      const c = await Repo.findById(body.config_id);
      if (!c) throw notFound();
      rates = c;
      version = c.version;
    }
    if (!rates) {
      const active = await Repo.findActive();
      if (!active) throw { statusCode: 400, message: 'No live pricing version. Pass config_id or rates.' };
      rates = active;
      version = active.version;
    }
    return {
      version,
      input: { pickup_seconds: body.pickup_seconds, ride_seconds: body.ride_seconds, day_halt_count: body.day_halt_count },
      breakdown: calculateFare(body, rates),
    };
  },

  async history(limit: number, configId?: string) {
    return Repo.listAudit(limit, configId);
  },
};
