import { query, pool } from '../../shared/database';
import config from '../../config';
import { logger } from '../../shared/logger';

const transformUrl = (url: string) => {
  if (url && typeof url === 'string' && url.includes('amazonaws.com')) {
    // Point to the User-Driver-API proxy
    return `${config.userDriverApiUrl}/api/media/proxy?url=${encodeURIComponent(url)}`;
  }
  return url;
};

export const transformDriverUrls = (driver: any) => {
  // 1. Resolve raw profile URL from possible fields
  const rawProfile = driver.profile_pic_url || driver.profilePicUrl || driver.profile_picture;
  let resolvedUrl = null;

  if (rawProfile) {
    try {
      // Handle potential JSON string from database
      const parsed =
        typeof rawProfile === 'string' && rawProfile.startsWith('{')
          ? JSON.parse(rawProfile)
          : rawProfile;
      resolvedUrl =
        typeof parsed === 'object' && parsed !== null ? parsed.url || parsed.front : parsed;
    } catch (e) {
      resolvedUrl = rawProfile;
    }
  }

  // 2. Fallback to profile_selfie document if no direct profile photo
  if (!resolvedUrl && driver.documents && Array.isArray(driver.documents)) {
    const selfie = driver.documents.find(
      (d: any) =>
        d.document_type?.toLowerCase().includes('profile_selfie') ||
        d.document_type?.toLowerCase().includes('profile selfie') ||
        d.document_type === 'PROFILE_SELFIE'
    );
    if (selfie && selfie.document_url) {
      const docUrl = selfie.document_url;
      resolvedUrl =
        typeof docUrl === 'object' && docUrl !== null ? docUrl.url || docUrl.front : docUrl;
    }
  }

  // 3. Transform and sync URL fields
  if (resolvedUrl) {
    const transformed = transformUrl(resolvedUrl);
    driver.profile_pic_url = transformed;
    driver.profilePicUrl = transformed;
    driver.profile_picture = transformed;
  }

  // 4. Transform individual documents
  if (driver.documents && Array.isArray(driver.documents)) {
    driver.documents = driver.documents.map((doc: any) => {
      if (doc.document_url) {
        if (typeof doc.document_url === 'object' && doc.document_url !== null) {
          if (doc.document_url.front) doc.document_url.front = transformUrl(doc.document_url.front);
          if (doc.document_url.back) doc.document_url.back = transformUrl(doc.document_url.back);
          if (doc.document_url.url) doc.document_url.url = transformUrl(doc.document_url.url);
        } else if (typeof doc.document_url === 'string') {
          doc.document_url = transformUrl(doc.document_url);
        }
      }
      return doc;
    });
  }

  // 5. Populate kyc_status for frontend backwards compatibility
  if (driver.kyc) {
    try {
      const parsedKyc = typeof driver.kyc === 'string' ? JSON.parse(driver.kyc) : driver.kyc;
      driver.kyc_status = parsedKyc.overallStatus || 'pending';
    } catch (e) {
      driver.kyc_status = 'pending';
    }
  } else {
    driver.kyc_status = 'pending';
  }

  return driver;
};

const PRE_KYC_ONBOARDING_STATUSES = new Set([
  'PENDING',
  'PHONE_VERIFIED',
  'PROFILE_COMPLETED',
  'ADDRESS_COMPLETED',
  'DOCS_UPLOADING',
  'DOCS_SUBMITTED',
  'DOCS_REJECTED',
]);

const POST_VIDEO_KYC_ONBOARDING_STATUSES = new Set([
  'KYC_VERIFIED',
  'DRIVING_TEST_INTRO',
  'DRIVING_TEST_ELIGIBLE',
  'DRIVING_TEST_IN_PROGRESS',
  'DRIVING_TEST_SUBMITTED',
  'DRIVING_TEST_PENDING_APPROVAL',
  'DRIVING_TEST_RETEST_REQUIRED',
  'DRIVING_TEST_RETEST',
  'ONBOARDING_COMPLETED',
  'SUBSCRIPTION_ACTIVE',
  'ACTIVE',
]);

const COMPLETED_ONBOARDING_STATUSES = new Set([
  'ONBOARDING_COMPLETED',
  'SUBSCRIPTION_ACTIVE',
  'ACTIVE',
]);

const MANDATORY_DOC_TYPES = ['aadhaar_card', 'driving_license', 'pan_card', 'profile_selfie'];

const DRIVER_STAGE_SUBQUERIES = `
       (SELECT json_build_object(
           'session_id', vks.session_id,
           'status', vks.status,
           'remarks', vks.remarks,
           'started_at', vks.started_at,
           'ended_at', vks.ended_at,
           'updated_at', vks.updated_at
         )
         FROM video_kyc_sessions vks
         WHERE vks.driver_id = d.id
         ORDER BY vks.created_at DESC
         LIMIT 1
       ) as video_kyc,
       (SELECT json_build_object(
           'session_id', dts.id,
           'status', dts.status,
           'drive_score', dts.drive_score,
           'auto_verdict', dts.auto_verdict,
           'admin_decision', dts.admin_decision,
           'completed_at', dts.completed_at,
           'reviewed_at', dts.reviewed_at,
           'updated_at', dts.updated_at
         )
         FROM driving_test_sessions dts
         WHERE dts.driver_id = d.id
         ORDER BY dts.created_at DESC
         LIMIT 1
       ) as driving_test`;

export class DriverManagementRepository {
  static async resolveUuid(id: string): Promise<string> {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (uuidRegex.test(id)) return id;
    const res = await query('SELECT id FROM drivers WHERE t2d_id = $1 AND is_deleted = false LIMIT 1', [
      id,
    ]);
    return res.rows[0]?.id || id;
  }

