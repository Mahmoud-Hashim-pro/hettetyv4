/**
 * HETTETY v4 — Lossless Row <-> Domain Mappers
 * Shared across /api/db, /api/admin, and /api/auth.
 */

import type { Property, UserDocument, Notification, ChatSession } from '../../src/types.js';
import type { AdminRole, AuditLogEntry, UserAccountRecord } from '../../src/core/domain/entities.js';
import { normalizeEmail, resolveEffectiveRole } from './auth.js';

export function toIso(val: unknown): string | undefined {
  if (!val) return undefined;
  if (val instanceof Date) return val.toISOString();
  const str = String(val);
  return str || undefined;
}

export function asArray<T = any>(val: unknown): T[] {
  return Array.isArray(val) ? val : [];
}

export function mapPropertyRowToDomain(row: Record<string, any>): Property {
  const raw = row.raw_payload && typeof row.raw_payload === 'object' ? row.raw_payload : {};
  const hasDbVerificationCols = 'is_verified' in row || 'verification_status' in row || 'review_note' in row;

  const verifiedBy = hasDbVerificationCols
    ? (row.verified_by ?? undefined)
    : (row.verifiedBy ?? raw.verifiedBy ?? undefined);
  const verifiedAt = hasDbVerificationCols
    ? toIso(row.verified_at)
    : (toIso(row.verifiedAt) ?? raw.verifiedAt ?? undefined);
  // Authoritative Postgres `review_note` / `rejected_at` columns must never fall back to stale raw_payload keys
  const reviewNote = 'review_note' in row
    ? (row.review_note ?? undefined)
    : (row.reviewNote ?? raw.reviewNote ?? undefined);
  const rejectedAt = 'rejected_at' in row
    ? toIso(row.rejected_at)
    : (toIso(row.rejectedAt) ?? raw.rejectedAt ?? undefined);

  return {
    ...raw,
    id: String(row.id),
    authorUid: row.author_uid ?? raw.authorUid ?? undefined,
    title: String(row.title ?? raw.title ?? ''),
    description: row.description ?? raw.description ?? undefined,
    price: Number(row.price ?? raw.price ?? 0),
    currency: (row.currency ?? raw.currency ?? 'EGP') as 'EGP' | 'USD',
    location: String(row.location ?? raw.location ?? ''),
    compound: row.compound ?? raw.compound ?? undefined,
    developer: row.developer ?? raw.developer ?? undefined,
    propertyType: row.property_type ?? raw.propertyType ?? undefined,
    bedrooms: Number(row.bedrooms ?? raw.bedrooms ?? 0),
    bathrooms: Number(row.bathrooms ?? raw.bathrooms ?? 0),
    area: Number(row.area ?? raw.area ?? 0),
    areaTo: row.area_to != null ? Number(row.area_to) : raw.areaTo,
    gardenArea: row.garden_area != null ? Number(row.garden_area) : raw.gardenArea,
    roofArea: row.roof_area != null ? Number(row.roof_area) : raw.roofArea,
    floor: row.floor ?? raw.floor ?? undefined,
    finishing: row.finishing ?? raw.finishing ?? undefined,
    view: row.view_desc ?? raw.view ?? undefined,
    furnished: Boolean(row.furnished ?? raw.furnished ?? false),
    deliveryDate: row.delivery_date ?? raw.deliveryDate ?? undefined,
    deliveryTimeline: row.delivery_timeline ?? raw.deliveryTimeline ?? undefined,
    status: (row.status ?? raw.status ?? 'For Sale') as 'For Sale' | 'For Rent',
    availability: (row.availability ?? raw.availability ?? 'Available') as 'Available' | 'Sold' | 'Reserved',
    listingState: (row.listing_state ?? raw.listingState ?? 'Live') as 'Draft' | 'Live' | 'Removed',
    lifecycleStatus: row.lifecycle_status ?? raw.lifecycleStatus ?? undefined,
    isVerified: Boolean(row.is_verified ?? raw.isVerified ?? false),
    verificationStatus: (row.verification_status ?? raw.verificationStatus ?? 'Pending') as
      | 'Pending'
      | 'Verified'
      | 'Rejected',
    verifiedBy,
    verifiedAt,
    reviewNote,
    rejectedAt,
    imageUrl: String(row.image_url ?? raw.imageUrl ?? ''),
    images: asArray<string>(row.images ?? raw.images),
    panoramas: asArray<string>(row.panoramas ?? raw.panoramas),
    floorPlanUrls: asArray<string>(row.floor_plan_urls ?? raw.floorPlanUrls),
    depthMaps: asArray<string>(row.depth_maps ?? raw.depthMaps),
    videoUrl: row.video_url ?? raw.videoUrl ?? undefined,
    digitalTwinUrl: row.digital_twin_url ?? raw.digitalTwinUrl ?? undefined,
    threeDTour: row.three_d_tour ?? raw.threeDTour ?? undefined,
    paymentPlans: asArray(row.payment_plans ?? raw.paymentPlans),
    paymentMethods: asArray<string>(row.payment_methods ?? raw.paymentMethods),
    amenities: asArray<string>(row.amenities ?? raw.amenities),
    trustMatrix: row.trust_matrix ?? raw.trustMatrix ?? undefined,
    granularVerification: row.granular_verification ?? raw.granularVerification ?? undefined,
    registrationNumber: row.registration_number ?? raw.registrationNumber ?? undefined,
    courtSignatureValidity: Boolean(row.court_signature_validity ?? raw.courtSignatureValidity ?? false),
    isResale: Boolean(row.is_resale ?? raw.isResale ?? false),
    yallaSahel: Boolean(row.yalla_sahel ?? raw.yallaSahel ?? false),
    village: row.village ?? raw.village ?? undefined,
    contactPhone: row.contact_phone ?? raw.contactPhone ?? undefined,
    lat: row.lat != null ? Number(row.lat) : raw.lat,
    lng: row.lng != null ? Number(row.lng) : raw.lng,
    unitCode: row.unit_code ?? raw.unitCode ?? undefined,
    unitModel: row.unit_model ?? raw.unitModel ?? undefined,
    buildingType: row.building_type ?? raw.buildingType ?? undefined,
    floorsDescription: row.floors_description ?? raw.floorsDescription ?? undefined,
    maintenanceFee: row.maintenance_fee != null ? Number(row.maintenance_fee) : raw.maintenanceFee,
    phase: row.phase ?? raw.phase ?? undefined,
    projectAreaFeddan: row.project_area_feddan != null ? Number(row.project_area_feddan) : raw.projectAreaFeddan,
    greenSpacePercent: row.green_space_percent != null ? Number(row.green_space_percent) : raw.greenSpacePercent,
    financing: asArray<string>(row.financing ?? raw.financing),
    masterPlanUrl: row.master_plan_url ?? raw.masterPlanUrl ?? undefined,
    legalDocs: asArray<string>(row.legal_docs ?? raw.legalDocs),
    publishDate: row.publish_date ?? raw.publishDate ?? toIso(row.created_at),
  };
}

