import type { User } from "@prisma/client";
import type { User as TgUser } from "grammy/types";
import { prisma } from "../db/prisma";

/** Creates or refreshes a User row from a Telegram user (username/first name can change). */
export async function upsertTelegramUser(u: TgUser): Promise<User> {
  const tgId = BigInt(u.id);
  const existing = await prisma.user.findUnique({ where: { tgId } });
  const username = u.username ?? null;
  if (existing && existing.username === username && existing.firstName === u.first_name) return existing;
  if (username) {
    // Usernames are unique on Telegram: clear a stale claim held by someone else.
    await prisma.user.updateMany({ where: { username, NOT: { tgId } }, data: { username: null } });
  }
  return prisma.user.upsert({
    where: { tgId },
    create: { tgId, username, firstName: u.first_name },
    update: { username, firstName: u.first_name },
  });
}

/** Finds a user by numeric Telegram ID or @username. */
export async function findUserByRef(ref: string): Promise<User | null> {
  const r = ref.trim();
  if (/^\d+$/.test(r)) return prisma.user.findUnique({ where: { tgId: BigInt(r) } });
  const username = r.replace(/^@/, "");
  if (!username) return null;
  return prisma.user.findFirst({ where: { username } });
}