  static async getStageCompletionState(driverId: string): Promise<{
    driver: any | null;
    docsVerified: boolean;
    videoKycVerified: boolean;
    drivingTestApproved: boolean;
    allStagesCompleted: boolean;
  }> {
    const uuid = await this.resolveUuid(driverId);
    const driverRes = await query('SELECT * FROM drivers WHERE id = $1 AND is_deleted = false LIMIT 1', [
      uuid,
    ]);
    const driver = driverRes.rows[0] || null;
    if (!driver) {
      return {
        driver: null,
        docsVerified: false,
        videoKycVerified: false,
        drivingTestApproved: false,
        allStagesCompleted: false,
      };
    }

    const docsRes = await query(
      'SELECT document_type, status FROM driver_documents WHERE driver_id = $1',
      [uuid]
    );
    const docsMap = new Map<string, string>();
    for (const d of docsRes.rows) {
      const normalizedType = String(d.document_type || '')
        .toLowerCase()
        .replace('aadhar_card', 'aadhaar_card');
      docsMap.set(normalizedType, String(d.status || '').toLowerCase());
    }
    const docsVerified = MANDATORY_DOC_TYPES.every((t) => docsMap.get(t) === 'verified');

    const kycRes = await query(
      `SELECT status FROM video_kyc_sessions WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [uuid]
    );
    const latestKycStatus = String(kycRes.rows[0]?.status || '').toUpperCase();
    const currentOnboarding = String(driver.onboarding_status || '').toUpperCase();
    const videoKycVerified =
      latestKycStatus === 'COMPLETED' || POST_VIDEO_KYC_ONBOARDING_STATUSES.has(currentOnboarding);

    const testRes = await query(
      `SELECT status, admin_decision FROM driving_test_sessions WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [uuid]
    );
    const latestTestDecision = String(testRes.rows[0]?.admin_decision || '').toUpperCase();
    const drivingTestApproved =
      latestTestDecision === 'APPROVED' || COMPLETED_ONBOARDING_STATUSES.has(currentOnboarding);

    const allStagesCompleted = docsVerified && videoKycVerified && drivingTestApproved;
    return {
      driver,
      docsVerified,
      videoKycVerified,
      drivingTestApproved,
      allStagesCompleted,
    };
  }

