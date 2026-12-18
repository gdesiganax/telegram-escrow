import { Prisma } from "@prisma/client";
import { env, isOwner } from "../config/env";
import { prisma } from "../db/prisma";
import { toJsonSafe } from "../utils/format";
import { EscrowError } from "./escrow";

/**
 * Admin access model
 * - Owners: the Telegram IDs in ADMIN_TG_IDS. Every permission, and the only people who can grant or revoke admins.
 * - Admins: people an owner granted access to, each with an explicit set of permissions (stored in admin_users).
 * Everyone else has no admin access. All checks happen on the server.
 */
export const PERMISSIONS = {
  deals: "View all deals, freeze or cancel deals and resolve disputes",
  payouts: "See payout bank details and mark sellers paid / buyers refunded",
  users: "Look up users and ban or unban them",
  settings: "Change fee, deal limits and pause escrow",
  broadcast: "Send announcements to every group",
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

export interface AdminAccess {
  tgId: bigint;
  isOwner: boolean;
  permissions: Permission[];
}

function parsePermissions(csv: string): Permission[] {
  return csv
    .split(",")
    .map((p) => p.trim())
    .filter((p): p is Permission => (ALL_PERMISSIONS as string[]).includes(p));
}

/** Returns the caller's admin access, or null if they are not an admin. */
export async function getAdminAccess(tgId: bigint | number | undefined): Promise<AdminAccess | null> {
  if (tgId === undefined) return null;
  const id = BigInt(tgId);
  if (isOwner(id)) return { tgId: id, isOwner: true, permissions: [...ALL_PERMISSIONS] };
  const row = await prisma.adminUser.findUnique({ where: { tgId: id } });
  if (!row) return null;
  const banned = await prisma.user.findUnique({ where: { tgId: id }, select: { isBanned: true } });
  if (banned?.isBanned) return null;
  const permissions = parsePermissions(row.permissions);
  return permissions.length ? { tgId: id, isOwner: false, permissions } : null;
}

export function can(access: AdminAccess | null, perm: Permission): boolean {
  return !!access && (access.isOwner || access.permissions.includes(perm));
}

export async function hasPermission(tgId: bigint | number | undefined, perm: Permission): Promise<boolean> {
  return can(await getAdminAccess(tgId), perm);
}

/** Telegram IDs to notify for a permission: owners plus admins holding it. */
export async function adminRecipients(perm?: Permission): Promise<bigint[]> {
  const rows = await prisma.adminUser.findMany();
  const granted = rows.filter((r) => !perm || parsePermissions(r.permissions).includes(perm)).map((r) => r.tgId);
  return [...new Set([...env.ADMIN_TG_IDS, ...granted].map((x) => x.toString()))].map((x) => BigInt(x));
}

export async function audit(actorTgId: bigint, action: string, target: string | null, metadata: Record<string, unknown> = {}): Promise<void> {
  await prisma.adminAudit.create({
    data: { actorTgId, action, target, metadata: toJsonSafe(metadata) as Prisma.InputJsonValue },
  });
}

export async function listAdmins() {
  const rows = await prisma.adminUser.findMany({ orderBy: { createdAt: "asc" } });
  const ids = [...env.ADMIN_TG_IDS, ...rows.map((r) => r.tgId)];
  const users = await prisma.user.findMany({ where: { tgId: { in: ids } } });
  const byId = new Map(users.map((u) => [u.tgId.toString(), u]));
  const person = (id: bigint) => {
    const u = byId.get(id.toString());
    return { tgId: id.toString(), username: u?.username ?? null, firstName: u?.firstName ?? null };
  };
  return {
    owners: env.ADMIN_TG_IDS.map((id) => ({ ...person(id), isOwner: true, permissions: [...ALL_PERMISSIONS] })),
    admins: rows.map((r) => ({
      ...person(r.tgId),
      isOwner: false,
      permissions: parsePermissions(r.permissions),
      grantedBy: r.grantedByTgId.toString(),
      grantedAt: r.createdAt.toISOString(),
    })),
  };
}

/** Owner-only: grant (or change) a person's admin permissions. */
export async function grantAdmin(ownerTgId: bigint, targetTgId: bigint, permissions: string[]): Promise<void> {
  if (!isOwner(ownerTgId)) throw new EscrowError("Only the owner can grant admin access.");
  if (isOwner(targetTgId)) throw new EscrowError("Owners already have full access.");
  const perms = parsePermissions(permissions.join(","));
  if (perms.length === 0) throw new EscrowError("Choose at least one permission.");
  const user = await prisma.user.findUnique({ where: { tgId: targetTgId } });
  if (user?.isBanned) throw new EscrowError("This user is banned. Unban them first.");
  await prisma.adminUser.upsert({
    where: { tgId: targetTgId },
    create: { tgId: targetTgId, permissions: perms.join(","), grantedByTgId: ownerTgId },
    update: { permissions: perms.join(","), grantedByTgId: ownerTgId },
  });
  await audit(ownerTgId, "ADMIN_GRANTED", targetTgId.toString(), { permissions: perms });
}

/** Owner-only: remove a person's admin access. */
export async function revokeAdmin(ownerTgId: bigint, targetTgId: bigint): Promise<void> {
  if (!isOwner(ownerTgId)) throw new EscrowError("Only the owner can remove admin access.");
  if (isOwner(targetTgId)) throw new EscrowError("Owners are set in ADMIN_TG_IDS and cannot be removed here.");
  const res = await prisma.adminUser.deleteMany({ where: { tgId: targetTgId } });
  if (res.count === 0) throw new EscrowError("That person is not an admin.");
  await audit(ownerTgId, "ADMIN_REVOKED", targetTgId.toString());
}
