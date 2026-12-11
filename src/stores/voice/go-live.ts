/**
 * The Go Live picker's choices (docs/STREAMING.md, "Quality"): what to stream, at which
 * resolution and frame rate, Motion or Detail, and whether with sound. What the picker may
 * offer depends on the target (its size, its display's refresh rate) and on the hardware
 * encoders measured on this computer (`stream_caps`). The last choices are remembered.
 */
import type {
  NativeStreamCaps, NativeStreamMode, NativeStreamPreset, NativeStreamTarget,
} from "./native.js";

export type GoLiveTab = NativeStreamTarget["kind"];
export type GoLiveResolution = "source" | "1440p" | "1080p" | "720p";

export interface GoLiveChoice {
  tab: GoLiveTab;
  targetId: string | null;
  resolution: GoLiveResolution;
  fps: number;
  mode: NativeStreamMode;
  audio: boolean;
}

export const DEFAULT_CHOICE: GoLiveChoice = {
  tab: "display",
  targetId: null,
  resolution: "1080p",
  fps: 60,
  mode: "motion",
  audio: true,
};

/** The engine's Source preset: the display's own size, up to 4K worth of pixels, up to 144 fps. */
const SOURCE_MAX_PIXELS = 3840 * 2160;
const SOURCE_MAX_FPS = 144;

const BOXES: Record<Exclude<GoLiveResolution, "source">, { width: number; height: number; rates: number[] }> = {
  "1440p": { width: 2560, height: 1440, rates: [60, 120] },
  "1080p": { width: 1920, height: 1080, rates: [60, 120] },
  "720p": { width: 1280, height: 720, rates: [60] },
};

const RESOLUTIONS: readonly GoLiveResolution[] = ["source", "1440p", "1080p", "720p"];

export interface Size {
  width: number;
  height: number;
}

const even = (v: number) => Math.max(2, Math.round(v) & ~1);

/**
 * The scale a `w` x `h` target streams at for a resolution's box: at most the box's pixels (what
 * its bitrate is for) and its lines on the short side, whatever the target's shape, never up. A
 * 16:9 display fills the box; a 32:9 one at 1440p gets 3620 x 1018 rather than the 2560 x 720
 * that fitting the box by width gave (crates/flux-voice `capture_size`, the engine's rule).
 */
function boxScale(w: number, h: number, box: Size): number {
  return Math.min(1, Math.sqrt((box.width * box.height) / (w * h)), box.height / Math.min(w, h));
}

/** The size a target streams at for a resolution, keeping the aspect ratio. */
export function streamSize(target: Pick<NativeStreamTarget, "width" | "height">, resolution: GoLiveResolution): Size {
  const { width: w, height: h } = target;
  if (!(w > 0 && h > 0)) return { width: 1920, height: 1080 };
  const scale = resolution === "source"
    ? Math.min(1, Math.sqrt(SOURCE_MAX_PIXELS / (w * h)))
    : boxScale(w, h, BOXES[resolution]);
  return { width: even(w * scale), height: even(h * scale) };
}

/**
 * Frames per second the slowest of this computer's encoders keeps up at a size: each was
 * measured at its largest size, and encoding time grows with the pixels. Infinity before the
 * measurement is in (nothing is ruled out until it is).
 */
export function encoderFpsAt(caps: readonly NativeStreamCaps[] | null, size: Size): number {
  if (!caps || caps.length === 0) return Infinity;
  const pixels = size.width * size.height;
  return Math.min(...caps.map((c) => (c.maxFps * c.maxWidth * c.maxHeight) / pixels));
}

/** Whether a size fits every encoder (the stream may move between codecs). */
function encoderTakes(caps: readonly NativeStreamCaps[] | null, size: Size): boolean {
  if (!caps || caps.length === 0) return true;
  return caps.every((c) => size.width * size.height <= c.maxWidth * c.maxHeight);
}

export interface ResolutionOption {
  value: GoLiveResolution;
  size: Size;
  /** Why it can't be picked. */
  unavailable: string | null;
}

/**
 * Every resolution with the size it gives this target. The smallest box the target fits within
 * (its pixels and lines) gives its full size (1080p on a 1080p screen); a larger box would give
 * the same again, so it is left unavailable.
 */
export function resolutionOptions(target: NativeStreamTarget | null, caps: readonly NativeStreamCaps[] | null): ResolutionOption[] {
  return RESOLUTIONS.map((value, i) => {
    if (!target) return { value, size: BOXES[value === "source" ? "1080p" : value], unavailable: null };
    const size = streamSize(target, value);
    const smaller = RESOLUTIONS[i + 1];
    const fitsSmaller = smaller !== undefined && smaller !== "source"
      && target.width > 0 && target.height > 0 && boxScale(target.width, target.height, BOXES[smaller]) >= 1;
    let unavailable: string | null = null;
    if (value !== "source" && fitsSmaller) {
      unavailable = "Already the full size";
    } else if (!encoderTakes(caps, size)) {
      unavailable = "Larger than this computer's encoder takes";
    }
    return { value, size, unavailable };
  });
}

