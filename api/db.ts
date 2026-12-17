/**
 * HETTETY v4 — Neon Serverless PostgreSQL Parameterized CRUD Data Plane (/api/db)
 *
 * Security Invariants:
 *   1. Strict static allowlist of tables — zero dynamic SQL identifier interpolation.
 *   2. Parameterized queries everywhere (`$1`, `$2`, ... or tagged template literals).
 *   3. Server-enforced authentication, RBAC, and record ownership checks per table.
 *   4. Password hashes are NEVER returned by any read path.
 *   5. Non-admins cannot self-verify properties, self-approve documents, or elevate roles.
 *   6. Fails closed (HTTP 503) in production when Neon DATABASE_URL is absent.
 */

import crypto from 'crypto';
import {
  isNeonConfigured,
  getNeonSql,
  ensureNeonSchema,
  devMemoryStore,
} from './_lib/neon.js';
import {
  isSuperAdminEmail,
  verifyAuthHeaderAsync,
  normalizeEmail,
  getQueryParams,
  type VerifiedAuthUser,
} from './_lib/auth.js';
import {
  asArray,
  mapPropertyRowToDomain,
  mapUserRowToDomain,
  mapDocumentRowToDomain,
  mapPurchaseRowToDomain,
  mapChatSessionRowToDomain,
  mapNotificationRowToDomain,
  mapReviewRowToDomain,
  mapReportRowToDomain,
  mapAlertRowToDomain,
  mapContactRowToDomain,
  mapLeadRowToDomain,
  mapViewingRowToDomain,
} from './_lib/mappers.js';
import {
  EMAIL_REGEX,
  parseJsonBodyStrict,
  validateHttpUrl,
} from './_lib/validation.js';
import {
  collectPropertyStorageKeys,
  deleteStorageKeysBestEffort,
  extractStoragePathFromUrl,
} from './_lib/storage.js';
import type { Property, Notification, ChatSession } from '../src/types.js';

export { mapPropertyRowToDomain };

type CanonicalTable =
  | 'properties'
  | 'users'
  | 'user_documents'
  | 'purchases'
  | 'chat_sessions'
  | 'notifications'
  | 'reviews'
  | 'reports'
  | 'alert_subscriptions'
  | 'contact_messages'
  | 'crm_leads'
  | 'viewing_appointments';

const TABLE_ALIASES: Record<string, CanonicalTable> = {
  properties: 'properties',
  users: 'users',
  user_documents: 'user_documents',
  userDocuments: 'user_documents',
  purchases: 'purchases',
  chat_sessions: 'chat_sessions',
  chatSessions: 'chat_sessions',
  notifications: 'notifications',
  reviews: 'reviews',
  reports: 'reports',
  alertSubscriptions: 'alert_subscriptions',
  alert_subscriptions: 'alert_subscriptions',
  contactMessages: 'contact_messages',
  contact_messages: 'contact_messages',
  crm_leads: 'crm_leads',
  crmLeads: 'crm_leads',
  viewing_appointments: 'viewing_appointments',
  viewingAppointments: 'viewing_appointments',
};

const MATERIAL_PROPERTY_FIELDS = [
  'title',
  'price',
  'currency',
  'location',
  'area',
  'areaTo',
  'status',
  'propertyType',
  'compound',
  'developer',
  'contactPhone',
  'legalDocs',
  'registrationNumber',
  'courtSignatureValidity',
  'isResale',
  'gardenArea',
  'roofArea',
  'maintenanceFee',
  'images',
  'imageUrl',
] as const;

function getDevTableMap(table: CanonicalTable): Map<string, Record<string, any>> {
  return devMemoryStore[table] as Map<string, Record<string, any>>;
}

function stripAdminOnlyPropertyFields(data: Record<string, any>, isAdmin: boolean): Record<string, any> {
  if (isAdmin) return { ...data };
  const safe = { ...data };
  // Non-admins may only downgrade verificationStatus to Pending (or set isVerified: false); never self-verify/reject.
  if (safe.verificationStatus !== 'Pending') {
    delete safe.verificationStatus;
  }
  if (safe.isVerified !== false) {
    delete safe.isVerified;
  }
  delete safe.verifiedBy;
  delete safe.verifiedAt;
  delete safe.reviewNote;
  delete safe.rejectedAt;
  return safe;
}

function hasMaterialPropertyChange(existing: Record<string, any>, patch: Record<string, any>): boolean {
  return MATERIAL_PROPERTY_FIELDS.some((field) => {
    if (!(field in patch) || patch[field] === undefined) return false;
    return JSON.stringify(patch[field]) !== JSON.stringify(existing[field]);
  });
}

function stripAdminOnlyDocumentFields(data: Record<string, any>, isAdmin: boolean): Record<string, any> {
  if (isAdmin) return { ...data };
  const safe = { ...data };
  delete safe.reviewStatus;
  delete safe.reviewedBy;
  delete safe.reviewedAt;
  delete safe.reviewNote;
  return safe;
}

