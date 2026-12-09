import { useState, type MouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { Mic, MicOff } from "lucide-react";
import { ContextMenu, IconButton, type MenuEntry } from "@/components/ui/index.js";
import { useKeybindsStore } from "@/stores/keybinds.js";
import { useUIStore } from "@/stores/ui.js";
import { useVoiceStore } from "@/stores/voice/index.js";

/** What the mic button shows: the user's mute, the server's, push to talk waiting for its key, or live. */
type MicLook = "muted" | "server" | "waiting" | "live";

function micLook(s: {
  isMuted: boolean;
  isDeafened: boolean;
  serverMuted: boolean;
  serverDeafened: boolean;
  transmitting: boolean;
}, pushToTalk: boolean): MicLook {
  if (s.serverMuted || s.serverDeafened) return "server";
  if (s.isMuted || s.isDeafened) return "muted";
  // Under push to talk the microphone is off until the key is held: never shown as live before.
  if (pushToTalk && !s.transmitting) return "waiting";
  return "live";
}

/**
 * The call's mic button: mutes and unmutes, and shows what is sent. Under push to talk it shows the
 * microphone off until the key is held (not muted: no red, a click still mutes). Right-click (or
 * the context menu key) has the push to talk switch, to flip mid-call without opening Settings.
 */
export function MicButton({ size, variant, muted: shownMuted, shortcut }: {
  size?: "md" | "lg";
  variant?: "ghost";
  /** The mute to show instead of the store's (the sidebar panel keeps its last look as it leaves). */
  muted?: boolean;
  shortcut?: string;
}) {
  const voice = useVoiceStore(useShallow((s) => ({
    isMuted: shownMuted ?? s.isMuted,
    isDeafened: s.isDeafened,
    serverMuted: s.serverMuted,
    serverDeafened: s.serverDeafened,
    transmitting: s.transmitting,
    connected: !!s.connectedChannelId,
    pushToTalkOn: s.audioSettings.pushToTalk,
    toggleMute: s.toggleMute,
    setPushToTalk: s.setPushToTalk,
  })));
  const pushToTalkKey = useKeybindsStore((s) => s.keybinds.find((kb) => kb.action === "push-to-talk" && kb.key));
  const pushToTalk = voice.pushToTalkOn && !!pushToTalkKey;
  const look = voice.connected ? micLook(voice, pushToTalk) : shownMuted ? "muted" : "live";
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

  const label = look === "server"
    ? (voice.serverDeafened ? "Deafened by a moderator" : "Muted by a moderator")
    : look === "muted"
      ? "Unmute"
      : pushToTalk ? "Mute (push to talk)" : "Mute";

  function togglePushToTalk() {
    const on = !voice.pushToTalkOn;
    voice.setPushToTalk(on);
    // No key yet: Voice & Audio shows the key field, recording.
    if (on && !pushToTalkKey) useUIStore.getState().openSettingsAt("voice");
  }

  const items: MenuEntry[] = [
    { label: "Push to talk", checked: voice.pushToTalkOn, onClick: togglePushToTalk },
    ...(voice.pushToTalkOn && pushToTalkKey ? [{ type: "label" as const, label: `Hold ${pushToTalkKey.label}` }] : []),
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
        pressed={look === "muted" || look === "server"}
        pressedTone="danger"
        disabled={look === "server"}
        data-push-to-talk={pushToTalk ? look : undefined}
        onClick={voice.toggleMute}
        onContextMenu={(e: MouseEvent) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      />
      {menu && <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} aria-label="Microphone" />}
    </>
  );
}
