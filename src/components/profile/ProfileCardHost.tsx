import { useEffect, useMemo, useState } from "react";
import type { MemberWithUser } from "@/types/shared.js";
import { displayName } from "@/lib/names.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { Popover } from "@/components/ui/index.js";
import { NicknameDialog, type NicknameTarget } from "@/components/modals/NicknameDialog.js";
import { RemoveMemberDialog, type RemoveTarget } from "@/components/modals/RemoveMemberDialog.js";
import { ProfileCard, type ProfileCardActions } from "./ProfileCard.js";
import { closeProfileCard, holdProfile, leaveProfile, pinProfile, toggleProfile, useProfileCard } from "./cardStore.js";

/** How often an open card checks its avatar is still on screen (a list re-rendered, a row left). */
const ANCHOR_CHECK_MS = 300;

/**
 * The app's one profile card (profileCard.ts), mounted once at the root, hanging from whichever
 * avatar opened it: in the window, or in the layer that avatar is in (settings), above it. It never
 * takes focus when pointing opens it; a click opens it focused. Pressing in it, or opening its menu,
 * keeps it open. Scrolling closes one opened by pointing (what it pointed at moved away), and any
 * card closes once its avatar is gone. A click on a mention in a message opens its person's card. Its Change nickname and Remove dialogs live here too, so
 * they outlast the card.
 */
export function ProfileCardHost() {
  const { open, pinned } = useProfileCard();
  // While it plays its exit it stays where it was.
  const [last, setLast] = useState(open);
  if (open && open !== last) setLast(open);
  const shown = open ?? last;
  const name = useChatStore((s) => {
    const member = open && s.members.find((m) => m.userId === open.userId);
    return member ? (open.scope === "server" ? displayName(member) : member.username) : null;
  });
  const [nickname, setNickname] = useState<NicknameTarget | null>(null);
  const [removing, setRemoving] = useState<RemoveTarget | null>(null);

  // A mention in a message opens the card of whom it mentions (by username, whatever it shows).
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const pill = e.target instanceof Element ? e.target.closest<HTMLElement>(".msg .mention") : null;
      if (!pill) return;
      const username = pill.dataset.username ?? pill.textContent?.replace(/^@/, "");
      const member = useChatStore.getState().members.find((m) => m.username === username);
      // @everyone and @here are no one in particular.
      if (!member) return;
      const scope = useDMStore.getState().showingDMs ? "account" : "server";
      toggleProfile({ userId: member.userId, anchor: pill, scope, side: "right", align: "start" });
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);

  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => {
      if (!open.anchor.isConnected) closeProfileCard();
    }, ANCHOR_CHECK_MS);
    return () => clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (!open || pinned) return;
    const onScroll = (e: Event) => {
      // Scrolling inside the card itself (a long name, a menu) leaves it be.
      if (e.target instanceof Node && document.querySelector(".profile-card")?.contains(e.target)) return;
      closeProfileCard();
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", closeProfileCard);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", closeProfileCard);
    };
  }, [open, pinned]);

  const actions = useMemo((): ProfileCardActions => ({
    onClose: closeProfileCard,
    onNickname: (member: MemberWithUser) => {
      closeProfileCard();
      setNickname(member);
    },
    onRemove: (member: MemberWithUser) => {
      closeProfileCard();
      setRemoving({ serverId: member.serverId, userId: member.userId, name: displayName(member) });
    },
  }), []);

  return (
    <>
      <Popover
        open={!!open}
        onOpenChange={(next) => { if (!next) closeProfileCard(); }}
        anchor={shown?.anchor}
        side={shown?.side ?? "right"}
        align={shown?.align ?? "start"}
        offset={shown?.offset ?? 8}
        flush
        anchorInside
        anchorLayer
        autoFocus={pinned ? "panel" : "none"}
        aria-label={name ? `${name}'s profile` : "Profile"}
        className="profile-card-popover"
      >
        {open && (
          <div
            onPointerEnter={holdProfile}
            onPointerLeave={leaveProfile}
            onPointerDown={pinProfile}
            onFocusCapture={(e) => { if (e.target.matches(":focus-visible")) pinProfile(); }}
          >
            <ProfileCard userId={open.userId} scope={open.scope} actions={actions} />
          </div>
        )}
      </Popover>
      <NicknameDialog target={nickname} onClose={() => setNickname(null)} />
      <RemoveMemberDialog target={removing} onClose={() => setRemoving(null)} />
    </>
  );
}
