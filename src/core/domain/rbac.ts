/**
 * HETTETY Domain RBAC — Centralized frontend role elevation & allowlist rules.
 * Mirrors backend RBAC policies so UI presentation and repository layers share
 * one deterministic role resolver without scattering email checks across views.
 */

import type { AdminRole } from './entities';

export const SUPER_ADMIN_EMAILS: readonly string[] = [
  'abdallahahmedpilot2426@gmail.com',
  'marwaneltaweel0@gmail.com',
  'pro.mahmoud.h@gmail.com',
  'modyhashim2006@gmail.com',
];

export const VALID_ADMIN_ROLES: ReadonlySet<AdminRole> = new Set<AdminRole>([
  'super_admin',
  'admin',
  'operations',
  'broker',
  'technician',
  'seller',
  'buyer',
  'user',
]);

export const ADMIN_ELEVATED_ROLES: ReadonlySet<AdminRole> = new Set<AdminRole>([
  'super_admin',
  'admin',
  'operations',
]);

export function isSuperAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  return SUPER_ADMIN_EMAILS.some((adminEmail) => adminEmail.toLowerCase() === normalized);
}

export function resolveEffectiveRole(email?: string | null, storedRole?: string | null): AdminRole {
  if (isSuperAdminEmail(email)) {
    return 'super_admin';
  }
  if (storedRole && VALID_ADMIN_ROLES.has(storedRole as AdminRole)) {
    return storedRole as AdminRole;
  }
  return 'buyer';
}

export function isPrivilegedRole(role?: string | null, email?: string | null): boolean {
  const effective = resolveEffectiveRole(email, role);
  return ADMIN_ELEVATED_ROLES.has(effective);
}
