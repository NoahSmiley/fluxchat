import { useState, type MouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { Mic, MicOff } from "lucide-react";
import { ContextMenu, IconButton, type MenuEntry } from "@/components/ui/index.js";
import { useKeybindsStore } from "@/stores/keybinds.js";
import { useUIStore } from "@/stores/ui.js";
import { useVoiceStore } from "@/stores/voice/index.js";

/**
 * What the mic button shows: the user's mute, the server's, push to mute held, push to talk
 * waiting for its key, or live.
 */
export type MicLook = "muted" | "server" | "held" | "waiting" | "live";

function micLook(s: {
  isMuted: boolean;
  isDeafened: boolean;
  serverMuted: boolean;
  serverDeafened: boolean;
  transmitting: boolean;
  muteHeld: boolean;
}): MicLook {
  if (s.serverMuted || s.serverDeafened) return "server";
  if (s.isMuted || s.isDeafened) return "muted";
  // Push to mute held: muted, as everyone else sees it, until it is let go.
  if (!s.transmitting && s.muteHeld) return "held";
  // Under push to talk the microphone is off until the key is held (and for the moment a call
  // takes to open it): never shown as live before, nor as muted, which a click would undo.
  if (!s.transmitting) return "waiting";
  return "live";
}

/** The mic button's look in the call now ("live" outside one). */
export function useMicLook(): MicLook {
  const voice = useVoiceStore(useShallow((s) => ({
    isMuted: s.isMuted,
    isDeafened: s.isDeafened,
    serverMuted: s.serverMuted,
    serverDeafened: s.serverDeafened,
    transmitting: s.transmitting,
    muteHeld: s.heldKeys.mute !== 0,
    connected: !!s.connectedChannelId,
  })));
  return voice.connected ? micLook(voice) : "live";
}

/**
 * The call's mic button: mutes and unmutes, and shows what is sent. Under push to talk it shows the
 * microphone off until the key is held (not muted: no red, a click still mutes); while push to
 * mute is held it shows muted, as the others see it. Right-click (or the context menu key) has
 * the push to talk switch, to flip mid-call without opening Settings.
 */
export function MicButton({ size, variant, look: shownLook, shortcut }: {
  size?: "md" | "lg";
  variant?: "ghost";
  /** The look to show instead of the call's (the sidebar panel keeps its last as it leaves). */
  look?: MicLook;
  shortcut?: string;
}) {
  const { pushToTalkOn, toggleMute, setPushToTalk } = useVoiceStore(useShallow((s) => ({
    pushToTalkOn: s.audioSettings.pushToTalk,
    toggleMute: s.toggleMute,
    setPushToTalk: s.setPushToTalk,
  })));
  const pushToTalkKey = useKeybindsStore((s) => s.keybinds.find((kb) => kb.action === "push-to-talk" && kb.key));
  const pushToTalk = pushToTalkOn && !!pushToTalkKey;
  const liveLook = useMicLook();
  const look = shownLook ?? liveLook;
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const serverDeafened = useVoiceStore((s) => s.serverDeafened);

  const label = look === "server"
    ? (serverDeafened ? "Deafened by a moderator" : "Muted by a moderator")
    : look === "muted"
      ? "Unmute"
      : look === "held"
        ? "Mute (push to mute held)"
        : pushToTalk ? "Mute (push to talk)" : "Mute";

  function togglePushToTalk() {
    const on = !pushToTalkOn;
    setPushToTalk(on);
    // No key yet: Voice & Audio shows the key field, recording.
    if (on && !pushToTalkKey) useUIStore.getState().openSettingsAt("voice");
  }

  const items: MenuEntry[] = [
    { label: "Push to talk", checked: pushToTalkOn, onClick: togglePushToTalk },
    ...(pushToTalkOn && pushToTalkKey ? [{ type: "label" as const, label: `Hold ${pushToTalkKey.label}` }] : []),
    { type: "separator" },
    { label: "Voice settings", onClick: () => useUIStore.getState().openSettingsAt("voice") },
  ];

  return (
    <>
      <IconButton
        size={size}
        variant={variant}
        label={label}
        shortcut={look === "server" ? undefined : shortcut}
        icon={look === "live" ? <Mic /> : <MicOff />}
        pressed={look === "muted" || look === "held" || look === "server"}
        pressedTone="danger"
        disabled={look === "server"}
        data-push-to-talk={pushToTalk ? look : undefined}
        data-mic={look}
        onClick={toggleMute}
        onContextMenu={(e: MouseEvent) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      />
      {menu && <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} aria-label="Microphone" />}
    </>
  );
}
