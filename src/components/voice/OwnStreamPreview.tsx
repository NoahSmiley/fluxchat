import { useEffect, useState } from "react";
import { MonitorUp } from "lucide-react";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";

/** How often our own tile's picture is refreshed while we stream. */
const PREVIEW_EVERY_MS = 2000;

/**
 * A picture of what we stream, refreshed every couple of seconds. Our own webview never
 * subscribes to our native stream (it would take the stream's whole bitrate to show us our own
 * screen), so this stands in for it, taken straight from the capture target.
 */
function useOwnStreamPreview(targetId: string | null, maxSize: number): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!targetId) return;
    let cancelled = false;
    const take = async () => {
      if (document.hidden) return;
      const next = await useGoLiveStore.getState().preview(targetId, maxSize);
      if (!cancelled && next) setUrl(next);
    };
    void take();
    const timer = setInterval(() => void take(), PREVIEW_EVERY_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [targetId, maxSize]);

  return targetId ? url : null;
}

/** Our own native stream, as our tiles show it. */
export function OwnStreamPreview({ className, size }: { className: string; size: number }) {
  const targetId = useGoLiveStore((s) => s.live?.target.id ?? null);
  const url = useOwnStreamPreview(targetId, size);
  if (!url) {
    return (
      <div className={`${className} own-stream-empty`}>
        <MonitorUp aria-hidden="true" />
      </div>
    );
  }
  return <img src={url} alt="" className={className} draggable={false} />;
}
