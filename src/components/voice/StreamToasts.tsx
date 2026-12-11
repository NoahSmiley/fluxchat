import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ScreenShare } from "lucide-react";
import { useDisplayName } from "@/stores/chat/index.js";
import { useVoiceStore, type ScreenShareInfo } from "@/stores/voice/index.js";
import { useCallTabRequest } from "@/stores/voice/call-tab.js";
import { Button } from "@/components/ui/index.js";
import { AnimatedList, type ItemState } from "@/components/AnimatedList.js";
import { Toast, ToastPortal, TOAST_EXIT_MS } from "@/layouts/Toasts.js";
import { watchStream } from "./watchActions.js";

/** How long a stream's toast stays, unless it is dismissed or watched first. */
export const STREAM_TOAST_MS = 10_000;

const NONE: ScreenShareInfo[] = [];

interface Notice {
  key: string;
  sharer: ScreenShareInfo;
}

function StreamToast({ sharer, state, onDismiss }: { sharer: ScreenShareInfo; state: ItemState; onDismiss: () => void }) {
  const name = useDisplayName(sharer.participantId, sharer.username);
  return (
    <Toast
      state={state}
      icon={<ScreenShare />}
      title={<><strong>{name}</strong> is streaming</>}
      description={sharer.sharing}
      actions={(
        <>
          <Button size="sm" variant="ghost" onClick={onDismiss}>Dismiss</Button>
          <Button size="sm" variant="primary" onClick={() => watchStream(sharer.participantId)} aria-label={`Watch ${name}'s screen`}>Watch</Button>
        </>
      )}
    />
  );
}

/**
 * Someone in your call starting a stream, as a toast with Watch, while the call's Voice and
 * Streams tabs (which announce it themselves) aren't on screen. Announced, never played: nothing
 * of the stream comes until Watch. It goes after STREAM_TOAST_MS, on Dismiss or Watch, once the
 * stream ends, and as soon as the Voice or Streams tab shows. Streams already live when you join
 * get none, as they get no start sound.
 */
export function StreamToasts() {
  const { sharers, starts, watchedId, localIdentity } = useVoiceStore(useShallow((s) => ({
    sharers: s.connectedChannelId ? s.screenSharers : NONE,
    starts: s.streamStarts,
    watchedId: s.watchedScreenShare,
    localIdentity: s.localIdentity,
  })));
  const announced = useCallTabRequest((s) => s.shown === "voice" || s.shown === "streams");
  /** Toasts that are over (dismissed, or their time ran out), by stream start. */
  const [over, setOver] = useState<ReadonlySet<string>>(() => new Set());

  const notices: Notice[] = sharers
    .filter((s) => s.participantId !== localIdentity && s.participantId !== watchedId && starts[s.participantId] !== undefined)
    .map((sharer) => ({ key: `${sharer.participantId}:${starts[sharer.participantId]}`, sharer }))
    .filter((n) => !over.has(n.key));
  const end = (key: string) => setOver((prev) => new Set(prev).add(key));
  const keys = notices.map((n) => n.key).join("|");

  // Each goes once its time is up (one that is already past it, at once).
  useEffect(() => {
    if (!keys) return;
    const timers = keys.split("|").map((key) => {
      const startedAt = Number(key.slice(key.lastIndexOf(":") + 1));
      return setTimeout(() => setOver((prev) => new Set(prev).add(key)), Math.max(0, startedAt + STREAM_TOAST_MS - Date.now()));
    });
    return () => timers.forEach(clearTimeout);
  }, [keys]);

  // Seen on the Voice or Streams tab: said there, so the toast goes.
  useEffect(() => {
    if (announced && keys) setOver((prev) => new Set([...prev, ...keys.split("|")]));
  }, [announced, keys]);

  return (
    <ToastPortal>
      <AnimatedList
        items={announced ? [] : notices}
        duration={TOAST_EXIT_MS}
        renderItem={(notice, state) => (
          <StreamToast key={notice.key} sharer={notice.sharer} state={state} onDismiss={() => end(notice.key)} />
        )}
      />
    </ToastPortal>
  );
}
