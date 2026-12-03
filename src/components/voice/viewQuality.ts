import { VideoQuality, type RemoteTrackPublication } from "livekit-client";

/**
 * Which layer of a stream a viewer asks the server for, when the stream has several (simulcast).
 * Every choice is a ceiling: the server picks the layer per viewer by the bandwidth it measures,
 * never above the ceiling, so a viewer on a weak link still gets a picture that moves.
 *
 * - Auto: as large as the stream is shown here (a thumbnail never pulls the full layer).
 * - Source: the top layer, whatever the size on screen.
 * - 1080p, 720p: at most that.
 *
 * Remembered per sharer.
 */
export type ViewQuality = "auto" | "source" | "1080p" | "720p";

export const VIEW_QUALITIES: readonly { value: ViewQuality; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "source", label: "Source" },
  { value: "1080p", label: "1080p" },
  { value: "720p", label: "720p" },
];

/** How a stream is shown: in full (the pinned tile, the pop-out) or small (thumbnails, picture in picture). */
export type StreamView = "full" | "preview";

const PREVIEW = { width: 640, height: 360 };
const CAPS: Record<"1080p" | "720p", { width: number; height: number }> = {
  "1080p": { width: 1920, height: 1080 },
  "720p": { width: 1280, height: 720 },
};

/** Whether the server has more than one layer of this stream to choose from. */
export function hasLayers(publication: Pick<RemoteTrackPublication, "simulcasted" | "trackInfo">): boolean {
  return publication.simulcasted === true || (publication.trackInfo?.layers?.length ?? 0) > 1;
}

/** The size a video element shows at, in device pixels; null before it is laid out. */
export function shownSize(element: HTMLElement | null): { width: number; height: number } | null {
  if (!element || element.clientWidth === 0 || element.clientHeight === 0) return null;
  const dpr = window.devicePixelRatio || 1;
  return { width: Math.ceil(element.clientWidth * dpr), height: Math.ceil(element.clientHeight * dpr) };
}

/** Asks the server for the layer that fits `quality` and how the stream is shown. */
export function applyViewQuality(
  publication: Pick<RemoteTrackPublication, "setVideoQuality" | "setVideoDimensions">,
  quality: ViewQuality,
  view: StreamView,
  shown: { width: number; height: number } | null,
) {
  if (view === "preview") {
    publication.setVideoDimensions(PREVIEW);
    return;
  }
  if (quality === "1080p" || quality === "720p") {
    publication.setVideoDimensions(CAPS[quality]);
  } else if (quality === "auto" && shown) {
    publication.setVideoDimensions(shown);
  } else {
    publication.setVideoQuality(VideoQuality.HIGH);
  }
}

const STORAGE_KEY = "flux-stream-view-quality";

function loadAll(): Record<string, ViewQuality> {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as unknown;
    return saved && typeof saved === "object" ? saved as Record<string, ViewQuality> : {};
  } catch {
    return {};
  }
}

/** The quality this viewer picked for a sharer's streams (Auto until they pick). */
export function loadViewQuality(memberId: string): ViewQuality {
  const saved = loadAll()[memberId];
  return VIEW_QUALITIES.some((q) => q.value === saved) ? saved : "auto";
}

export function saveViewQuality(memberId: string, quality: ViewQuality) {
  const all = loadAll();
  if (quality === "auto") delete all[memberId];
  else all[memberId] = quality;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch { /* storage unavailable: the choice lasts this session only */ }
}