export function mapUserRowToDomain(row: Record<string, any>): UserAccountRecord {
  const email = normalizeEmail(row.email || '');
  const role = resolveEffectiveRole(email, row.role);
  return {
    id: String(row.id),
    uid: String(row.id),
    email,
    name: String(row.name || email.split('@')[0] || 'User'),
    phone: row.phone ? String(row.phone) : '',
    role,
    kycStatus: (row.kyc_status || row.kycStatus || 'unverified') as UserAccountRecord['kycStatus'],
    isSuspended: Boolean(row.is_suspended ?? row.isSuspended ?? false),
    avatarUrl: row.avatar_url || row.avatarUrl || undefined,
    preferences: String(row.preferences || ''),
    createdAt: toIso(row.created_at) || row.createdAt,
    lastLoginAt: toIso(row.last_login_at) || row.lastLoginAt,
  };
}

export function mapDocumentRowToDomain(row: Record<string, any>): UserDocument {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  const reviewStatus = ('review_status' in row
    ? (row.review_status || 'Uploaded')
    : (row.reviewStatus ?? payload.reviewStatus ?? 'Uploaded')) as UserDocument['reviewStatus'];
  const reviewedBy = 'reviewed_by' in row
    ? (row.reviewed_by ?? undefined)
    : (row.reviewedBy ?? payload.reviewedBy ?? undefined);
  const reviewedAt = 'reviewed_at' in row
    ? toIso(row.reviewed_at)
    : (toIso(row.reviewedAt) ?? payload.reviewedAt ?? undefined);
  // Authoritative Postgres `review_note` must never fall back to stale payload.reviewNote
  const reviewNote = 'review_note' in row
    ? (row.review_note ?? undefined)
    : (row.reviewNote ?? payload.reviewNote ?? undefined);

  return {
    ...payload,
    id: String(row.id),
    ownerUid: String(row.owner_uid ?? payload.ownerUid ?? ''),
    name: String(row.name ?? payload.name ?? ''),
    type: String(row.type ?? payload.type ?? 'document'),
    reviewStatus,
    reviewedBy,
    reviewedAt,
    reviewNote,
    storagePath: row.storage_path ?? payload.storagePath ?? undefined,
    content: row.content ?? payload.content ?? undefined,
    size: Number(row.size_bytes ?? payload.size ?? 0),
    uploadDate: String(row.upload_date ?? payload.uploadDate ?? toIso(row.created_at) ?? new Date().toISOString()),
  };
}

