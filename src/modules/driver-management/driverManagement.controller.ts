import { Request, Response, NextFunction } from 'express';
import { DriverManagementRepository } from './driverManagement.repository';
import { notifyUserBackend } from '../../shared/eventBus';
import { extractDocumentData } from '../../services/ocrService';
import { forwardRequest } from '../../shared/forwardRequest';
import config from '../../config';

export const DriverManagementController = {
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
        await DriverManagementRepository.updateStatus(id, status, status_reason);
      }

      let updatedDriver = null;
      if (Object.keys(profileData).length > 0) {
        updatedDriver = await DriverManagementRepository.updateProfile(id, profileData);
      } else if (status) {
        updatedDriver = await DriverManagementRepository.findById(id);
      }

      if (status && updatedDriver) {
        notifyUserBackend('ACCOUNT_STATUS_UPDATE', {
          driverId: updatedDriver.id,
          vdriveId: updatedDriver.t2driver,
          status,
          reason: status_reason || null,
        });

        // Placeholder for FCM Push Notification:
        // await FcmService.sendPushNotification(updatedDriver.id, `Account ${status}`, status_reason);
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
        await DriverManagementRepository.updateStatus(id, status, status_reason);
      }

      let updatedDriver = null;
      if (Object.keys(profileData).length > 0) {
        updatedDriver = await DriverManagementRepository.updateProfile(id, profileData);
      } else if (status) {
        updatedDriver = await DriverManagementRepository.findById(id);
      }

      if (status && updatedDriver) {
        notifyUserBackend('ACCOUNT_STATUS_UPDATE', {
          driverId: updatedDriver.id,
          vdriveId: updatedDriver.t2driver,
          status,
          reason: status_reason || null,
        });

        // Placeholder for FCM Push Notification:
        // await FcmService.sendPushNotification(updatedDriver.id, `Account ${status}`, status_reason);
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
