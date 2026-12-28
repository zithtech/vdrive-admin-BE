import { Request, Response, NextFunction } from 'express';
import { DriverManagementRepository } from './driverManagement.repository';
import {
  DriverAdminService,
  DriverAdminError,
  MANAGED_STATUSES,
  BULK_MAX,
  type Actor,
  type ManagedStatus,
} from './driverAdmin.service';
import { DriverAdminRepository, NOTE_MAX_LENGTH } from './driverAdmin.repository';
import { DriverInsightsRepository } from './driverInsights.repository';
import {
  ComplianceError,
  DriverComplianceRepository,
  ISSUE_CODES,
  parseExpiryInput,
} from './driverCompliance';

const ISSUE_CSV_LABEL: Record<string, string> = {
  DOC_EXPIRED: 'expired',
  DOC_EXPIRING: 'expiring',
  DOC_MISSING: 'missing',
  DOC_REJECTED: 'rejected',
  DOC_PENDING: 'awaiting review',
  OPEN_SOS: 'Open SOS',
  LOW_RATING: 'Low rating',
  LICENSE_EXPIRY_UNKNOWN: 'licence expiry not recorded',
  WALLET_EMPTY: 'Ride wallet empty',
};
const issueText = (i: { code: string; doc_type?: string; date?: string; value?: number }) => {
  const doc = i.doc_type ? i.doc_type.replace(/_/g, ' ') : '';
  if (i.code === 'DOC_EXPIRED' || i.code === 'DOC_EXPIRING') return `${doc} ${ISSUE_CSV_LABEL[i.code]} ${i.date}`;
  if (i.code.startsWith('DOC_')) return `${doc} ${ISSUE_CSV_LABEL[i.code]}`;
  if (i.code === 'LOW_RATING') return `Low rating ${i.value}`;
  if (i.code === 'LICENSE_EXPIRY_UNKNOWN') return 'Licence expiry not recorded';
  return ISSUE_CSV_LABEL[i.code] || i.code;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const actorOf = (req: Request): Actor => {
  const user = (req as Request & { user?: { id?: string; role?: string } }).user;
  return { id: user?.id ?? null, role: user?.role ?? null };
};

const REASON_MAX = 500;
/** Statuses that need a reason the driver (and the next admin) can read. */
const REASON_REQUIRED = new Set(['inactive', 'suspended', 'blocked']);

/** Validates a status change body; returns an error message, or null when it's fine. */
function statusChangeError(status: unknown, reason: unknown): string | null {
  if (!(MANAGED_STATUSES as readonly string[]).includes(String(status))) {
    return `Status must be one of: ${MANAGED_STATUSES.join(', ')}`;
  }
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (REASON_REQUIRED.has(String(status)) && text.length < 3) return 'Please give a reason (at least 3 characters).';
  if (text.length > REASON_MAX) return `Reason must be ${REASON_MAX} characters or fewer.`;
  return null;
}

const sendError = (res: Response, err: unknown) => {
  const e = err as { statusCode?: number; message?: string; code?: string };
  return res.status(e.statusCode || 500).json({ success: false, message: e.message || 'Something went wrong', code: e.code });
};
import {
  DriverFleetRepository,
  FLEET_EXPORT_MAX_ROWS,
  type FleetExportRow,
  FLEET_SOURCES,
  FLEET_STATUSES,
  FLEET_VIEWS,
  type FleetQuery,
} from './driverFleet.repository';

import { csvCell, csvDocument, dateParam, listParam, numberParam } from '../../shared/listQuery';

// Re-exported for the tests and any older importers.
export { csvCell };

const FLEET_MAX_PAGE_SIZE = 100;

/** CSV columns for the fleet export, in order. */
const FLEET_EXPORT_COLUMNS: [string, (r: FleetExportRow) => unknown][] = [
  ['T2D ID', (r) => r.t2d_id],
  ['Name', (r) => r.name],
  ['Phone', (r) => r.phone_number],
  ['Email', (r) => r.email],
  ['Status', (r) => r.status],
  ['Status reason', (r) => r.status_reason],
  ['Online now', (r) => (r.online ? 'Yes' : 'No')],
  ['City', (r) => r.city],
  ['Source', (r) => r.source],
  ['Rating', (r) => r.rating],
  ['Trips', (r) => r.total_trips],
  ['Earnings (INR)', (r) => r.total_earnings],
  ['Ride wallet (INR)', (r) => r.wallet_balance],
  ['Plan', (r) => r.plan_name],
  ['Plan expiry', (r) => r.plan_expiry],
  ['Last active', (r) => r.last_active],
  ['Joined', (r) => r.joined_at],
  ['Compliance issues', (r) => (r.compliance || []).map(issueText).join('; ')],
];

/** Turns the fleet list query string into a safe FleetQuery; unknown values are dropped. */
export function parseFleetQuery(q: Record<string, unknown>): FleetQuery {
  const page = Math.max(1, Math.floor(numberParam(q.page) ?? 1));
  const limit = Math.min(FLEET_MAX_PAGE_SIZE, Math.max(1, Math.floor(numberParam(q.limit) ?? 15)));
  const view = (FLEET_VIEWS as readonly string[]).includes(String(q.view)) ? (q.view as FleetQuery['view']) : 'all';
  const search = typeof q.search === 'string' ? q.search.trim().slice(0, 100) : '';
  const clampRating = (n?: number) => (n === undefined ? undefined : Math.min(5, Math.max(0, n)));
  const ratingMin = clampRating(numberParam(q.rating_min));
  const ratingMax = clampRating(numberParam(q.rating_max));

  return {
    page,
    limit,
    view,
    search: search || undefined,
    statuses: listParam(q.status).filter((s) => (FLEET_STATUSES as readonly string[]).includes(s)),
    sources: listParam(q.source).filter((s) => (FLEET_SOURCES as readonly string[]).includes(s)),
    plans: listParam(q.plan).slice(0, 20),
    cities: listParam(q.city).map((c) => c.slice(0, 80)).slice(0, 20),
    // A full 0–5 range is no filter at all.
    ratingMin: ratingMin && ratingMin > 0 ? ratingMin : undefined,
    ratingMax: ratingMax !== undefined && ratingMax < 5 ? ratingMax : undefined,
    joinedFrom: dateParam(q.joined_from),
    joinedTo: dateParam(q.joined_to),
    issues: listParam(q.issue).filter((c) => (ISSUE_CODES as readonly string[]).includes(c)),
    sort: typeof q.sort === 'string' ? q.sort : 'joined',
    order: q.order === 'asc' ? 'asc' : 'desc',
  };
}
import { notifyUserBackend } from '../../shared/eventBus';
import { extractDocumentData } from '../../services/ocrService';
import { forwardRequest } from '../../shared/forwardRequest';
import config from '../../config';

export const DriverManagementController = {
  /** GET /drivers/fleet: server-paged, filtered list for the Drivers page. */
  async getFleetDrivers(req: Request, res: Response, next: NextFunction) {
    try {
      const q = parseFleetQuery(req.query as Record<string, unknown>);
      const result = await DriverFleetRepository.findPage(q);
      return res.status(200).json({
        success: true,
        data: {
          drivers: result.drivers,
          counts: result.counts,
          issueCounts: result.issueCounts,
          pagination: { page: q.page, limit: q.limit, total: result.total },
          liveAvailable: result.liveAvailable,
        },
      });
    } catch (error) {
      next(error);
    }
  },

  /** POST /drivers/bulk/status: { driverIds, status, reason }. Results per driver. */
  async bulkChangeStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { driverIds, status, reason } = req.body || {};
      if (!Array.isArray(driverIds) || driverIds.length === 0) {
        return res.status(400).json({ success: false, message: 'Pick at least one driver.' });
      }
      const ids = Array.from(new Set(driverIds.filter((v: unknown) => typeof v === 'string' && v.trim()))) as string[];
      if (ids.length > BULK_MAX) {
        return res.status(400).json({ success: false, message: `You can change up to ${BULK_MAX} drivers at once.` });
      }
      const invalid = statusChangeError(status, reason);
      if (invalid) return res.status(400).json({ success: false, message: invalid });

      const results = await DriverAdminService.bulkChangeStatus(
        ids,
        status as ManagedStatus,
        typeof reason === 'string' ? reason.trim() : null,
        actorOf(req)
      );
      const failed = results.filter((r) => !r.ok).length;
      return res.status(200).json({
        success: failed === 0,
        message: failed ? `${results.length - failed} updated, ${failed} failed` : `${results.length} updated`,
        data: { results },
      });
    } catch (error) {
      next(error);
    }
  },

  /** POST /drivers/:id/force-offline: { reason }. */
  async forceOffline(req: Request, res: Response, next: NextFunction) {
    try {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, REASON_MAX) : '';
      const outcome = await DriverAdminService.forceOffline(req.params.id, reason || null, actorOf(req));
      if (outcome === 'not_online') {
        return res.status(409).json({ success: false, code: 'NOT_ONLINE', message: 'This driver is already offline.' });
      }
      if (outcome === 'on_ride') {
        return res.status(409).json({
          success: false,
          code: 'ON_RIDE',
          message: "This driver is on a ride or heading to a pickup. They can be taken offline once it's done.",
        });
      }
      return res.status(202).json({ success: true, message: 'The driver is being taken offline.' });
    } catch (error) {
      if (error instanceof DriverAdminError) return sendError(res, error);
      next(error);
    }
  },

  /** GET /drivers/:id/history: status changes and forced offlines, newest first. */
  async getDriverHistory(req: Request, res: Response, next: NextFunction) {
    try {
      const driverId = await DriverManagementRepository.resolveUuid(req.params.id);
      const history = await DriverAdminRepository.listHistory(driverId);
      return res.status(200).json({ success: true, data: history });
    } catch (error) {
      next(error);
    }
  },

  /** GET /drivers/:id/ratings: rider ratings, recent reviews and the driver's support tickets. */
  async getDriverRatings(req: Request, res: Response, next: NextFunction) {
    try {
      const driverId = await DriverManagementRepository.resolveUuid(req.params.id);
      if (!UUID_RE.test(driverId)) return res.status(404).json({ success: false, message: 'Driver not found' });
      const data = await DriverInsightsRepository.getRatings(driverId);
      return res.status(200).json({ success: true, data });
    } catch (error) {
      next(error);
    }
  },

  /** GET /drivers/:id/sos: SOS events raised by the driver or on their trips. */
  async getDriverSos(req: Request, res: Response, next: NextFunction) {
    try {
      const driverId = await DriverManagementRepository.resolveUuid(req.params.id);
      if (!UUID_RE.test(driverId)) return res.status(404).json({ success: false, message: 'Driver not found' });
      const data = await DriverInsightsRepository.getSos(driverId);
      return res.status(200).json({ success: true, data });
    } catch (error) {
      next(error);
    }
  },

  /** GET /drivers/:id/compliance: the driver's compliance issues, worst first. */
  async getDriverCompliance(req: Request, res: Response, next: NextFunction) {
    try {
      const driverId = await DriverManagementRepository.resolveUuid(req.params.id);
      const issues = await DriverComplianceRepository.forDriver(driverId);
      if (!issues) return res.status(404).json({ success: false, message: 'Driver not found' });
      return res.status(200).json({ success: true, data: issues });
    } catch (error) {
      next(error);
    }
  },

  /** PATCH /drivers/:id/documents/:documentId/expiry: { expiry_date: "YYYY-MM-DD" | null } */
  async setDocumentExpiry(req: Request, res: Response, next: NextFunction) {
    try {
      const expiry = parseExpiryInput(req.body?.expiry_date);
      if (expiry === undefined) {
        return res.status(400).json({ success: false, message: 'Give a valid date (YYYY-MM-DD), or null to clear it.' });
      }
      const driverId = await DriverManagementRepository.resolveUuid(req.params.id);
      const doc = await DriverComplianceRepository.setDocumentExpiry(driverId, req.params.documentId, expiry);
      return res.status(200).json({ success: true, data: doc });
    } catch (error) {
      if (error instanceof ComplianceError) return res.status(error.statusCode).json({ success: false, message: error.message });
      next(error);
    }
  },

  /** GET /drivers/:id/notes */
  async getDriverNotes(req: Request, res: Response, next: NextFunction) {
    try {
      const driverId = await DriverManagementRepository.resolveUuid(req.params.id);
      const notes = await DriverAdminRepository.listNotes(driverId);
      return res.status(200).json({ success: true, data: notes });
    } catch (error) {
      next(error);
    }
  },

  /** POST /drivers/:id/notes: { body } */
  async addDriverNote(req: Request, res: Response, next: NextFunction) {
    try {
      const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
      if (!body) return res.status(400).json({ success: false, message: 'Write a note first.' });
      if (body.length > NOTE_MAX_LENGTH) {
        return res.status(400).json({ success: false, message: `Notes can be up to ${NOTE_MAX_LENGTH} characters.` });
      }
      const driverId = await DriverManagementRepository.resolveUuid(req.params.id);
      const exists = await DriverManagementRepository.findById(driverId);
      if (!exists) return res.status(404).json({ success: false, message: 'Driver not found' });
      const note = await DriverAdminRepository.addNote(driverId, body, actorOf(req).id);
      return res.status(201).json({ success: true, data: note });
    } catch (error) {
      next(error);
    }
  },

  /** DELETE /drivers/:id/notes/:noteId. The note's author or a super admin only. */
  async deleteDriverNote(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = actorOf(req);
      const driverId = await DriverManagementRepository.resolveUuid(req.params.id);
      const note = await DriverAdminRepository.findNote(driverId, req.params.noteId);
      if (!note) return res.status(404).json({ success: false, message: 'Note not found' });
      if (actor.role !== 'super_admin' && note.author_id !== actor.id) {
        return res.status(403).json({ success: false, message: 'Only the person who wrote a note can delete it.' });
      }
      await DriverAdminRepository.deleteNote(note.id, actor.id);
      return res.status(200).json({ success: true });
    } catch (error) {
      next(error);
    }
  },

  /** GET /drivers/fleet/export: the filtered fleet as a CSV file (same filters as the list). */
  async exportFleetDrivers(req: Request, res: Response, next: NextFunction) {
    try {
      const q = parseFleetQuery(req.query as Record<string, unknown>);
      const { rows, truncated } = await DriverFleetRepository.findForExport(q);
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="drivers-${stamp}.csv"`);
      res.setHeader('X-Export-Rows', String(rows.length));
      res.setHeader('X-Export-Truncated', truncated ? String(FLEET_EXPORT_MAX_ROWS) : 'false');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Rows, X-Export-Truncated');
      return res.status(200).send(csvDocument(FLEET_EXPORT_COLUMNS, rows));
    } catch (error) {
      next(error);
    }
  },

  /** GET /drivers/fleet/stats: whole-fleet totals for the stat cards and filter options. */
  async getFleetStats(_req: Request, res: Response, next: NextFunction) {
    try {
      const stats = await DriverFleetRepository.getStats();
      return res.status(200).json({ success: true, data: stats });
    } catch (error) {
      next(error);
    }
  },

  async getDrivers(req: Request, res: Response, next: NextFunction) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 50;
      const offset = (page - 1) * limit;

      const result = await DriverManagementRepository.findAll(limit, offset);

      return res.status(200).json({
        success: true,
        data: {
          drivers: result.drivers,
          pagination: {
            page,
            limit,
            total: result.total,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  },

  async getDriverById(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const driver = await DriverManagementRepository.findById(id);

      if (!driver) {
        return res.status(404).json({
          success: false,
          message: 'Driver not found',
        });
      }

      return res.status(200).json({
        success: true,
        data: driver,
      });
    } catch (error) {
      next(error);
    }
  },

  async createDriver(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        first_name,
        last_name,
        phone_number,
        alternate_contact,
        email,
        date_of_birth,
        gender,
        language,
        address,
        documents,
      } = req.body;

      // Validate required fields
      const missingFields: string[] = [];
      if (!first_name) missingFields.push('first_name');
      if (!last_name) missingFields.push('last_name');
      if (!phone_number) missingFields.push('phone_number');
      if (!email) missingFields.push('email');
      if (!date_of_birth) missingFields.push('date_of_birth');
      if (!gender) missingFields.push('gender');
      if (!address) missingFields.push('address');

      if (missingFields.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Missing required fields: ${missingFields.join(', ')}`,
        });
      }

      const driver = await DriverManagementRepository.createDriverOffline({
        first_name,
        last_name,
        phone_number,
        alternate_contact,
        email,
        date_of_birth,
        gender,
        language,
        address,
        documents: documents || [],
      });

      // Notify user-backend about the new driver
      notifyUserBackend('ACCOUNT_STATUS_UPDATE', {
        driverId: driver?.id,
        vdriveId: driver?.t2driver,
        status: 'active',
        reason: 'Offline onboarding by admin',
      });

      return res.status(201).json({
        success: true,
        message: 'Driver created successfully via offline onboarding',
        data: driver,
      });
    } catch (error: any) {
      if (
        error.message?.includes('already exists')
      ) {
        return res.status(409).json({
          success: false,
          message: error.message,
        });
      }
      next(error);
    }
  },

  async createDriverPublic(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        first_name,
        last_name,
        phone_number,
        alternate_contact,
        email,
        date_of_birth,
        gender,
        language,
        address,
        documents,
      } = req.body;

      // Validate required fields
      const missingFields: string[] = [];
      if (!first_name) missingFields.push('first_name');
      if (!last_name) missingFields.push('last_name');
      if (!phone_number) missingFields.push('phone_number');
      if (!email) missingFields.push('email');
      if (!date_of_birth) missingFields.push('date_of_birth');
      if (!gender) missingFields.push('gender');
      if (!address) missingFields.push('address');

      if (missingFields.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Missing required fields: ${missingFields.join(', ')}`,
        });
      }

      const driver = await DriverManagementRepository.createDriverOnline({
        first_name,
        last_name,
        phone_number,
        alternate_contact,
        email,
        date_of_birth,
        gender,
        language,
        address,
        documents: documents || [],
      });

      // Notify user-backend about the new pending driver application
      notifyUserBackend('ACCOUNT_STATUS_UPDATE', {
        driverId: driver?.id,
        vdriveId: driver?.t2driver,
        status: 'pending_verification',
        reason: 'Online onboarding application submitted',
      });

      return res.status(201).json({
        success: true,
        message: 'Application submitted successfully',
        data: driver,
      });
    } catch (error: any) {
      if (
        error.message?.includes('already exists')
      ) {
        return res.status(409).json({
          success: false,
          message: error.message,
        });
      }
      next(error);
    }
  },

  async updateDriverStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const { status, status_reason, ...profileData } = req.body || {};

      if (status) {
        // Records the change in the driver's history, tells their app, and takes them offline if needed.
        await DriverAdminService.changeStatus(id, status, status_reason, actorOf(req));
      }

      let updatedDriver = null;
      if (Object.keys(profileData).length > 0) {
        updatedDriver = await DriverManagementRepository.updateProfile(id, profileData);
      } else if (status) {
        updatedDriver = await DriverManagementRepository.findById(id);
      }

      if (profileData.subscription_eligibility && updatedDriver) {
        notifyUserBackend('PLAN_ELIGIBILITY_UPDATE', {
          driverId: updatedDriver.id,
          eligibility: profileData.subscription_eligibility,
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Driver updated successfully',
        data: updatedDriver,
      });
    } catch (error) {
      next(error);
    }
  },

  async updateDriver(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const { status, status_reason, ...profileData } = req.body || {};

      if (status) {
        // Records the change in the driver's history, tells their app, and takes them offline if needed.
        await DriverAdminService.changeStatus(id, status, status_reason, actorOf(req));
      }

      let updatedDriver = null;
      if (Object.keys(profileData).length > 0) {
        updatedDriver = await DriverManagementRepository.updateProfile(id, profileData);
      } else if (status) {
        updatedDriver = await DriverManagementRepository.findById(id);
      }

      if (profileData.subscription_eligibility && updatedDriver) {
        notifyUserBackend('PLAN_ELIGIBILITY_UPDATE', {
          driverId: updatedDriver.id,
          eligibility: profileData.subscription_eligibility,
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Driver updated successfully',
        data: updatedDriver,
      });
    } catch (error) {
      next(error);
    }
  },

  async adminVerifyDriver(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const { kyc_status } = req.body || {};

      await DriverManagementRepository.verifyDriver(id, kyc_status || 'verified');

      const updatedDriver = await DriverManagementRepository.findById(id);

      if (updatedDriver) {
        notifyUserBackend('ACCOUNT_STATUS_UPDATE', {
          driverId: updatedDriver.id,
          vdriveId: updatedDriver.t2driver,
          status: updatedDriver.status,
          onboarding_status: updatedDriver.onboarding_status,
          kyc_status: updatedDriver.kyc_status,
          reason:
            kyc_status === 'verified'
              ? updatedDriver.status === 'active'
                ? 'Onboarding Completed'
                : 'Documents Approved'
              : 'KYC Rejected',
        });
      }

      return res.status(200).json({
        success: true,
        message:
          updatedDriver?.status === 'active'
            ? 'Driver verified and activated successfully'
            : `Documents approved (${updatedDriver?.onboarding_status || 'DOCUMENTS_APPROVED'})`,
        data: updatedDriver,
      });
    } catch (error) {
      next(error);
    }
  },

  async verifyDocument(req: Request, res: Response, next: NextFunction) {
    try {
      const { document_id } = req.params;
      const { status, reason } = req.body || {};

      const updatedDoc = await DriverManagementRepository.updateDocumentStatus(
        document_id,
        status,
        reason
      );

      if (!updatedDoc) {
        return res.status(404).json({ success: false, message: 'Document not found' });
      }

      // Notify driver about document status update
      notifyUserBackend('DOCUMENT_STATUS_UPDATE', {
        driverId: updatedDoc.driver_id,
        documentId: updatedDoc.id,
        status: updatedDoc.status,
        reason: updatedDoc.rejection_reason || null,
      });

      const updatedDriver = await DriverManagementRepository.findById(updatedDoc.driver_id);

      return res.status(200).json({
        success: true,
        message: 'Document status updated successfully',
        data: updatedDriver,
      });
    } catch (error) {
      next(error);
    }
  },

  async runOCR(req: Request, res: Response, next: NextFunction) {
    try {
      const { document_id } = req.params;
      const { image_url, document_type } = req.body;

      console.log(
        `[OCR Controller] Received OCR request for doc: ${document_id}, type: ${document_type}`
      );
      console.log(`[OCR Controller] Image URL:`, typeof image_url, image_url);

      if (!image_url || !document_type) {
        return res
          .status(400)
          .json({ success: false, message: 'image_url and document_type are required' });
      }

      // Run Google Cloud Vision OCR
      const extractedData = await extractDocumentData(image_url, document_type);

      // Save to database
      if (extractedData) {
        await DriverManagementRepository.updateDocumentOCRData(document_id, extractedData);
      }

      return res.status(200).json({
        success: true,
        message: 'OCR completed successfully',
        data: extractedData,
      });
    } catch (error) {
      next(error);
    }
  },

  async bulkVerifyDocuments(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const updatedDocs = await DriverManagementRepository.bulkVerifyDocuments(id);

      if (updatedDocs && updatedDocs.length > 0) {
        // Notify driver for each updated document or a bulk notification
        // For simplicity, we send individual notifications as the frontend expects it per document usually,
        // or one overall notification if supported.
        updatedDocs.forEach((doc) => {
          notifyUserBackend('DOCUMENT_STATUS_UPDATE', {
            driverId: id,
            documentId: doc.id,
            status: 'verified',
            reason: 'Bulk Verified',
          });
        });
      }

      // Return the updated driver details so frontend can sync
      const driver = await DriverManagementRepository.findById(id);

      return res.status(200).json({
        success: true,
        message: 'All documents verified successfully',
        data: driver,
      });
    } catch (error) {
      next(error);
    }
  },

  async getDocumentHistory(req: Request, res: Response, next: NextFunction) {
    try {
      const { document_id } = req.params;
      const history = await DriverManagementRepository.getDocumentHistory(document_id);

      return res.status(200).json({
        success: true,
        data: history,
      });
    } catch (error) {
      next(error);
    }
  },

  async goOnline(req: Request, res: Response, next: NextFunction) {
    return res
      .status(501)
      .json({ message: 'Status management should be handled by the driver app/gateway.' });
  },

  async goOffline(req: Request, res: Response, next: NextFunction) {
    return res
      .status(501)
      .json({ message: 'Status management should be handled by the driver app/gateway.' });
  },

  async getRideActivity(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async getPerformance(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async getEarningsSummary(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async getWalletBalance(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async getTodayOverview(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async searchNearbyDrivers(req: Request, res: Response, next: NextFunction) {
    try {
      const { query } = req.body || {};
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 50;
      const offset = (page - 1) * limit;

      const result = await DriverManagementRepository.search(query, limit, offset);

      return res.status(200).json({
        success: true,
        data: {
          drivers: result.drivers,
          pagination: {
            page,
            limit,
            total: result.total,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  },

  async getDashboardStats(req: Request, res: Response, next: NextFunction) {
    try {
      const stats = await DriverManagementRepository.getDashboardStats();
      return res.status(200).json({
        success: true,
        data: stats,
      });
    } catch (error) {
      next(error);
    }
  },

  async getRidesOverview(req: Request, res: Response, next: NextFunction) {
    try {
      const { startDate, endDate } = req.query as { startDate?: string; endDate?: string };
      const data = await DriverManagementRepository.getRidesOverview(startDate, endDate);
      return res.status(200).json({
        success: true,
        data,
      });
    } catch (error) {
      next(error);
    }
  },

  async getAvailableDriversForAssignment(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },
};