export function mapPurchaseRowToDomain(row: Record<string, any>): Record<string, any> {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  return {
    ...payload,
    id: String(row.id),
    propertyId: row.property_id ?? payload.propertyId ?? '',
    userId: row.user_id ?? payload.userId ?? '',
    status: String(row.status ?? payload.status ?? 'processing'),
    purchaseDate: payload.purchaseDate || toIso(row.created_at) || new Date().toISOString(),
    createdAt: toIso(row.created_at) || payload.createdAt,
  };
}

export function mapChatSessionRowToDomain(row: Record<string, any>): ChatSession {
  return {
    id: String(row.id),
    userId: String(row.user_id ?? row.userId ?? ''),
    title: String(row.title ?? 'Chat'),
    messages: asArray(row.messages),
    lastUpdatedAt: toIso(row.last_updated_at) || row.lastUpdatedAt || new Date().toISOString(),
  };
}

export function mapNotificationRowToDomain(row: Record<string, any>): Notification {
  return {
    id: String(row.id),
    userId: String(row.user_id ?? row.userId ?? ''),
    title: String(row.title ?? ''),
    message: String(row.message ?? ''),
    read: Boolean(row.read ?? false),
    date: String(row.date ?? toIso(row.created_at) ?? new Date().toISOString()),
  };
}

export function mapReviewRowToDomain(row: Record<string, any>): Record<string, any> {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  return {
    ...payload,
    id: String(row.id),
    propertyId: String(row.property_id ?? payload.propertyId ?? ''),
    userId: row.user_id ?? payload.userId ?? undefined,
    rating: Number(row.rating ?? payload.rating ?? 5),
    comment: String(row.comment ?? payload.comment ?? ''),
    createdAt: toIso(row.created_at) || payload.createdAt,
  };
}

export function mapReportRowToDomain(row: Record<string, any>): Record<string, any> {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  return {
    ...payload,
    id: String(row.id),
    propertyId: row.property_id ?? payload.propertyId ?? undefined,
    reporterId: row.reporter_id ?? payload.reporterId ?? undefined,
    reason: String(row.reason ?? payload.reason ?? ''),
    status: String(row.status ?? payload.status ?? 'open'),
    createdAt: toIso(row.created_at) || payload.createdAt,
  };
}

export function mapAlertRowToDomain(row: Record<string, any>): Record<string, any> {
  return {
    id: String(row.id),
    email: String(row.email ?? ''),
    userId: row.user_id ?? undefined,
    criteria: row.criteria && typeof row.criteria === 'object' ? row.criteria : {},
    createdAt: toIso(row.created_at),
  };
}

export function mapContactRowToDomain(row: Record<string, any>): Record<string, any> {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  return {
    ...payload,
    id: String(row.id),
    name: String(row.name ?? payload.name ?? ''),
    email: String(row.email ?? payload.email ?? ''),
    message: String(row.message ?? payload.message ?? ''),
    createdAt: toIso(row.created_at) || payload.createdAt,
  };
}

export function mapLeadRowToDomain(row: Record<string, any>): Record<string, any> {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  return {
    ...payload,
    id: String(row.id),
    propertyId: row.property_id ?? payload.propertyId ?? '',
    buyerId: row.buyer_id ?? payload.buyerId ?? undefined,
    buyerName: row.buyer_name ?? payload.buyerName ?? '',
    buyerPhone: row.buyer_phone ?? payload.buyerPhone ?? '',
    agentId: row.agent_id ?? payload.agentId ?? undefined,
    status: String(row.status ?? payload.status ?? 'new'),
    notes: row.notes ?? payload.notes ?? '',
    createdAt: toIso(row.created_at) || payload.createdAt,
  };
}

export function mapViewingRowToDomain(row: Record<string, any>): Record<string, any> {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  return {
    ...payload,
    id: String(row.id),
    propertyId: row.property_id ?? payload.propertyId ?? '',
    buyerId: row.buyer_id ?? payload.buyerId ?? undefined,
    agentId: row.agent_id ?? payload.agentId ?? undefined,
    visitType: String(row.visit_type ?? payload.visitType ?? 'in_person'),
    scheduledAt: toIso(row.scheduled_at) ?? payload.scheduledAt ?? undefined,
    status: String(row.status ?? payload.status ?? 'scheduled'),
    createdAt: toIso(row.created_at) || payload.createdAt,
  };
}

export function mapAuditRow(row: Record<string, any>): AuditLogEntry {
  return {
    id: String(row.id),
    actorId: String(row.actor_id || ''),
    actorEmail: String(row.actor_email || ''),
    actorRole: (row.actor_role || 'admin') as AdminRole,
    action: String(row.action || ''),
    resourceType: (row.resource_type || 'system') as AuditLogEntry['resourceType'],
    resourceId: String(row.resource_id || ''),
    summary: String(row.summary || ''),
    beforeState: row.before_state ?? null,
    afterState: row.after_state ?? null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
  };
}
