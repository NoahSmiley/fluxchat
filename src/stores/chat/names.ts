import { namesById } from "@/lib/names.js";
import { useChatStore } from "./store.js";

/**
 * Someone's name in the open server (their nickname there, else their username), or `fallback`
 * for someone who isn't among its members (the username a voice or music event carried). Renders
 * only when that one name changes.
 */
export function useDisplayName(userId: string | null | undefined, fallback: string): string {
  return useChatStore((s) => (userId ? namesById(s.members).get(userId) : undefined) ?? fallback);
}

