import type { MemberRole } from "@/types/shared.js";

/**
 * Whether someone with role `me` may act on someone with role `them`, as the server's rules for
 * removal, server mute and nicknames have it: the owner on anyone else, admins on members, nobody
 * on the owner. (Acting on yourself is up to each action.)
 */
export function outranks(me: MemberRole | undefined, them: MemberRole): boolean {
  return me === "owner" ? them !== "owner" : me === "admin" && them === "member";
}

export const isAdminRole = (role: MemberRole | undefined) => role === "owner" || role === "admin";