async function fetchRecordById(table: CanonicalTable, id: string): Promise<Record<string, any> | null> {
  if (!isNeonConfigured()) {
    const raw = getDevTableMap(table).get(id) || null;
    if (!raw) return null;
    return table === 'users' ? mapUserRowToDomain(raw) : raw;
  }
  await ensureNeonSchema();
  const sql = getNeonSql();
  let rows: Record<string, any>[];
  switch (table) {
    case 'properties':
      rows = (await sql`SELECT * FROM properties WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapPropertyRowToDomain(rows[0]) : null;
    case 'users':
      rows = (await sql`SELECT * FROM users WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapUserRowToDomain(rows[0]) : null;
    case 'user_documents':
      rows = (await sql`SELECT * FROM user_documents WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapDocumentRowToDomain(rows[0]) : null;
    case 'purchases':
      rows = (await sql`SELECT * FROM purchases WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapPurchaseRowToDomain(rows[0]) : null;
    case 'chat_sessions':
      rows = (await sql`SELECT * FROM chat_sessions WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapChatSessionRowToDomain(rows[0]) : null;
    case 'notifications':
      rows = (await sql`SELECT * FROM notifications WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapNotificationRowToDomain(rows[0]) : null;
    case 'reviews':
      rows = (await sql`SELECT * FROM reviews WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapReviewRowToDomain(rows[0]) : null;
    case 'reports':
      rows = (await sql`SELECT * FROM reports WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapReportRowToDomain(rows[0]) : null;
    case 'alert_subscriptions':
      rows = (await sql`SELECT * FROM alert_subscriptions WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapAlertRowToDomain(rows[0]) : null;
    case 'contact_messages':
      rows = (await sql`SELECT * FROM contact_messages WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapContactRowToDomain(rows[0]) : null;
    case 'crm_leads':
      rows = (await sql`SELECT * FROM crm_leads WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapLeadRowToDomain(rows[0]) : null;
    case 'viewing_appointments':
      rows = (await sql`SELECT * FROM viewing_appointments WHERE id = ${id} LIMIT 1`) as Record<string, any>[];
      return rows[0] ? mapViewingRowToDomain(rows[0]) : null;
  }
}

async function insertPropertyNeon(prop: Record<string, any>): Promise<Property | null> {
  await ensureNeonSchema();
  const sql = getNeonSql();
  const rows = (await sql`
    INSERT INTO properties (
      id, author_uid, title, description, price, currency, location, compound, developer,
      property_type, bedrooms, bathrooms, area, area_to, garden_area, roof_area, floor,
      finishing, view_desc, furnished, delivery_date, delivery_timeline, status, availability,
      listing_state, lifecycle_status, is_verified, verification_status, verified_by, verified_at,
      review_note, rejected_at, image_url, images, panoramas, floor_plan_urls, depth_maps,
      video_url, digital_twin_url, three_d_tour, payment_plans, payment_methods, amenities,
      trust_matrix, granular_verification, registration_number, court_signature_validity,
      is_resale, yalla_sahel, village, contact_phone, lat, lng, unit_code, unit_model,
      building_type, floors_description, maintenance_fee, phase, project_area_feddan,
      green_space_percent, financing, master_plan_url, legal_docs, publish_date, raw_payload,
      updated_at
    )
    VALUES (
      ${prop.id},
      ${prop.authorUid || null},
      ${String(prop.title || 'Untitled Property').slice(0, 250)},
      ${prop.description ?? null},
      ${Number(prop.price || 0)},
      ${prop.currency || 'EGP'},
      ${String(prop.location || 'Egypt').slice(0, 200)},
      ${prop.compound ?? null},
      ${prop.developer ?? null},
      ${prop.propertyType ?? null},
      ${Number(prop.bedrooms || 0)},
      ${Number(prop.bathrooms || 0)},
      ${Number(prop.area || 0)},
      ${prop.areaTo != null ? Number(prop.areaTo) : null},
      ${prop.gardenArea != null ? Number(prop.gardenArea) : null},
      ${prop.roofArea != null ? Number(prop.roofArea) : null},
      ${prop.floor ?? null},
      ${prop.finishing ?? null},
      ${prop.view ?? null},
      ${Boolean(prop.furnished ?? false)},
      ${prop.deliveryDate ?? null},
      ${prop.deliveryTimeline ?? null},
      ${prop.status || 'For Sale'},
      ${prop.availability || 'Available'},
      ${prop.listingState || 'Live'},
      ${prop.lifecycleStatus ?? null},
      ${Boolean(prop.isVerified ?? false)},
      ${prop.verificationStatus || 'Pending'},
      ${prop.verifiedBy ?? null},
      ${prop.verifiedAt ? new Date(prop.verifiedAt).toISOString() : null}::timestamptz,
      ${prop.reviewNote ?? null},
      ${prop.rejectedAt ? new Date(prop.rejectedAt).toISOString() : null}::timestamptz,
      ${prop.imageUrl || ''},
      ${JSON.stringify(asArray(prop.images))}::jsonb,
      ${JSON.stringify(asArray(prop.panoramas))}::jsonb,
      ${JSON.stringify(asArray(prop.floorPlanUrls))}::jsonb,
      ${JSON.stringify(asArray(prop.depthMaps))}::jsonb,
      ${prop.videoUrl ?? null},
      ${prop.digitalTwinUrl ?? null},
      ${prop.threeDTour ? JSON.stringify(prop.threeDTour) : null}::jsonb,
      ${JSON.stringify(asArray(prop.paymentPlans))}::jsonb,
      ${JSON.stringify(asArray(prop.paymentMethods))}::jsonb,
      ${JSON.stringify(asArray(prop.amenities))}::jsonb,
      ${prop.trustMatrix ? JSON.stringify(prop.trustMatrix) : null}::jsonb,
      ${prop.granularVerification ? JSON.stringify(prop.granularVerification) : null}::jsonb,
      ${prop.registrationNumber ?? null},
      ${Boolean(prop.courtSignatureValidity ?? false)},
      ${Boolean(prop.isResale ?? false)},
      ${Boolean(prop.yallaSahel ?? false)},
      ${prop.village ?? null},
      ${prop.contactPhone ?? null},
      ${prop.lat != null ? Number(prop.lat) : null},
      ${prop.lng != null ? Number(prop.lng) : null},
      ${prop.unitCode ?? null},
      ${prop.unitModel ?? null},
      ${prop.buildingType ?? null},
      ${prop.floorsDescription ?? null},
      ${prop.maintenanceFee != null ? Number(prop.maintenanceFee) : null},
      ${prop.phase ?? null},
      ${prop.projectAreaFeddan != null ? Number(prop.projectAreaFeddan) : null},
      ${prop.greenSpacePercent != null ? Number(prop.greenSpacePercent) : null},
      ${JSON.stringify(asArray(prop.financing))}::jsonb,
      ${prop.masterPlanUrl ?? null},
      ${JSON.stringify(asArray(prop.legalDocs))}::jsonb,
      ${prop.publishDate || new Date().toISOString()},
      ${JSON.stringify(prop)}::jsonb,
      NOW()
    )
    ON CONFLICT (id) DO NOTHING
    RETURNING *
  `) as Record<string, any>[];

  return rows[0] ? mapPropertyRowToDomain(rows[0]) : null;
}

async function updatePropertyNeon(prop: Record<string, any>): Promise<Property> {
  await ensureNeonSchema();
  const sql = getNeonSql();
  const rows = (await sql`
    UPDATE properties SET
      author_uid = ${prop.authorUid || null},
      title = ${String(prop.title || 'Untitled Property').slice(0, 250)},
      description = ${prop.description ?? null},
      price = ${Number(prop.price || 0)},
      currency = ${prop.currency || 'EGP'},
      location = ${String(prop.location || 'Egypt').slice(0, 200)},
      compound = ${prop.compound ?? null},
      developer = ${prop.developer ?? null},
      property_type = ${prop.propertyType ?? null},
      bedrooms = ${Number(prop.bedrooms || 0)},
      bathrooms = ${Number(prop.bathrooms || 0)},
      area = ${Number(prop.area || 0)},
      area_to = ${prop.areaTo != null ? Number(prop.areaTo) : null},
      garden_area = ${prop.gardenArea != null ? Number(prop.gardenArea) : null},
      roof_area = ${prop.roofArea != null ? Number(prop.roofArea) : null},
      floor = ${prop.floor ?? null},
      finishing = ${prop.finishing ?? null},
      view_desc = ${prop.view ?? null},
      furnished = ${Boolean(prop.furnished ?? false)},
      delivery_date = ${prop.deliveryDate ?? null},
      delivery_timeline = ${prop.deliveryTimeline ?? null},
      status = ${prop.status || 'For Sale'},
      availability = ${prop.availability || 'Available'},
      listing_state = ${prop.listingState || 'Live'},
      lifecycle_status = ${prop.lifecycleStatus ?? null},
      is_verified = ${Boolean(prop.isVerified ?? false)},
      verification_status = ${prop.verificationStatus || 'Pending'},
      verified_by = ${prop.verifiedBy ?? null},
      verified_at = ${prop.verifiedAt ? new Date(prop.verifiedAt).toISOString() : null}::timestamptz,
      review_note = ${prop.reviewNote ?? null},
      rejected_at = ${prop.rejectedAt ? new Date(prop.rejectedAt).toISOString() : null}::timestamptz,
      image_url = ${prop.imageUrl || ''},
      images = ${JSON.stringify(asArray(prop.images))}::jsonb,
      panoramas = ${JSON.stringify(asArray(prop.panoramas))}::jsonb,
      floor_plan_urls = ${JSON.stringify(asArray(prop.floorPlanUrls))}::jsonb,
      depth_maps = ${JSON.stringify(asArray(prop.depthMaps))}::jsonb,
      video_url = ${prop.videoUrl ?? null},
      digital_twin_url = ${prop.digitalTwinUrl ?? null},
      three_d_tour = ${prop.threeDTour ? JSON.stringify(prop.threeDTour) : null}::jsonb,
      payment_plans = ${JSON.stringify(asArray(prop.paymentPlans))}::jsonb,
      payment_methods = ${JSON.stringify(asArray(prop.paymentMethods))}::jsonb,
      amenities = ${JSON.stringify(asArray(prop.amenities))}::jsonb,
      trust_matrix = ${prop.trustMatrix ? JSON.stringify(prop.trustMatrix) : null}::jsonb,
      granular_verification = ${prop.granularVerification ? JSON.stringify(prop.granularVerification) : null}::jsonb,
      registration_number = ${prop.registrationNumber ?? null},
      court_signature_validity = ${Boolean(prop.courtSignatureValidity ?? false)},
      is_resale = ${Boolean(prop.isResale ?? false)},
      yalla_sahel = ${Boolean(prop.yallaSahel ?? false)},
      village = ${prop.village ?? null},
      contact_phone = ${prop.contactPhone ?? null},
      lat = ${prop.lat != null ? Number(prop.lat) : null},
      lng = ${prop.lng != null ? Number(prop.lng) : null},
      unit_code = ${prop.unitCode ?? null},
      unit_model = ${prop.unitModel ?? null},
      building_type = ${prop.buildingType ?? null},
      floors_description = ${prop.floorsDescription ?? null},
      maintenance_fee = ${prop.maintenanceFee != null ? Number(prop.maintenanceFee) : null},
      phase = ${prop.phase ?? null},
      project_area_feddan = ${prop.projectAreaFeddan != null ? Number(prop.projectAreaFeddan) : null},
      green_space_percent = ${prop.greenSpacePercent != null ? Number(prop.greenSpacePercent) : null},
      financing = ${JSON.stringify(asArray(prop.financing))}::jsonb,
      master_plan_url = ${prop.masterPlanUrl ?? null},
      legal_docs = ${JSON.stringify(asArray(prop.legalDocs))}::jsonb,
      publish_date = ${prop.publishDate || new Date().toISOString()},
      raw_payload = ${JSON.stringify(prop)}::jsonb,
      updated_at = NOW()
    WHERE id = ${prop.id}
    RETURNING *
  `) as Record<string, any>[];

  return mapPropertyRowToDomain(rows[0]);
}

function assertOwnerOrAdmin(
  table: CanonicalTable,
  record: Record<string, any>,
  auth: VerifiedAuthUser
): boolean {
  if (auth.isAdmin) return true;
  switch (table) {
    case 'properties':
      return record.authorUid === auth.uid;
    case 'users':
      return record.id === auth.uid;
    case 'user_documents':
      return record.ownerUid === auth.uid;
    case 'purchases':
    case 'chat_sessions':
    case 'notifications':
    case 'reviews':
    case 'alert_subscriptions':
      return record.userId === auth.uid;
    case 'reports':
      return record.reporterId === auth.uid;
    case 'crm_leads':
    case 'viewing_appointments':
      return record.agentId === auth.uid || record.buyerId === auth.uid;
    case 'contact_messages':
      return false;
  }
}

function isPubliclyVisiblePropertyRecord(prop: Record<string, any> | null | undefined): boolean {
  if (!prop) return false;
  if ((prop.listingState || 'Live') !== 'Live') return false;
  if (prop.verificationStatus === 'Rejected') return false;
  if (prop.rejectedAt && prop.verificationStatus !== 'Verified') return false;
  return true;
}

function sanitizePropertyForViewer(
  prop: Record<string, any>,
  auth: VerifiedAuthUser | null
): Record<string, any> {
  const isOwnerOrAdmin = Boolean(auth?.isAdmin || (auth && prop.authorUid && prop.authorUid === auth.uid));
  if (isOwnerOrAdmin) return prop;
  const {
    legalDocs: _legalDocs,
    verifiedBy: _verifiedBy,
    reviewNote: _reviewNote,
    rejectedAt: _rejectedAt,
    authorUid: _authorUid,
    passwordHash: _passwordHash,
    password_hash: _passwordHashSnake,
    raw_payload: _rawPayload,
    ...publicFields
  } = prop;
  return publicFields;
}

function sanitizeReviewForViewer(
  review: Record<string, any>,
  auth: VerifiedAuthUser | null
): Record<string, any> {
  const isOwnerOrAdmin = Boolean(auth?.isAdmin || (auth && review.userId && review.userId === auth.uid));
  if (isOwnerOrAdmin) return review;
  const { email: _email, userEmail: _userEmail, ...publicReview } = review;
  return publicReview;
}

export default async function handler(req: any, res: any) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
    res.setHeader?.('Allow', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (process.env.NODE_ENV === 'production' && !isNeonConfigured()) {
    return res.status(503).json({
      error: 'DATABASE_NOT_CONFIGURED: Neon DATABASE_URL is required in production.',
    });
  }

  const query = getQueryParams(req);
  const parsedBody = parseJsonBodyStrict(req);
  if (!parsedBody.ok) {
    return res.status(400).json({ error: parsedBody.error });
  }
  const body = parsedBody.data;
  const rawTable = String(query.table || body.table || '').trim();
  const table = TABLE_ALIASES[rawTable];

  if (!table) {
    return res.status(400).json({
      error: `INVALID_TABLE: '${rawTable || '(empty)'}' is not an allowlisted data table.`,
    });
  }

  // Determine canonical operation
  const explicitAction = String(query.action || body.action || '').trim().toLowerCase();
  const recordId = String(query.id || body.id || body.data?.id || '').trim();
  let op: 'list' | 'get' | 'create' | 'update' | 'delete';

  if (explicitAction === 'list' || explicitAction === 'get' || explicitAction === 'create' || explicitAction === 'update' || explicitAction === 'upsert' || explicitAction === 'delete') {
    op = explicitAction === 'upsert' ? (recordId ? 'update' : 'create') : explicitAction;
  } else if (req.method === 'GET') {
    op = recordId ? 'get' : 'list';
  } else if (req.method === 'POST') {
    op = 'create';
  } else if (req.method === 'PATCH' || req.method === 'PUT') {
    op = 'update';
  } else {
    op = 'delete';
  }

  const auth = await verifyAuthHeaderAsync(req);

  try {
    // ========================================================================
    // READ OPERATIONS (LIST / GET)
    // ========================================================================
    if (op === 'list' || op === 'get') {
      const isPublicReadTable = table === 'properties' || table === 'reviews';
      if (!isPublicReadTable && !auth) {
        return res.status(401).json({ error: 'UNAUTHORIZED: Authentication required to read this table.' });
      }
      if (table === 'contact_messages' && !auth?.isAdmin) {
        return res.status(403).json({ error: 'FORBIDDEN: Admin privileges required.' });
      }

      if (op === 'get') {
        if (!recordId) return res.status(400).json({ error: 'INVALID_REQUEST: id is required.' });
        const item = await fetchRecordById(table, recordId);
        if (!item) return res.status(404).json({ error: 'NOT_FOUND' });

        if (!isPublicReadTable && auth && !assertOwnerOrAdmin(table, item, auth)) {
          return res.status(403).json({ error: 'FORBIDDEN: Not authorized to read this record.' });
        }
        if (
          table === 'properties' &&
          !auth?.isAdmin &&
          item.authorUid !== auth?.uid &&
          !isPubliclyVisiblePropertyRecord(item)
        ) {
          return res.status(404).json({ error: 'NOT_FOUND' });
        }

        const safeItem =
          table === 'properties'
            ? sanitizePropertyForViewer(item, auth)
            : table === 'reviews'
              ? sanitizeReviewForViewer(item, auth)
              : item;

        return res.status(200).json({ success: true, item: safeItem, data: safeItem });
      }

      // LIST operation
      const filters = (body.filters && typeof body.filters === 'object' ? body.filters : query) as Record<string, string>;
      const limit = Math.min(500, Math.max(1, Number(filters.limit || 200)));

      if (!isNeonConfigured()) {
        let items = Array.from(getDevTableMap(table).values());
        if (table === 'users') {
          items = items.map(mapUserRowToDomain);
        }
        if (!isPublicReadTable && auth && !auth.isAdmin) {
          items = items.filter((item) => assertOwnerOrAdmin(table, item, auth));
        }
        if (table === 'properties') {
          if (filters.authorUid && !auth?.isAdmin && String(filters.authorUid) !== auth?.uid) {
            items = [];
          } else {
            items = items
              .filter(
                (p) =>
                  auth?.isAdmin ||
                  (auth && p.authorUid === auth.uid) ||
                  isPubliclyVisiblePropertyRecord(p)
              )
              .map((p) => sanitizePropertyForViewer(p, auth));
            if (filters.authorUid) items = items.filter((p) => p.authorUid === filters.authorUid);
            if (filters.status) items = items.filter((p) => p.status === filters.status);
            if (filters.yallaSahel === 'true') items = items.filter((p) => Boolean(p.yallaSahel));
            if (filters.location) {
              const loc = filters.location.toLowerCase();
              items = items.filter((p) => String(p.location || '').toLowerCase().includes(loc));
            }
          }
        }
        if (table === 'reviews') {
          if (filters.propertyId) {
            items = items.filter((r) => r.propertyId === filters.propertyId);
          }
          items = items.map((r) => sanitizeReviewForViewer(r, auth));
        }
        items = items.slice(0, limit);
        return res.status(200).json({ success: true, items, data: items, count: items.length });
      }

      await ensureNeonSchema();
      const sql = getNeonSql();
      let items: any[] = [];

      switch (table) {
        case 'properties': {
          const includeAll = Boolean(auth?.isAdmin);
          const callerUid = auth?.uid || null;
          const requestedAuthor = filters.authorUid ? String(filters.authorUid) : null;
          if (requestedAuthor && !includeAll && requestedAuthor !== callerUid) {
            items = [];
            break;
          }
          const authorFilter = requestedAuthor;
          const statusFilter = filters.status ? String(filters.status) : null;
          const yallaOnly = filters.yallaSahel === 'true';
          const locationPattern = filters.location ? `%${String(filters.location).trim()}%` : null;

          const rows = (await sql`
            SELECT * FROM properties
            WHERE (
                ${includeAll}
                OR (${callerUid}::text IS NOT NULL AND author_uid = ${callerUid})
                OR (
                  COALESCE(listing_state, 'Live') = 'Live'
                  AND COALESCE(verification_status, 'Pending') <> 'Rejected'
                  AND (rejected_at IS NULL OR verification_status = 'Verified')
                )
              )
              AND (${authorFilter}::text IS NULL OR author_uid = ${authorFilter})
              AND (${statusFilter}::text IS NULL OR status = ${statusFilter})
              AND (${!yallaOnly} OR yalla_sahel = TRUE)
              AND (${locationPattern}::text IS NULL OR location ILIKE ${locationPattern})
            ORDER BY created_at DESC
            LIMIT ${limit}
          `) as Record<string, any>[];
          items = rows.map((row) => sanitizePropertyForViewer(mapPropertyRowToDomain(row), auth));
          break;
        }
        case 'users': {
          const rows = (auth!.isAdmin
            ? await sql`SELECT * FROM users ORDER BY created_at DESC LIMIT ${limit}`
            : await sql`SELECT * FROM users WHERE id = ${auth!.uid} LIMIT 1`) as Record<string, any>[];
          items = rows.map(mapUserRowToDomain);
          break;
        }
        case 'user_documents': {
          const rows = (auth!.isAdmin
            ? await sql`SELECT * FROM user_documents ORDER BY created_at DESC LIMIT ${limit}`
            : await sql`SELECT * FROM user_documents WHERE owner_uid = ${auth!.uid} ORDER BY created_at DESC LIMIT ${limit}`) as Record<string, any>[];
          items = rows.map(mapDocumentRowToDomain);
          break;
        }
        case 'purchases': {
          const rows = (auth!.isAdmin
            ? await sql`SELECT * FROM purchases ORDER BY created_at DESC LIMIT ${limit}`
            : await sql`SELECT * FROM purchases WHERE user_id = ${auth!.uid} ORDER BY created_at DESC LIMIT ${limit}`) as Record<string, any>[];
          items = rows.map(mapPurchaseRowToDomain);
          break;
        }
        case 'chat_sessions': {
          const rows = (auth!.isAdmin && filters.userId
            ? await sql`SELECT * FROM chat_sessions WHERE user_id = ${filters.userId} ORDER BY last_updated_at DESC LIMIT ${limit}`
            : await sql`SELECT * FROM chat_sessions WHERE user_id = ${auth!.uid} ORDER BY last_updated_at DESC LIMIT ${limit}`) as Record<string, any>[];
          items = rows.map(mapChatSessionRowToDomain);
          break;
        }
        case 'notifications': {
          const rows = (auth!.isAdmin && filters.all === 'true'
            ? await sql`SELECT * FROM notifications ORDER BY created_at DESC LIMIT ${limit}`
            : await sql`SELECT * FROM notifications WHERE user_id = ${auth!.uid} ORDER BY created_at DESC LIMIT ${limit}`) as Record<string, any>[];
          items = rows.map(mapNotificationRowToDomain);
          break;
        }
        case 'reviews': {
          const rows = (filters.propertyId
            ? await sql`SELECT * FROM reviews WHERE property_id = ${filters.propertyId} ORDER BY created_at DESC LIMIT ${limit}`
            : await sql`SELECT * FROM reviews ORDER BY created_at DESC LIMIT ${limit}`) as Record<string, any>[];
          items = rows.map((row) => sanitizeReviewForViewer(mapReviewRowToDomain(row), auth));
          break;
        }
        case 'reports': {
          const rows = (auth!.isAdmin
            ? await sql`SELECT * FROM reports ORDER BY created_at DESC LIMIT ${limit}`
            : await sql`SELECT * FROM reports WHERE reporter_id = ${auth!.uid} ORDER BY created_at DESC LIMIT ${limit}`) as Record<string, any>[];
          items = rows.map(mapReportRowToDomain);
          break;
        }
        case 'alert_subscriptions': {
          const rows = (auth!.isAdmin
            ? await sql`SELECT * FROM alert_subscriptions ORDER BY created_at DESC LIMIT ${limit}`
            : await sql`SELECT * FROM alert_subscriptions WHERE user_id = ${auth!.uid} ORDER BY created_at DESC LIMIT ${limit}`) as Record<string, any>[];
          items = rows.map(mapAlertRowToDomain);
          break;
        }
        case 'contact_messages': {
          const rows = (await sql`SELECT * FROM contact_messages ORDER BY created_at DESC LIMIT ${limit}`) as Record<string, any>[];
          items = rows.map(mapContactRowToDomain);
          break;
        }
        case 'crm_leads': {
          const rows = (auth!.isAdmin
            ? await sql`SELECT * FROM crm_leads ORDER BY created_at DESC LIMIT ${limit}`
            : await sql`SELECT * FROM crm_leads WHERE agent_id = ${auth!.uid} OR buyer_id = ${auth!.uid} ORDER BY created_at DESC LIMIT ${limit}`) as Record<string, any>[];
          items = rows.map(mapLeadRowToDomain);
          break;
        }
        case 'viewing_appointments': {
          const rows = (auth!.isAdmin
            ? await sql`SELECT * FROM viewing_appointments ORDER BY scheduled_at DESC NULLS LAST, created_at DESC LIMIT ${limit}`
            : await sql`SELECT * FROM viewing_appointments WHERE buyer_id = ${auth!.uid} OR agent_id = ${auth!.uid} ORDER BY scheduled_at DESC NULLS LAST, created_at DESC LIMIT ${limit}`) as Record<string, any>[];
          items = rows.map(mapViewingRowToDomain);
          break;
        }
      }

      return res.status(200).json({ success: true, items, data: items, count: items.length });
    }

    // ========================================================================
    // CREATE OPERATION
    // ========================================================================
    if (op === 'create') {
      const payload = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, any>;
      const isPublicCreate = table === 'contact_messages' || table === 'alert_subscriptions';

      if (!isPublicCreate && !auth) {
        return res.status(401).json({ error: 'UNAUTHORIZED: Authentication required.' });
      }
      if (table === 'users') {
        return res.status(403).json({
          error: 'FORBIDDEN: Use /api/auth (register) to create user accounts.',
        });
      }

      const id = String(payload.id || `${table.slice(0, 4)}_${crypto.randomUUID()}`).trim();
      const nowIso = new Date().toISOString();

      // Table-specific validation & privilege guard
      if (table === 'properties') {
        if (!payload.title || typeof payload.title !== 'string' || !payload.title.trim()) {
          return res.status(400).json({ error: 'INVALID_REQUEST: Property title is required.' });
        }
        if (!payload.location || typeof payload.location !== 'string' || !payload.location.trim()) {
          return res.status(400).json({ error: 'INVALID_REQUEST: Property location is required.' });
        }
        const priceNum = Number(payload.price);
        if (!Number.isFinite(priceNum) || priceNum <= 0) {
          return res.status(400).json({ error: 'INVALID_REQUEST: Property price must be a finite positive number.' });
        }
        const areaNum = Number(payload.area);
        if (!Number.isFinite(areaNum) || areaNum <= 0) {
          return res.status(400).json({ error: 'INVALID_REQUEST: Property area must be a finite positive number.' });
        }

        const safe = stripAdminOnlyPropertyFields(payload, auth!.isAdmin);
        const propObj = {
          ...safe,
          id,
          price: priceNum,
          area: areaNum,
          authorUid: auth!.isAdmin && safe.authorUid ? String(safe.authorUid) : auth!.uid,
          isVerified: auth!.isAdmin ? Boolean(safe.isVerified ?? false) : false,
          verificationStatus: auth!.isAdmin ? safe.verificationStatus || 'Pending' : 'Pending',
          listingState: safe.listingState || 'Live',
          availability: safe.availability || 'Available',
          publishDate: safe.publishDate || nowIso,
        };
        if (!isNeonConfigured()) {
          if (getDevTableMap('properties').has(id)) {
            return res.status(409).json({ error: `CONFLICT: Property '${id}' already exists.` });
          }
          getDevTableMap('properties').set(id, propObj);
          return res.status(201).json({ success: true, id, item: propObj, data: propObj });
        }
        const saved = await insertPropertyNeon(propObj);
        if (!saved) {
          return res.status(409).json({ error: `CONFLICT: Property '${id}' already exists.` });
        }
        return res.status(201).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'contact_messages') {
        const name = String(payload.name || '').trim().slice(0, 120);
        const email = normalizeEmail(payload.email || '');
        const message = String(payload.message || '').trim().slice(0, 4000);
        if (!name || !EMAIL_REGEX.test(email) || !message) {
          return res.status(400).json({ error: 'INVALID_REQUEST: Valid name, email, and message are required.' });
        }
        const item = { ...payload, id, name, email, message, createdAt: nowIso };
        if (!isNeonConfigured()) {
          getDevTableMap('contact_messages').set(id, item);
          return res.status(201).json({ success: true, id, item, data: item });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        await sql`
          INSERT INTO contact_messages (id, name, email, message, payload, created_at)
          VALUES (${id}, ${name}, ${email}, ${message}, ${JSON.stringify(item)}::jsonb, NOW())
        `;
        return res.status(201).json({ success: true, id, item, data: item });
      }

      if (table === 'alert_subscriptions') {
        const email = normalizeEmail(payload.email || auth?.email || '');
        if (!EMAIL_REGEX.test(email)) {
          return res.status(400).json({ error: 'INVALID_REQUEST: Valid email is required for alerts.' });
        }
        const criteria = payload.criteria && typeof payload.criteria === 'object' ? payload.criteria : {};
        const item = { id, email, userId: auth?.uid || null, criteria, createdAt: nowIso };
        if (!isNeonConfigured()) {
          getDevTableMap('alert_subscriptions').set(id, item);
          return res.status(201).json({ success: true, id, item, data: item });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        await sql`
          INSERT INTO alert_subscriptions (id, email, user_id, criteria, created_at)
          VALUES (${id}, ${email}, ${item.userId}, ${JSON.stringify(criteria)}::jsonb, NOW())
        `;
        return res.status(201).json({ success: true, id, item, data: item });
      }

      if (table === 'user_documents') {
        if (!payload.name || typeof payload.name !== 'string') {
          return res.status(400).json({ error: 'INVALID_REQUEST: Document name is required.' });
        }
        const safe = stripAdminOnlyDocumentFields(payload, auth!.isAdmin);
        const docObj: Record<string, any> = {
          ...safe,
          id,
          ownerUid: auth!.isAdmin && safe.ownerUid ? String(safe.ownerUid) : auth!.uid,
          reviewStatus: auth!.isAdmin ? safe.reviewStatus || 'Uploaded' : 'Uploaded',
          uploadDate: safe.uploadDate || nowIso,
        };
        if (!isNeonConfigured()) {
          getDevTableMap('user_documents').set(id, docObj);
          return res.status(201).json({ success: true, id, item: docObj, data: docObj });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          INSERT INTO user_documents (
            id, owner_uid, name, type, review_status, storage_path, content, size_bytes, upload_date, payload
          )
          VALUES (
            ${id}, ${docObj.ownerUid}, ${String(docObj.name).slice(0, 250)},
            ${docObj.type ? String(docObj.type).slice(0, 100) : 'document'},
            ${docObj.reviewStatus}, ${docObj.storagePath ?? null}, ${docObj.content ?? null},
            ${Number(docObj.size || 0)}, ${docObj.uploadDate}, ${JSON.stringify(docObj)}::jsonb
          )
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapDocumentRowToDomain(rows[0]);
        return res.status(201).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'purchases') {
        const item = {
          ...payload,
          id,
          propertyId: String(payload.propertyId || ''),
          userId: auth!.isAdmin && payload.userId ? String(payload.userId) : auth!.uid,
          status: auth!.isAdmin ? String(payload.status || 'processing') : 'processing',
          purchaseDate: payload.purchaseDate || nowIso,
        };
        if (!isNeonConfigured()) {
          getDevTableMap('purchases').set(id, item);
          return res.status(201).json({ success: true, id, item, data: item });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          INSERT INTO purchases (id, property_id, user_id, status, payload)
          VALUES (${id}, ${item.propertyId}, ${item.userId}, ${item.status}, ${JSON.stringify(item)}::jsonb)
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapPurchaseRowToDomain(rows[0]);
        return res.status(201).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'chat_sessions') {
        const item: ChatSession = {
          id,
          userId: auth!.uid,
          title: String(payload.title || 'New Consultation').slice(0, 200),
          messages: asArray(payload.messages),
          lastUpdatedAt: payload.lastUpdatedAt || nowIso,
        };
        if (!isNeonConfigured()) {
          const existingChat = getDevTableMap('chat_sessions').get(id);
          if (existingChat && existingChat.userId !== auth!.uid && !auth!.isAdmin) {
            return res.status(403).json({ error: 'FORBIDDEN: Chat session belongs to another user.' });
          }
          getDevTableMap('chat_sessions').set(id, item);
          return res.status(201).json({ success: true, id, item, data: item });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          INSERT INTO chat_sessions (id, user_id, title, messages, last_updated_at)
          VALUES (${id}, ${item.userId}, ${item.title}, ${JSON.stringify(item.messages)}::jsonb, ${item.lastUpdatedAt}::timestamptz)
          ON CONFLICT (id) DO UPDATE SET
            title = EXCLUDED.title,
            messages = EXCLUDED.messages,
            last_updated_at = EXCLUDED.last_updated_at
          WHERE chat_sessions.user_id = ${auth!.uid}
          RETURNING *
        `) as Record<string, any>[];
        if (!rows[0]) {
          return res.status(403).json({ error: 'FORBIDDEN: Chat session belongs to another user.' });
        }
        const saved = mapChatSessionRowToDomain(rows[0]);
        return res.status(201).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'notifications') {
        const targetUserId = String(payload.userId || auth!.uid);
        if (!auth!.isAdmin && targetUserId !== auth!.uid) {
          return res.status(403).json({ error: 'FORBIDDEN: Cannot create notifications for another user.' });
        }
        const item: Notification = {
          id,
          userId: targetUserId,
          title: String(payload.title || '').slice(0, 200),
          message: String(payload.message || '').slice(0, 2000),
          read: Boolean(payload.read ?? false),
          date: payload.date || nowIso,
        };
        if (!isNeonConfigured()) {
          getDevTableMap('notifications').set(id, item);
          return res.status(201).json({ success: true, id, item, data: item });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          INSERT INTO notifications (id, user_id, title, message, read, date)
          VALUES (${id}, ${item.userId}, ${item.title}, ${item.message}, ${item.read}, ${item.date})
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapNotificationRowToDomain(rows[0]);
        return res.status(201).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'reviews') {
        const propertyId = String(payload.propertyId || '').trim();
        const rating = Math.min(5, Math.max(1, Math.round(Number(payload.rating || 5))));
        const comment = String(payload.comment || '').trim().slice(0, 2000);
        if (!propertyId) return res.status(400).json({ error: 'INVALID_REQUEST: propertyId is required.' });
        const item = { ...payload, id, propertyId, userId: auth!.uid, rating, comment, createdAt: nowIso };
        if (!isNeonConfigured()) {
          getDevTableMap('reviews').set(id, item);
          return res.status(201).json({ success: true, id, item, data: item });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          INSERT INTO reviews (id, property_id, user_id, rating, comment, payload)
          VALUES (${id}, ${propertyId}, ${auth!.uid}, ${rating}, ${comment}, ${JSON.stringify(item)}::jsonb)
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapReviewRowToDomain(rows[0]);
        return res.status(201).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'reports') {
        const reason = String(payload.reason || '').trim().slice(0, 1000);
        if (!reason) return res.status(400).json({ error: 'INVALID_REQUEST: reason is required.' });
        const item = {
          ...payload,
          id,
          propertyId: payload.propertyId ? String(payload.propertyId) : null,
          reporterId: auth!.uid,
          reason,
          createdAt: nowIso,
        };
        if (!isNeonConfigured()) {
          getDevTableMap('reports').set(id, item);
          return res.status(201).json({ success: true, id, item, data: item });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          INSERT INTO reports (id, property_id, reporter_id, reason, payload)
          VALUES (${id}, ${item.propertyId}, ${auth!.uid}, ${reason}, ${JSON.stringify(item)}::jsonb)
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapReportRowToDomain(rows[0]);
        return res.status(201).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'crm_leads') {
        const requestedAgentId = payload.agentId ? String(payload.agentId) : null;
        const propId = payload.propertyId ? String(payload.propertyId) : null;
        let verifiedAgentId: string | null = requestedAgentId;
        if (!auth!.isAdmin && propId && isNeonConfigured()) {
          await ensureNeonSchema();
          const sql = getNeonSql();
          const propRows = (await sql`SELECT author_uid FROM properties WHERE id = ${propId} LIMIT 1`) as Record<string, any>[];
          if (propRows[0]?.author_uid) {
            verifiedAgentId = String(propRows[0].author_uid);
          }
        }
        const item = {
          ...payload,
          id,
          propertyId: propId,
          buyerId: auth!.isAdmin && payload.buyerId ? String(payload.buyerId) : auth!.uid,
          buyerName: String(payload.buyerName || '').slice(0, 120),
          buyerPhone: String(payload.buyerPhone || '').slice(0, 40),
          agentId: auth!.isAdmin ? requestedAgentId : verifiedAgentId,
          status: String(payload.status || 'new'),
          notes: String(payload.notes || '').slice(0, 2000),
          createdAt: nowIso,
        };
        if (!isNeonConfigured()) {
          getDevTableMap('crm_leads').set(id, item);
          return res.status(201).json({ success: true, id, item, data: item });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          INSERT INTO crm_leads (id, property_id, buyer_id, buyer_name, buyer_phone, agent_id, status, notes, payload)
          VALUES (${id}, ${item.propertyId}, ${item.buyerId}, ${item.buyerName}, ${item.buyerPhone}, ${item.agentId}, ${item.status}, ${item.notes}, ${JSON.stringify(item)}::jsonb)
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapLeadRowToDomain(rows[0]);
        return res.status(201).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'viewing_appointments') {
        const item = {
          ...payload,
          id,
          propertyId: payload.propertyId ? String(payload.propertyId) : null,
          buyerId: auth!.isAdmin && payload.buyerId ? String(payload.buyerId) : auth!.uid,
          agentId: payload.agentId || null,
          visitType: String(payload.visitType || 'in_person'),
          scheduledAt: payload.scheduledAt || null,
          status: String(payload.status || 'scheduled'),
          createdAt: nowIso,
        };
        if (!isNeonConfigured()) {
          getDevTableMap('viewing_appointments').set(id, item);
          return res.status(201).json({ success: true, id, item, data: item });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          INSERT INTO viewing_appointments (id, property_id, buyer_id, agent_id, visit_type, scheduled_at, status, payload)
          VALUES (${id}, ${item.propertyId}, ${item.buyerId}, ${item.agentId}, ${item.visitType}, ${item.scheduledAt ? new Date(item.scheduledAt).toISOString() : null}::timestamptz, ${item.status}, ${JSON.stringify(item)}::jsonb)
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapViewingRowToDomain(rows[0]);
        return res.status(201).json({ success: true, id: saved.id, item: saved, data: saved });
      }
    }

    // ========================================================================
    // UPDATE OPERATION
    // ========================================================================
    if (op === 'update') {
      if (!auth) return res.status(401).json({ error: 'UNAUTHORIZED: Authentication required.' });
      if (!recordId) return res.status(400).json({ error: 'INVALID_REQUEST: id is required for update.' });

      const patch = (
        body.data && typeof body.data === 'object'
          ? body.data
          : body.patch && typeof body.patch === 'object'
            ? body.patch
            : body
      ) as Record<string, any>;
      const existing = await fetchRecordById(table, recordId);

      // Upsert support for chat_sessions owned by the current user
      if (!existing && table === 'chat_sessions') {
        const item: ChatSession = {
          id: recordId,
          userId: auth.uid,
          title: String(patch.title || 'Consultation').slice(0, 200),
          messages: asArray(patch.messages),
          lastUpdatedAt: patch.lastUpdatedAt || new Date().toISOString(),
        };
        if (!isNeonConfigured()) {
          getDevTableMap('chat_sessions').set(recordId, item);
          return res.status(200).json({ success: true, id: recordId, item, data: item });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          INSERT INTO chat_sessions (id, user_id, title, messages, last_updated_at)
          VALUES (${recordId}, ${item.userId}, ${item.title}, ${JSON.stringify(item.messages)}::jsonb, ${item.lastUpdatedAt}::timestamptz)
          ON CONFLICT (id) DO UPDATE SET
            title = EXCLUDED.title,
            messages = EXCLUDED.messages,
            last_updated_at = EXCLUDED.last_updated_at
          WHERE chat_sessions.user_id = ${auth.uid}
          RETURNING *
        `) as Record<string, any>[];
        if (!rows[0]) {
          return res.status(403).json({ error: 'FORBIDDEN: Chat session belongs to another user.' });
        }
        const saved = mapChatSessionRowToDomain(rows[0]);
        return res.status(200).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (!existing) return res.status(404).json({ error: 'NOT_FOUND' });
      if (!assertOwnerOrAdmin(table, existing, auth)) {
        return res.status(403).json({ error: 'FORBIDDEN: Not authorized to modify this record.' });
      }

      if (table === 'properties') {
        if (patch.price !== undefined) {
          const pNum = Number(patch.price);
          if (!Number.isFinite(pNum) || pNum <= 0) {
            return res.status(400).json({ error: 'INVALID_REQUEST: Property price must be a finite positive number.' });
          }
        }
        if (patch.area !== undefined) {
          const aNum = Number(patch.area);
          if (!Number.isFinite(aNum) || aNum <= 0) {
            return res.status(400).json({ error: 'INVALID_REQUEST: Property area must be a finite positive number.' });
          }
        }
        const safePatch = stripAdminOnlyPropertyFields(patch, auth.isAdmin);
        const merged: Record<string, any> = {
          ...existing,
          ...safePatch,
          id: recordId,
          authorUid: existing.authorUid,
        };
        if (!auth.isAdmin && (hasMaterialPropertyChange(existing, safePatch) || safePatch.verificationStatus === 'Pending')) {
          merged.isVerified = false;
          merged.verificationStatus = 'Pending';
          merged.verifiedBy = undefined;
          merged.verifiedAt = undefined;
          merged.reviewNote = undefined;
          merged.rejectedAt = undefined;
        }
        if (!isNeonConfigured()) {
          getDevTableMap('properties').set(recordId, merged);
          return res.status(200).json({ success: true, id: recordId, item: merged, data: merged });
        }
        const saved = await updatePropertyNeon(merged);
        return res.status(200).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'users') {
        // Non-admins may ONLY edit safe self-service profile fields
        const allowedName = typeof patch.name === 'string' ? patch.name.trim().slice(0, 120) : existing.name;
        const allowedPhone = typeof patch.phone === 'string' ? patch.phone.trim().slice(0, 40) : existing.phone;
        const allowedPrefs = typeof patch.preferences === 'string' ? patch.preferences.slice(0, 2000) : existing.preferences;
        let allowedAvatar = existing.avatarUrl;
        if (patch.avatarUrl !== undefined) {
          const rawAvatar = patch.avatarUrl === null ? '' : String(patch.avatarUrl).trim();
          if (rawAvatar === '') {
            allowedAvatar = undefined;
          } else {
            const validAvatar = validateHttpUrl(rawAvatar, 500);
            if (!validAvatar) {
              return res.status(400).json({ error: 'INVALID_AVATAR_URL: Avatar URL must start with http:// or https://.' });
            }
            allowedAvatar = validAvatar;
          }
        }

        if (!isNeonConfigured()) {
          const rawUser = devMemoryStore.users.get(recordId) || existing;
          const updated = {
            ...rawUser,
            name: allowedName,
            phone: allowedPhone,
            preferences: allowedPrefs,
            avatar_url: allowedAvatar ?? null,
          };
          devMemoryStore.users.set(recordId, updated);
          const sanitized = mapUserRowToDomain(updated);
          return res.status(200).json({ success: true, id: recordId, item: sanitized, data: sanitized });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          UPDATE users
          SET name = ${allowedName}, phone = ${allowedPhone}, preferences = ${allowedPrefs}, avatar_url = ${allowedAvatar ?? null}
          WHERE id = ${recordId}
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapUserRowToDomain(rows[0]);
        return res.status(200).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'user_documents') {
        const safePatch = stripAdminOnlyDocumentFields(patch, auth.isAdmin);
        const contentChanged =
          (safePatch.content !== undefined && safePatch.content !== existing.content) ||
          (safePatch.storagePath !== undefined && safePatch.storagePath !== existing.storagePath);
        const merged: Record<string, any> = {
          ...existing,
          ...safePatch,
          id: recordId,
          ownerUid: existing.ownerUid,
          ...(contentChanged && !auth.isAdmin
            ? {
                reviewStatus: 'Uploaded',
                reviewedBy: undefined,
                reviewedAt: undefined,
                reviewNote: undefined,
              }
            : {}),
        };
        if (!isNeonConfigured()) {
          getDevTableMap('user_documents').set(recordId, merged);
          return res.status(200).json({ success: true, id: recordId, item: merged, data: merged });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          UPDATE user_documents
          SET name = ${merged.name},
              type = ${merged.type},
              review_status = ${merged.reviewStatus || 'Uploaded'},
              reviewed_by = ${merged.reviewedBy ?? null},
              reviewed_at = ${merged.reviewedAt ? new Date(merged.reviewedAt).toISOString() : null}::timestamptz,
              review_note = ${merged.reviewNote ?? null},
              storage_path = ${merged.storagePath ?? null},
              content = ${merged.content ?? null},
              payload = ${JSON.stringify(merged)}::jsonb
          WHERE id = ${recordId}
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapDocumentRowToDomain(rows[0]);
        return res.status(200).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'notifications') {
        const nextRead = patch.read !== undefined ? Boolean(patch.read) : existing.read;
        const merged = { ...existing, read: nextRead };
        if (!isNeonConfigured()) {
          getDevTableMap('notifications').set(recordId, merged);
          return res.status(200).json({ success: true, id: recordId, item: merged, data: merged });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          UPDATE notifications SET read = ${nextRead} WHERE id = ${recordId} RETURNING *
        `) as Record<string, any>[];
        const saved = mapNotificationRowToDomain(rows[0]);
        return res.status(200).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'chat_sessions') {
        const merged = {
          ...existing,
          title: typeof patch.title === 'string' ? patch.title.slice(0, 200) : existing.title,
          messages: Array.isArray(patch.messages) ? patch.messages : existing.messages,
          lastUpdatedAt: patch.lastUpdatedAt || new Date().toISOString(),
        };
        if (!isNeonConfigured()) {
          getDevTableMap('chat_sessions').set(recordId, merged);
          return res.status(200).json({ success: true, id: recordId, item: merged, data: merged });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          UPDATE chat_sessions
          SET title = ${merged.title}, messages = ${JSON.stringify(merged.messages)}::jsonb, last_updated_at = ${merged.lastUpdatedAt}::timestamptz
          WHERE id = ${recordId}
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapChatSessionRowToDomain(rows[0]);
        return res.status(200).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'purchases') {
        const nextStatus = auth.isAdmin
          ? String(patch.status || existing.status)
          : patch.status === 'cancelled' && existing.status === 'processing'
            ? 'cancelled'
            : existing.status;
        const merged = { ...existing, ...patch, id: recordId, userId: existing.userId, status: nextStatus };
        if (!isNeonConfigured()) {
          getDevTableMap('purchases').set(recordId, merged);
          return res.status(200).json({ success: true, id: recordId, item: merged, data: merged });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          UPDATE purchases SET status = ${nextStatus}, payload = ${JSON.stringify(merged)}::jsonb
          WHERE id = ${recordId}
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapPurchaseRowToDomain(rows[0]);
        return res.status(200).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'crm_leads') {
        const safePatch = { ...patch };
        if (!auth.isAdmin) {
          delete safePatch.buyerId;
          delete safePatch.agentId;
          delete safePatch.propertyId;
        }
        const merged: Record<string, any> = {
          ...existing,
          ...safePatch,
          id: recordId,
          buyerId: auth.isAdmin && safePatch.buyerId ? String(safePatch.buyerId) : existing.buyerId,
          agentId: auth.isAdmin && safePatch.agentId !== undefined ? safePatch.agentId : existing.agentId,
          propertyId: auth.isAdmin && safePatch.propertyId ? String(safePatch.propertyId) : existing.propertyId,
        };
        if (!isNeonConfigured()) {
          getDevTableMap('crm_leads').set(recordId, merged);
          return res.status(200).json({ success: true, id: recordId, item: merged, data: merged });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          UPDATE crm_leads
          SET status = ${String(merged.status || 'new')}, notes = ${String(merged.notes || '')}, payload = ${JSON.stringify(merged)}::jsonb
          WHERE id = ${recordId}
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapLeadRowToDomain(rows[0]);
        return res.status(200).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      if (table === 'viewing_appointments') {
        const merged: Record<string, any> = { ...existing, ...patch, id: recordId };
        if (!isNeonConfigured()) {
          getDevTableMap('viewing_appointments').set(recordId, merged);
          return res.status(200).json({ success: true, id: recordId, item: merged, data: merged });
        }
        await ensureNeonSchema();
        const sql = getNeonSql();
        const rows = (await sql`
          UPDATE viewing_appointments
          SET status = ${String(merged.status || 'scheduled')},
              visit_type = ${String(merged.visitType || 'in_person')},
              scheduled_at = ${merged.scheduledAt ? new Date(merged.scheduledAt).toISOString() : null}::timestamptz,
              payload = ${JSON.stringify(merged)}::jsonb
          WHERE id = ${recordId}
          RETURNING *
        `) as Record<string, any>[];
        const saved = mapViewingRowToDomain(rows[0]);
        return res.status(200).json({ success: true, id: saved.id, item: saved, data: saved });
      }

      return res.status(400).json({ error: `UPDATE_UNSUPPORTED: Updates are not supported on '${table}'.` });
    }

    // ========================================================================
    // DELETE OPERATION
    // ========================================================================
    if (op === 'delete') {
      if (!auth) return res.status(401).json({ error: 'UNAUTHORIZED: Authentication required.' });
      if (!recordId) return res.status(400).json({ error: 'INVALID_REQUEST: id is required for delete.' });

      const existing = await fetchRecordById(table, recordId);
      if (!existing) return res.status(404).json({ error: 'NOT_FOUND' });

      if (table === 'users' || table === 'reports' || table === 'contact_messages') {
        if (!auth.isAdmin) {
          return res.status(403).json({ error: 'FORBIDDEN: Admin privileges required.' });
        }
        if (table === 'users') {
          if ((existing.role === 'super_admin' || isSuperAdminEmail(existing.email)) && !auth.isSuperAdmin) {
            return res.status(403).json({ error: 'FORBIDDEN: Only super_admin can delete a super_admin.' });
          }
          if (recordId === auth.uid) {
            return res.status(400).json({ error: 'CANNOT_DELETE_SELF: You cannot delete your own account.' });
          }
        }
      } else if (!assertOwnerOrAdmin(table, existing, auth)) {
        return res.status(403).json({ error: 'FORBIDDEN: Not authorized to delete this record.' });
      }

      const storageKeysToPurge: string[] = [];
      if (table === 'properties') {
        storageKeysToPurge.push(...collectPropertyStorageKeys(existing));
      } else if (table === 'user_documents') {
        const pathFromContent = extractStoragePathFromUrl(existing.content);
        if (typeof existing.storagePath === 'string' && existing.storagePath.trim()) {
          storageKeysToPurge.push(existing.storagePath.trim());
        }
        if (pathFromContent) {
          storageKeysToPurge.push(pathFromContent);
        }
      }

      if (!isNeonConfigured()) {
        getDevTableMap(table).delete(recordId);
        await deleteStorageKeysBestEffort(storageKeysToPurge);
        return res.status(200).json({ success: true, id: recordId, deleted: true });
      }

      await ensureNeonSchema();
      const sql = getNeonSql();
      switch (table) {
        case 'properties': {
          const assetRows = (await sql`
            SELECT storage_key FROM media_assets WHERE property_id = ${recordId}
          `) as Record<string, any>[];
          for (const row of assetRows) {
            if (typeof row.storage_key === 'string' && row.storage_key.trim()) {
              storageKeysToPurge.push(row.storage_key.trim());
            }
          }
          await sql`DELETE FROM properties WHERE id = ${recordId}`;
          break;
        }
        case 'users':
          await sql`DELETE FROM users WHERE id = ${recordId}`;
          break;
        case 'user_documents': {
          for (const key of storageKeysToPurge) {
            await sql`DELETE FROM media_assets WHERE storage_key = ${key}`;
          }
          await sql`DELETE FROM user_documents WHERE id = ${recordId}`;
          break;
        }
        case 'purchases':
          await sql`DELETE FROM purchases WHERE id = ${recordId}`;
          break;
        case 'chat_sessions':
          await sql`DELETE FROM chat_sessions WHERE id = ${recordId}`;
          break;
        case 'notifications':
          await sql`DELETE FROM notifications WHERE id = ${recordId}`;
          break;
        case 'reviews':
          await sql`DELETE FROM reviews WHERE id = ${recordId}`;
          break;
        case 'reports':
          await sql`DELETE FROM reports WHERE id = ${recordId}`;
          break;
        case 'alert_subscriptions':
          await sql`DELETE FROM alert_subscriptions WHERE id = ${recordId}`;
          break;
        case 'contact_messages':
          await sql`DELETE FROM contact_messages WHERE id = ${recordId}`;
          break;
        case 'crm_leads':
          await sql`DELETE FROM crm_leads WHERE id = ${recordId}`;
          break;
        case 'viewing_appointments':
          await sql`DELETE FROM viewing_appointments WHERE id = ${recordId}`;
          break;
      }

      await deleteStorageKeysBestEffort(storageKeysToPurge);
      return res.status(200).json({ success: true, id: recordId, deleted: true });
    }

    return res.status(400).json({ error: 'INVALID_OPERATION' });
  } catch (err: any) {
    console.error('[api/db] Error:', err);
    return res.status(500).json({ error: err?.message || 'Database operation failed.' });
  }
}