/** The frame rates a resolution offers for a target: up to its display's refresh and what the encoders keep up with. */
export function frameRateOptions(
  target: NativeStreamTarget | null,
  resolution: GoLiveResolution,
  caps: readonly NativeStreamCaps[] | null,
): number[] {
  const refresh = target?.refreshHz && target.refreshHz > 0 ? target.refreshHz : 60;
  if (resolution === "source") return [Math.min(refresh, SOURCE_MAX_FPS)];
  const size = target ? streamSize(target, resolution) : BOXES[resolution];
  const fast = encoderFpsAt(caps, size);
  const rates = BOXES[resolution].rates.filter((fps) => fps === 60 || (fps <= refresh && fps <= fast));
  return rates;
}

/** The engine's preset for a resolution and frame rate. */
export function presetFor(resolution: GoLiveResolution, fps: number): NativeStreamPreset {
  switch (resolution) {
    case "source": return "source";
    case "1440p": return fps >= 120 ? "1440p120" : "1440p60";
    case "1080p": return fps >= 120 ? "1080p120" : "1080p60";
    case "720p": return "720p60";
  }
}

/** The bitrate a stream starts at, in Mbps (docs/STREAMING.md, "Quality"; crates/flux-voice StreamPreset::bitrate). */
export function startingMbps(resolution: GoLiveResolution, fps: number, size: Size): number {
  switch (presetFor(resolution, fps)) {
    case "1440p120": return 30;
    case "1440p60": return 20;
    case "1080p120": return 18;
    case "1080p60": return 12;
    case "720p60": return 6;
    case "source": {
      const rate = size.width * size.height * fps;
      const base = 2560 * 1440 * 60;
      return Math.min(50, Math.max(6, 20 * (rate / base) ** 0.75));
    }
  }
}

/**
 * Makes a remembered choice valid for what is on screen now: a target in its tab (the one
 * picked before if it is still there), and a resolution and frame rate it can have.
 */
export function resolveChoice(
  choice: GoLiveChoice,
  targets: readonly NativeStreamTarget[],
  caps: readonly NativeStreamCaps[] | null,
): GoLiveChoice {
  const kept = targets.find((t) => t.id === choice.targetId);
  const tab = kept?.kind ?? choice.tab;
  const target = kept ?? targets.find((t) => t.kind === tab) ?? null;
  const options = resolutionOptions(target, caps);
  const wanted = RESOLUTIONS.indexOf(choice.resolution);
  // The resolution asked for, else the next smaller one that works, else the largest that does.
  const resolution = (
    options.slice(wanted).find((o) => !o.unavailable)
    ?? [...options].reverse().find((o) => !o.unavailable)
    ?? options[0]
  ).value;
  const rates = frameRateOptions(target, resolution, caps);
  const fps = rates.includes(choice.fps) ? choice.fps : (rates.filter((r) => r <= choice.fps).pop() ?? rates[0]);
  return { ...choice, tab, targetId: target?.id ?? null, resolution, fps };
}

const STORAGE_KEY = "flux-go-live";

export function loadGoLiveChoice(): GoLiveChoice {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<GoLiveChoice> | null;
    if (!saved || typeof saved !== "object") return DEFAULT_CHOICE;
    return {
      tab: saved.tab === "window" || saved.tab === "application" ? saved.tab : "display",
      targetId: typeof saved.targetId === "string" ? saved.targetId : null,
      resolution: RESOLUTIONS.includes(saved.resolution as GoLiveResolution) ? saved.resolution as GoLiveResolution : DEFAULT_CHOICE.resolution,
      fps: typeof saved.fps === "number" && saved.fps > 0 ? saved.fps : DEFAULT_CHOICE.fps,
      mode: saved.mode === "detail" ? "detail" : "motion",
      audio: saved.audio !== false,
    };
  } catch {
    return DEFAULT_CHOICE;
  }
}

export function saveGoLiveChoice(choice: GoLiveChoice): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(choice));
  } catch { /* storage unavailable: the choice lasts this session only */ }
}

/**
 * What a stream shares, as others read it before they choose to watch: a display's name, an
 * application's, or for a window its application's. Never a window's title, which can say more
 * than the sharer meant to before anyone watches.
 */
export function sharingLabel(target: Pick<NativeStreamTarget, "kind" | "name" | "appName">): string {
  if (target.kind === "window") return target.appName ?? "A window";
  return target.name;
}