  static async findAll(limit: number = 50, offset: number = 0) {
    const result = await query(
      `SELECT d.*, d.t2d_id as t2driver,
       (SELECT json_build_object(
           'available_balance', COALESCE(drw.available_balance, 0),
           'total_credited', COALESCE(drw.total_credited, 0),
           'total_deducted', COALESCE(drw.total_deducted, 0),
           'last_recharge_at', drw.last_recharge_at
         )
         FROM driver_ride_wallets drw
         WHERE drw.driver_id = d.id
         LIMIT 1
       ) as ride_wallet,
       (SELECT json_build_object(
           'plan_name', rp.plan_name,
           'expiry_date', ds.expiry_date,
           'status', ds.status,
           'billing_cycle', ds.billing_cycle,
           'start_date', ds.start_date
         )
         FROM driver_subscriptions ds
         JOIN recharge_plans rp ON ds.plan_id = rp.id
         WHERE ds.driver_id = d.id AND ds.status = 'active'
         LIMIT 1
       ) as active_subscription,
       (SELECT json_agg(json_build_object(
           'document_id', dd.id,
           'document_type', dd.document_type,
           'document_number', dd.document_number,
           'document_url', dd.document_url,
           'license_status', dd.status,
           'expiry_date', dd.expiry_date,
           'extracted_data', dd.extracted_data,
           'rejection_reason', dd.rejection_reason
         ))
         FROM driver_documents dd
         WHERE dd.driver_id = d.id
       ) as documents,
${DRIVER_STAGE_SUBQUERIES}
       FROM drivers d
       WHERE d.is_deleted = false 
       ORDER BY d.created_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    const countResult = await query('SELECT COUNT(*) FROM drivers WHERE is_deleted = false');

    return {
      drivers: result.rows.map((row: any) => {
        let documents = row.documents || [];
        documents = documents.map((doc: any) => {
          let urlObj = doc.document_url;
          try {
            if (typeof urlObj === 'string' && urlObj.startsWith('{')) {
              urlObj = JSON.parse(urlObj);
            }
          } catch (e) {}
          return { ...doc, document_url: urlObj };
        });

        return transformDriverUrls({
          ...row,
          documents,
          payments: {
            total_earnings: parseFloat(row.total_earnings || 0),
          },
        });
      }),
      total: parseInt(countResult.rows[0].count),
    };
  }

  static async findById(id: string) {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const isUuid = uuidRegex.test(id);

    const result = await query(
      `SELECT *, t2d_id as t2driver FROM drivers WHERE ${isUuid ? 'id' : 't2d_id'} = $1 AND is_deleted = false`,
      [id]
    );

    if (result.rows.length === 0) return null;
    const driver = result.rows[0];

    const rideWalletRes = await query(
      `SELECT available_balance, total_credited, total_deducted, last_recharge_at
       FROM driver_ride_wallets WHERE driver_id = $1 LIMIT 1`,
      [driver.id]
    );
    driver.ride_wallet = rideWalletRes.rows[0] || {
      available_balance: 0,
      total_credited: 0,
      total_deducted: 0,
      last_recharge_at: null,
    };

    // Fetch documents, Video KYC, and Driving Test stages for the driver
    const [documentsResult, kycSessionRes, drivingTestRes] = await Promise.all([
      query(`SELECT * FROM driver_documents WHERE driver_id = $1`, [driver.id]),
      query(
        `SELECT session_id, status, remarks, started_at, ended_at, updated_at
         FROM video_kyc_sessions
         WHERE driver_id = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [driver.id]
      ),
      query(
        `SELECT id AS session_id, status, drive_score, auto_verdict, admin_decision, completed_at, reviewed_at, updated_at
         FROM driving_test_sessions
         WHERE driver_id = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [driver.id]
      ),
    ]);

    driver.video_kyc = kycSessionRes.rows[0] || null;
    driver.driving_test = drivingTestRes.rows[0] || null;

    driver.documents = documentsResult.rows.map((doc) => {
      let urlObj = doc.document_url;
      try {
        if (typeof urlObj === 'string' && urlObj.startsWith('{')) {
          urlObj = JSON.parse(urlObj);
        }
      } catch (e) {}

      return {
        document_id: doc.id,
        document_type: doc.document_type,
        document_number: doc.document_number,
        document_url: urlObj, // Return the raw object (which might have .front and .back)
        license_status: doc.status || 'pending',
        expiry_date: doc.expiry_date,
        extracted_data: doc.extracted_data,
        rejection_reason: doc.rejection_reason,
      };
    });

    return transformDriverUrls(driver);
  }

  static async updateDocumentStatus(documentId: string, status: string, reason?: string) {
    try {
      const result = await query(
        'UPDATE driver_documents SET status = $1, rejection_reason = $2, verified_at = NOW() WHERE id = $3 RETURNING *',
        [status, reason || null, documentId]
      );

      if (result.rows.length === 0) {
        return null;
      }

      const doc = result.rows[0];
      await query(
        'INSERT INTO driver_document_history (document_id, status, reason) VALUES ($1, $2, $3)',
        [documentId, status, reason || null]
      );

      // Sync overall driver KYC status
      await this.syncDriverKYCStatus(doc.driver_id);

      return doc;
    } catch (error) {
      throw error;
    }
  }

  static async updateDocumentOCRData(documentId: string, extractedData: any) {
    try {
      const result = await query(
        `UPDATE driver_documents SET extracted_data = $1 WHERE id = $2 RETURNING *`,
        [JSON.stringify(extractedData), documentId]
      );
      return result.rows[0];
    } catch (error: any) {
      if (error.code === '42703') {
        // Column does not exist
        console.error('extracted_data column missing in driver_documents table.');
        return null;
      }
      throw error;
    }
  }

  static async syncDriverKYCStatus(driverId: string) {
    const documentsResult = await query(
      'SELECT document_type, status FROM driver_documents WHERE driver_id = $1',
      [driverId]
    );
    const docs = documentsResult.rows;

    const mandatoryTypes = ['aadhaar_card', 'driving_license', 'pan_card', 'profile_selfie'];
    const mandatoryDocs = docs.filter((d) => mandatoryTypes.includes(d.document_type));

    const currentRes = await query(
      'SELECT onboarding_status, status FROM drivers WHERE id = $1 LIMIT 1',
      [driverId]
    );
    const currentOnboarding = String(currentRes.rows[0]?.onboarding_status || '').toUpperCase();

    let overallStatus = 'pending';
    let onboardingStatusUpdate = null;

    const allVerified =
      mandatoryDocs.length === mandatoryTypes.length &&
      mandatoryDocs.every((d) => d.status === 'verified');
    const anyRejected = mandatoryDocs.some((d) => d.status === 'rejected');

    if (allVerified) {
      overallStatus = 'verified';
      // Only move to DOCUMENTS_APPROVED when still in pre-KYC docs state; preserve later Video KYC / Driving Test / Completed stages
      if (!currentOnboarding || PRE_KYC_ONBOARDING_STATUSES.has(currentOnboarding)) {
        onboardingStatusUpdate = 'DOCUMENTS_APPROVED';
      }
    } else if (anyRejected) {
      overallStatus = 'rejected';
      if (!COMPLETED_ONBOARDING_STATUSES.has(currentOnboarding)) {
        onboardingStatusUpdate = 'DOCS_REJECTED';
      }
    }

    const kycData = {
      overallStatus,
      verifiedAt: overallStatus === 'verified' ? new Date().toISOString() : null,
    };

    let sql = "UPDATE drivers SET kyc = COALESCE(kyc, '{}'::jsonb) || $1";
    const params: any[] = [JSON.stringify(kycData), driverId];

    if (onboardingStatusUpdate) {
      sql += `, onboarding_status = $3`;
      params.push(onboardingStatusUpdate);
    }

    sql += ', updated_at = NOW() WHERE id = $2';

    await query(sql, params);
    logger.info(
      `syncDriverKYCStatus for ${driverId}: overallStatus=${overallStatus}, onboardingStatus=${onboardingStatusUpdate}`
    );
  }

  static async bulkVerifyDocuments(driverId: string) {
    const result = await query(
      "UPDATE driver_documents SET status = 'verified', verified_at = NOW() WHERE driver_id = $1 AND status != 'verified' RETURNING *",
      [driverId]
    );

    // Record history for each document
    if (result.rows && result.rows.length > 0) {
      for (const doc of result.rows) {
        await query(
          "INSERT INTO driver_document_history (document_id, status, reason) VALUES ($1, 'verified', 'Bulk Verified')",
          [doc.id]
        );
      }

      // Sync overall driver KYC status
      await this.syncDriverKYCStatus(driverId);
    }

    return result.rows;
  }

  static async getDocumentHistory(documentId: string) {
    const result = await query(
      'SELECT * FROM driver_document_history WHERE document_id = $1 ORDER BY created_at DESC',
      [documentId]
    );
    return result.rows;
  }

  static async search(searchTerm: string, limit: number = 50, offset: number = 0) {
    const ilikeTerm = `%${searchTerm}%`;
    const result = await query(
      `SELECT d.*, d.t2d_id as t2driver,
       (SELECT json_build_object(
           'available_balance', COALESCE(drw.available_balance, 0),
           'total_credited', COALESCE(drw.total_credited, 0),
           'total_deducted', COALESCE(drw.total_deducted, 0),
           'last_recharge_at', drw.last_recharge_at
         )
         FROM driver_ride_wallets drw
         WHERE drw.driver_id = d.id
         LIMIT 1
       ) as ride_wallet,
       (SELECT json_build_object(
           'plan_name', rp.plan_name,
           'expiry_date', ds.expiry_date,
           'status', ds.status,
           'billing_cycle', ds.billing_cycle,
           'start_date', ds.start_date
         )
         FROM driver_subscriptions ds
         JOIN recharge_plans rp ON ds.plan_id = rp.id
         WHERE ds.driver_id = d.id AND ds.status = 'active'
         LIMIT 1
       ) as active_subscription,
       (SELECT json_agg(json_build_object(
           'document_id', dd.id,
           'document_type', dd.document_type,
           'document_number', dd.document_number,
           'document_url', dd.document_url,
           'license_status', dd.status,
           'expiry_date', dd.expiry_date,
           'extracted_data', dd.extracted_data,
           'rejection_reason', dd.rejection_reason
         ))
         FROM driver_documents dd
         WHERE dd.driver_id = d.id
       ) as documents,
${DRIVER_STAGE_SUBQUERIES}
       FROM drivers d
       WHERE (d.first_name ILIKE $1 OR d.last_name ILIKE $1 OR d.phone_number ILIKE $1 OR d.email ILIKE $1 OR d.t2d_id ILIKE $1 OR d.id::text ILIKE $1)
       AND d.is_deleted = false 
       ORDER BY d.created_at DESC LIMIT $2 OFFSET $3`,
      [ilikeTerm, limit, offset]
    );

    const countResult = await query(
      `SELECT COUNT(*) FROM drivers 
       WHERE (first_name ILIKE $1 OR last_name ILIKE $1 OR phone_number ILIKE $1 OR email ILIKE $1 OR t2d_id ILIKE $1 OR id::text ILIKE $1)
       AND is_deleted = false`,
      [ilikeTerm]
    );

    return {
      drivers: result.rows.map((row: any) => {
        let documents = row.documents || [];
        documents = documents.map((doc: any) => {
          let urlObj = doc.document_url;
          try {
            if (typeof urlObj === 'string' && urlObj.startsWith('{')) {
              urlObj = JSON.parse(urlObj);
            }
          } catch (e) {}
          return { ...doc, document_url: urlObj };
        });

        return transformDriverUrls({
          ...row,
          documents,
          payments: {
            total_earnings: parseFloat(row.total_earnings || 0),
          },
        });
      }),
      total: parseInt(countResult.rows[0].count),
    };
  }

  static async updateStatus(id: string, status: string, reason?: string) {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const isUuid = uuidRegex.test(id);
    const idColumn = isUuid ? 'id' : 't2d_id';

    let onboardingUpdate = '';
    if (status === 'active') {
      const stageState = await this.getStageCompletionState(id);
      const currentOnboarding = String(stageState.driver?.onboarding_status || '').toUpperCase();
      const alreadyCompleted =
        COMPLETED_ONBOARDING_STATUSES.has(currentOnboarding) ||
        (!currentOnboarding && Number(stageState.driver?.total_trips || 0) > 0);

      if (!alreadyCompleted && !stageState.allStagesCompleted) {
        const err: any = new Error(
          'Driver can only be activated after Documents, Video KYC, and Driving Test are all approved'
        );
        err.statusCode = 400;
        throw err;
      }

      onboardingUpdate = ", onboarding_status = 'ONBOARDING_COMPLETED', documents_submitted = true";
    }

    await query(
      `UPDATE drivers SET status = $1, status_reason = $2, updated_at = NOW() ${onboardingUpdate} WHERE ${idColumn} = $3`,
      [status, reason || null, id]
    );
  }

  static async verifyDriver(id: string, kycStatus: string) {
    logger.info(`verifyDriver called for ID: ${id}, kycStatus: ${kycStatus}`);
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const isUuid = uuidRegex.test(id);
    const idColumn = isUuid ? 'id' : 't2d_id';

    const kycData = JSON.stringify({
      overallStatus: kycStatus,
      verifiedAt: kycStatus === 'verified' ? new Date().toISOString() : null,
    });

    if (kycStatus === 'verified') {
      const internalId = await this.resolveUuid(id);

      // Verify all documents first so stage check reflects latest state
      await query(
        "UPDATE driver_documents SET status = 'verified', verified_at = NOW() WHERE driver_id = $1",
        [internalId]
      );

      const stageState = await this.getStageCompletionState(internalId);
      const currentOnboarding = String(stageState.driver?.onboarding_status || '').toUpperCase();

      if (stageState.allStagesCompleted) {
        await query(
          `UPDATE drivers SET kyc = COALESCE(kyc, '{}'::jsonb) || $1, status = 'active', documents_submitted = true, onboarding_status = 'ONBOARDING_COMPLETED', updated_at = NOW() WHERE ${idColumn} = $2`,
          [kycData, id]
        );
      } else {
        // Stage 1 (Documents Approved): keep driver in pending_verification until Video KYC and Driving Test complete
        const nextOnboarding =
          !currentOnboarding || PRE_KYC_ONBOARDING_STATUSES.has(currentOnboarding)
            ? 'DOCUMENTS_APPROVED'
            : currentOnboarding;
        await query(
          `UPDATE drivers SET kyc = COALESCE(kyc, '{}'::jsonb) || $1, status = 'pending_verification', documents_submitted = true, onboarding_status = $3, updated_at = NOW() WHERE ${idColumn} = $2`,
          [kycData, id, nextOnboarding]
        );
      }
    } else {
      await query(
        `UPDATE drivers SET kyc = COALESCE(kyc, '{}'::jsonb) || $1, updated_at = NOW() WHERE ${idColumn} = $2`,
        [kycData, id]
      );
    }
  }

  static async updateProfile(id: string, data: any) {
    const fields: string[] = [];
    const values: any[] = [];
    let counter = 1;

    // Auto-compute full_name if first_name or last_name is being updated
    if (data.first_name !== undefined || data.last_name !== undefined) {
      // If only one is provided, we need to fetch the other from DB
      if (data.first_name === undefined || data.last_name === undefined) {
        const existing = await query('SELECT first_name, last_name FROM drivers WHERE id = $1', [
          id,
        ]);
        if (existing.rows.length > 0) {
          const firstName = data.first_name ?? existing.rows[0].first_name ?? '';
          const lastName = data.last_name ?? existing.rows[0].last_name ?? '';
          data.full_name = `${firstName} ${lastName}`.trim();
        }
      } else {
        data.full_name = `${data.first_name} ${data.last_name}`.trim();
      }
    }

    // Map 'dob' from frontend to 'date_of_birth' for database
    if (data.dob !== undefined && data.date_of_birth === undefined) {
      data.date_of_birth = data.dob;
    }

    const allowedFields = [
      'first_name',
      'last_name',
      'full_name',
      'email',
      'phone_number',
      'date_of_birth',
      'gender',
      'role',
      'address',
      'subscription_eligibility',
    ];

    for (const key of allowedFields) {
      if (data[key] !== undefined) {
        if (key === 'address' || key === 'subscription_eligibility') {
          fields.push(`${key} = $${counter}`);
          values.push(JSON.stringify(data[key]));
        } else {
          fields.push(`${key} = $${counter}`);
          values.push(data[key]);
        }
        counter++;
      }
    }

    if (fields.length === 0) return;

    values.push(id);
    const sql = `UPDATE drivers SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $${counter} RETURNING *`;

    const result = await query(sql, values);
    return result.rows[0];
  }

  /**
   * Creates a driver record via admin offline onboarding.
   * Sets the driver as active + verified immediately (admin physically verified docs).
   */
  static async createDriverOffline(data: {
    first_name: string;
    last_name: string;
    phone_number: string;
    alternate_contact?: string;
    email: string;
    date_of_birth: string;
    gender: string;
    language?: string;
    address: {
      street: string;
      city: string;
      state: string;
      country: string;
      pincode: string;
    };
    documents: Array<{
      document_type: string;
      document_number?: string;
      document_url: any;
      expiry_date?: string;
    }>;
  }) {
    // Use a transaction so that if any step fails, everything is rolled back
    const client = await pool!.connect();

    try {
      await client.query('BEGIN');

      // 1. Check if phone already exists
      const existingDriver = await client.query(
        'SELECT id FROM drivers WHERE phone_number = $1 AND is_deleted = false',
        [data.phone_number]
      );
      if (existingDriver.rows.length > 0) {
        throw new Error('A driver with this phone number already exists');
      }

      // 2. Check if email already exists
      if (data.email) {
        const existingEmail = await client.query(
          'SELECT id FROM drivers WHERE email = $1 AND is_deleted = false',
          [data.email]
        );
        if (existingEmail.rows.length > 0) {
          throw new Error('A driver with this email already exists');
        }
      }

      // 3. Generate a unique t2driver
      const vdriveIdResult = await client.query(
        "SELECT 'VD-' || LPAD(CAST(COALESCE(MAX(CAST(SUBSTRING(t2d_id FROM 4) AS INTEGER)), 0) + 1 AS TEXT), 7, '0') as next_id FROM drivers WHERE t2d_id LIKE 'VD-%'"
      );
      const vdriveId = vdriveIdResult.rows[0]?.next_id || 'VD-0000001';

      // 4. Insert the driver
      const full_name = `${data.first_name} ${data.last_name}`.trim();
      const kycData = JSON.stringify({
        overallStatus: 'verified',
        verifiedAt: new Date().toISOString(),
      });

      const driverResult = await client.query(
        `INSERT INTO drivers (
          first_name, last_name, full_name, phone_number, alternate_contact,
          email, date_of_birth, gender, language, address,
          t2d_id, status, onboarding_status, documents_submitted,
          kyc, role, rating, total_trips, total_earnings,
          availability, is_deleted, created_at, updated_at, signup_source
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9, $10,
          $11, 'active', 'ONBOARDING_COMPLETED', true,
          $12, 'driver', 0, 0, 0,
          '{"online": false, "last_active": null}'::jsonb, false, NOW(), NOW(), 'offline'
        ) RETURNING id`,
        [
          data.first_name,
          data.last_name,
          full_name,
          data.phone_number,
          data.alternate_contact || null,
          data.email,
          data.date_of_birth,
          data.gender,
          data.language || 'en',
          JSON.stringify(data.address),
          vdriveId,
          kycData,
        ]
      );

      const driverId = driverResult.rows[0].id;

      // 5. Insert documents (all set as verified since admin verified in person)
      if (data.documents && data.documents.length > 0) {
        for (const doc of data.documents) {
          // Always JSON.stringify so that both strings and objects are valid JSON for the DB
          const docUrl = JSON.stringify(doc.document_url);

          await client.query(
            `INSERT INTO driver_documents (
              driver_id, document_type, document_url, status
            ) VALUES ($1, $2, $3, 'verified')`,
            [
              driverId,
              doc.document_type,
              docUrl,
            ]
          );
        }
      }

      await client.query('COMMIT');

      logger.info(`Offline onboarding completed for driver ${driverId} (${vdriveId})`);

      // Return the fully hydrated driver
      return this.findById(driverId);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  static async createDriverOnline(data: {
    first_name: string;
    last_name: string;
    phone_number: string;
    alternate_contact?: string;
    email: string;
    date_of_birth: string;
    gender: string;
    language?: string;
    address: {
      street: string;
      city: string;
      state: string;
      country: string;
      pincode: string;
    };
    documents: Array<{
      document_type: string;
      document_number?: string;
      document_url: any;
      expiry_date?: string;
    }>;
  }) {
    // Use a transaction so that if any step fails, everything is rolled back
    const client = await pool!.connect();

    try {
      await client.query('BEGIN');

      // 1. Check if phone already exists
      const existingDriver = await client.query(
        'SELECT id FROM drivers WHERE phone_number = $1 AND is_deleted = false',
        [data.phone_number]
      );
      if (existingDriver.rows.length > 0) {
        throw new Error('A driver with this phone number already exists');
      }

      // 2. Check if email already exists
      if (data.email) {
        const existingEmail = await client.query(
          'SELECT id FROM drivers WHERE email = $1 AND is_deleted = false',
          [data.email]
        );
        if (existingEmail.rows.length > 0) {
          throw new Error('A driver with this email already exists');
        }
      }

      // 3. Generate a unique t2driver
      const vdriveIdResult = await client.query(
        "SELECT 'VD-' || LPAD(CAST(COALESCE(MAX(CAST(SUBSTRING(t2d_id FROM 4) AS INTEGER)), 0) + 1 AS TEXT), 7, '0') as next_id FROM drivers WHERE t2d_id LIKE 'VD-%'"
      );
      const vdriveId = vdriveIdResult.rows[0]?.next_id || 'VD-0000001';

      // 4. Insert the driver with PENDING status
      const full_name = `${data.first_name} ${data.last_name}`.trim();
      const kycData = JSON.stringify({
        overallStatus: 'pending',
        verifiedAt: null,
      });

      const driverResult = await client.query(
        `INSERT INTO drivers (
          first_name, last_name, full_name, phone_number, alternate_contact,
          email, date_of_birth, gender, language, address,
          t2d_id, status, onboarding_status, documents_submitted,
          kyc, role, rating, total_trips, total_earnings,
          availability, is_deleted, created_at, updated_at, signup_source
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9, $10,
          $11, 'pending_verification', 'DOCS_SUBMITTED', true,
          $12, 'driver', 0, 0, 0,
          '{"online": false, "last_active": null}'::jsonb, false, NOW(), NOW(), 'web'
        ) RETURNING id`,
        [
          data.first_name,
          data.last_name,
          full_name,
          data.phone_number,
          data.alternate_contact || null,
          data.email,
          data.date_of_birth,
          data.gender,
          data.language || 'en',
          JSON.stringify(data.address),
          vdriveId,
          kycData,
        ]
      );

      const driverId = driverResult.rows[0].id;

      // 5. Insert documents with 'pending' status
      if (data.documents && data.documents.length > 0) {
        for (const doc of data.documents) {
          const docUrl = JSON.stringify(doc.document_url);

          await client.query(
            `INSERT INTO driver_documents (
              driver_id, document_type, document_number, document_url, status
            ) VALUES ($1, $2, $3, $4, 'pending')`,
            [
              driverId,
              doc.document_type,
              doc.document_number || null,
              docUrl,
            ]
          );
        }
      }

      await client.query('COMMIT');

      logger.info(`Online application submitted for driver ${driverId} (${vdriveId})`);

      // Return the fully hydrated driver
      return this.findById(driverId);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  static async getDashboardStats() {
    const totalResult = await query('SELECT COUNT(*) FROM drivers WHERE is_deleted = false');
    const activeResult = await query(
      "SELECT COUNT(*) FROM drivers WHERE is_deleted = false AND status = 'active'"
    );

    const getRevenueQuery = (dateFilter: string, dsDateFilter: string) => `
      SELECT 
        COALESCE((SELECT SUM(amount) FROM driver_recharges WHERE LOWER(status) IN ('success', 'completed', 'paid') ${dateFilter}), 0) +
        COALESCE((SELECT SUM(amount) FROM subscription_payments WHERE LOWER(payment_status) IN ('success', 'completed', 'paid') ${dateFilter}), 0) +
        COALESCE((SELECT SUM(
            CASE 
              WHEN ds.billing_cycle IN ('DAILY', 'day') THEN rp.daily_price
              WHEN ds.billing_cycle IN ('WEEKLY', 'week') THEN rp.weekly_price
              WHEN ds.billing_cycle IN ('MONTHLY', 'month') THEN rp.monthly_price
              ELSE 0
            END
          )
          FROM driver_subscriptions ds
          JOIN recharge_plans rp ON ds.plan_id = rp.id
          WHERE ds.status = 'active' ${dsDateFilter}), 0)
      AS revenue
    `;

    // Today's boundaries
    const today = 'CURRENT_DATE';

    // Today's metrics
    const todayUsersResult = await query(`SELECT COUNT(*) FROM users WHERE created_at >= ${today}`);
    const todayDriversResult = await query(
      `SELECT COUNT(*) FROM drivers WHERE created_at >= ${today} AND is_deleted = false`
    );
    const todaySubscriptionsResult = await query(
      `SELECT COUNT(*) FROM driver_subscriptions WHERE created_at >= ${today} AND status = 'active'`
    );
    const todayTripsResult = await query(
      `SELECT COUNT(*) as total
       FROM trips WHERE created_at >= ${today} AND trip_status = 'COMPLETED'`
    );
    const todayBookingsResult = await query(
      `SELECT COUNT(*) as total FROM trips WHERE created_at >= ${today}`
    );
    const todayRequestedResult = await query(
      `SELECT COUNT(*) as total FROM trips WHERE created_at >= ${today} AND trip_status = 'REQUESTED'`
    );
    const todayRevenueResult = await query(getRevenueQuery(`AND created_at >= ${today}`, `AND ds.created_at >= ${today}`));

    // Total counts (Lifetime)
    const totalUsersResult = await query('SELECT COUNT(*) FROM users');
    const activeUsersResult = await query("SELECT COUNT(*) FROM users WHERE status = 'active'");
    const totalSubscriptionsResult = await query(
      "SELECT COUNT(*) FROM driver_subscriptions WHERE status = 'active'"
    );
    const totalEarningsResult = await query(getRevenueQuery('', ''));
    const totalTripsResult = await query("SELECT COUNT(*) FROM trips WHERE trip_status = 'COMPLETED'");
    const totalBookingsResult = await query("SELECT COUNT(*) FROM trips");
    const totalRequestedResult = await query("SELECT COUNT(*) FROM trips WHERE trip_status = 'REQUESTED'");

    // Yesterday's metrics for trends
    const yesterday = "CURRENT_DATE - INTERVAL '1 day'";
    const yesterdayUsersResult = await query(
      `SELECT COUNT(*) FROM users WHERE created_at >= ${yesterday} AND created_at < ${today}`
    );
    const yesterdayDriversResult = await query(
      `SELECT COUNT(*) FROM drivers WHERE created_at >= ${yesterday} AND created_at < ${today} AND is_deleted = false`
    );
    const yesterdaySubscriptionsResult = await query(
      `SELECT COUNT(*) FROM driver_subscriptions WHERE created_at >= ${yesterday} AND created_at < ${today} AND status = 'active'`
    );
    const yesterdayTripsResult = await query(
      `SELECT COUNT(*) as total 
       FROM trips WHERE created_at >= ${yesterday} AND created_at < ${today} AND trip_status = 'COMPLETED'`
    );
    const yesterdayBookingsResult = await query(
      `SELECT COUNT(*) as total FROM trips WHERE created_at >= ${yesterday} AND created_at < ${today}`
    );
    const yesterdayRequestedResult = await query(
      `SELECT COUNT(*) as total FROM trips WHERE created_at >= ${yesterday} AND created_at < ${today} AND trip_status = 'REQUESTED'`
    );
    const yesterdayRevenueResult = await query(getRevenueQuery(`AND created_at >= ${yesterday} AND created_at < ${today}`, `AND ds.created_at >= ${yesterday} AND ds.created_at < ${today}`));

    // Dynamic counts: Available (Online & no active trip) vs On Trip (Active trip)
    const onlineResult = await query(
      "SELECT COUNT(*) FROM drivers WHERE is_deleted = false AND (availability->>'online' = 'true' OR availability->>'status' = 'ONLINE')"
    );

    const onTripResult = await query(
      "SELECT COUNT(DISTINCT driver_id) FROM trips WHERE trip_status IN ('ACCEPTED', 'ARRIVING', 'ARRIVED', 'LIVE', 'DESTINATION_REACHED')"
    );

    // Scheduled Rides
    const totalScheduledResult = await query(
      "SELECT COUNT(*) FROM trips WHERE booking_type = 'SCHEDULED' AND trip_status NOT IN ('CANCELLED', 'COMPLETED', 'MID_CANCELLED')"
    );
    const todayScheduledResult = await query(
      `SELECT COUNT(*) FROM trips WHERE booking_type = 'SCHEDULED' AND trip_status NOT IN ('CANCELLED', 'COMPLETED', 'MID_CANCELLED') AND created_at >= ${today}`
    );
    const acceptedScheduledResult = await query(
      "SELECT COUNT(*) FROM trips WHERE booking_type = 'SCHEDULED' AND trip_status = 'ACCEPTED'"
    );

    // Onboarding Pipeline
    const pendingVerificationsResult = await query(
      "SELECT COUNT(*) FROM drivers WHERE is_deleted = false AND (kyc->>'overallStatus' = 'pending' OR kyc IS NULL) AND (documents_submitted = true OR id IN (SELECT driver_id FROM driver_documents))"
    );
    const documentExpiryAlertsResult = await query(
      "SELECT COUNT(DISTINCT driver_id) FROM driver_documents WHERE expiry_date <= CURRENT_DATE + INTERVAL '7 days' AND expiry_date >= CURRENT_DATE"
    );

    // Compliance Health calculation
    const verifiedDriversResult = await query(
      "SELECT COUNT(*) FROM drivers WHERE is_deleted = false AND kyc->>'overallStatus' = 'verified'"
    );
    const verifiedDriversCount = parseInt(verifiedDriversResult.rows[0]?.count || '0');
    const totalDriversCount = parseInt(totalResult.rows[0]?.count || '0');
    const complianceHealth =
      totalDriversCount > 0 ? Math.round((verifiedDriversCount / totalDriversCount) * 100) : 100;

    // Onboarding pipeline counts — computed here so the dashboard needs only
    // `dashboard.read`. Logic mirrors the former client-side filter exactly so the
    // numbers stay identical (was OnboardingMetrics fetching the full /api/drivers list).
    const pipelineResult = await query(
      'SELECT status, onboarding_status FROM drivers WHERE is_deleted = false'
    );
    const pipeline = pipelineResult.rows.filter(
      (d: { status?: string; onboarding_status?: string }) =>
        d.status === 'pending' ||
        d.status === 'pending_verification' ||
        d.status === 'rejected' ||
        (d.onboarding_status &&
          !['ONBOARDING_COMPLETED', 'SUBSCRIPTION_ACTIVE', 'ACTIVE'].includes(d.onboarding_status))
    );
    const onboardingPending = pipeline.filter(
      (d: { status?: string; onboarding_status?: string }) =>
        d.status !== 'rejected' && d.onboarding_status !== 'DOCS_REJECTED'
    ).length;
    const onboardingDocRejected = pipeline.filter(
      (d: { status?: string; onboarding_status?: string }) =>
        d.status !== 'rejected' && d.onboarding_status === 'DOCS_REJECTED'
    ).length;
    const onboardingRejected = pipeline.filter(
      (d: { status?: string }) => d.status === 'rejected'
    ).length;

    const activeTripsCount = parseInt(onTripResult.rows[0]?.count || '0');
    const onlineCount = parseInt(onlineResult.rows[0]?.count || '0');

    // Helper to calculate trend
    const calculateTrend = (curr: number, prev: number) => {
      if (prev === 0) return curr > 0 ? '+100%' : '0%';
      const diff = ((curr - prev) / prev) * 100;
      return `${diff > 0 ? '+' : ''}${Math.round(diff)}%`;
    };

    const stats = {
      todayNewUsers: parseInt(todayUsersResult.rows[0]?.count || '0'),
      todayNewDrivers: parseInt(todayDriversResult.rows[0]?.count || '0'),
      todaySubscriptions: parseInt(todaySubscriptionsResult.rows[0]?.count || '0'),
      todayTrips: parseInt(todayTripsResult.rows[0]?.total || '0'),
      todayRevenue: parseFloat(todayRevenueResult.rows[0]?.revenue || '0'),
      todayBookings: parseInt(todayBookingsResult.rows[0]?.total || '0'),
      todayRequestedRides: parseInt(todayRequestedResult.rows[0]?.total || '0'),

      yesterdayUsers: parseInt(yesterdayUsersResult.rows[0]?.count || '0'),
      yesterdayDrivers: parseInt(yesterdayDriversResult.rows[0]?.count || '0'),
      yesterdaySubscriptions: parseInt(yesterdaySubscriptionsResult.rows[0]?.count || '0'),
      yesterdayTrips: parseInt(yesterdayTripsResult.rows[0]?.total || '0'),
      yesterdayRevenue: parseFloat(yesterdayRevenueResult.rows[0]?.revenue || '0'),
      yesterdayBookings: parseInt(yesterdayBookingsResult.rows[0]?.total || '0'),
      yesterdayRequestedRides: parseInt(yesterdayRequestedResult.rows[0]?.total || '0'),
    };

    return {
      totalDrivers: totalDriversCount,
      activeDrivers: parseInt(activeResult.rows[0]?.count || '0'),
      availableDrivers: Math.max(0, onlineCount - activeTripsCount),
      onTripDrivers: activeTripsCount,
      totalTrips: parseInt(totalTripsResult.rows[0]?.count || '0'),
      totalBookings: parseInt(totalBookingsResult.rows[0]?.count || '0'),
      totalRequestedRides: parseInt(totalRequestedResult.rows[0]?.count || '0'),
      totalScheduledRides: parseInt(totalScheduledResult.rows[0]?.count || '0'),
      todayScheduledRides: parseInt(todayScheduledResult.rows[0]?.count || '0'),
      acceptedScheduledRides: parseInt(acceptedScheduledResult.rows[0]?.count || '0'),
      todayNewUsers: stats.todayNewUsers,
      todayNewDrivers: stats.todayNewDrivers,
      todaySubscriptions: stats.todaySubscriptions,
      totalUsers: parseInt(totalUsersResult.rows[0]?.count || '0'),
      activeUsers: parseInt(activeUsersResult.rows[0]?.count || '0'),
      totalSubscriptions: parseInt(totalSubscriptionsResult.rows[0]?.count || '0'),
      totalEarnings: parseFloat(totalEarningsResult.rows[0]?.revenue || '0'),
      todayTrips: stats.todayTrips,
      todayRevenue: stats.todayRevenue,
      pendingVerifications: parseInt(pendingVerificationsResult.rows[0]?.count || '0'),
      documentExpiryAlerts: parseInt(documentExpiryAlertsResult.rows[0]?.count || '0'),
      onboardingPending,
      onboardingDocRejected,
      onboardingRejected,
      complianceHealth,
      lastSyncAt: new Date().toISOString(),
      trends: {
        users: calculateTrend(stats.todayNewUsers, stats.yesterdayUsers),
        drivers: calculateTrend(stats.todayNewDrivers, stats.yesterdayDrivers),
        subscriptions: calculateTrend(stats.todaySubscriptions, stats.yesterdaySubscriptions),
        trips: calculateTrend(stats.todayTrips, stats.yesterdayTrips),
        revenue: calculateTrend(stats.todayRevenue, stats.yesterdayRevenue),
        bookings: calculateTrend(stats.todayBookings, stats.yesterdayBookings),
        requestedRides: calculateTrend(stats.todayRequestedRides, stats.yesterdayRequestedRides),
      },
    };
  }

  static async getRidesOverview(startDate?: string, endDate?: string) {
    let dateFilter = `WHERE trip_status = 'COMPLETED'`;
    const params: any[] = [];
    if (startDate && endDate) {
      dateFilter = `WHERE created_at >= $1::date AND created_at < ($2::date + interval '1 day') AND trip_status = 'COMPLETED'`;
      params.push(startDate, endDate);
    }
    
    const result = await query(
      `SELECT to_char(created_at, 'Dy') as name, COUNT(*) as rides 
       FROM trips 
       ${dateFilter} 
       GROUP BY name`,
      params
    );

    const dataMap: Record<string, number> = {};
    for (const row of result.rows) {
      dataMap[row.name] = parseInt(row.rides || '0');
    }

    const chartData = [
      { name: 'Mon', rides: dataMap['Mon'] || 0 },
      { name: 'Tue', rides: dataMap['Tue'] || 0 },
      { name: 'Wed', rides: dataMap['Wed'] || 0 },
      { name: 'Thu', rides: dataMap['Thu'] || 0 },
      { name: 'Fri', rides: dataMap['Fri'] || 0 },
      { name: 'Sat', rides: dataMap['Sat'] || 0 },
      { name: 'Sun', rides: dataMap['Sun'] || 0 },
    ];

    return { chartData };
  }
}
