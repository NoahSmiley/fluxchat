import type { CSSProperties } from "react";
import { seedToPattern, RING_GRADIENTS, type DopplerType } from "./dopplerPattern.js";

const AVATAR_COLORS = [
  "#e06c75",
  "#e5c07b",
  "#98c379",
  "#56b6c2",
  "#61afef",
  "#c678dd",
  "#d19a66",
  "#be5046",
  "#7ec8e3",
  "#c3e88d",
];

/** A stable color per name, for avatars without an image. */
export function avatarColor(name: string | null | undefined): string {
  if (!name) return AVATAR_COLORS[0];
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

const dopplerType = (style: string | null | undefined): DopplerType =>
  style === "gamma_doppler" ? "gamma_doppler" : "doppler";

/**
 * Class names for an avatar ring. With the "default" style the ring follows the
 * member: chroma for the server owner, "active" while they have an activity.
 */
export function ringClass(
  ringStyle: string | undefined,
  ringSpin: boolean | undefined,
  role?: string,
  hasActivity?: boolean,
  ringPatternSeed?: number | null,
): string {
  const style = ringStyle ?? "default";
  const classes: string[] = [];

  if (ringPatternSeed != null) {
    classes.push("ring-style-doppler");
    if (seedToPattern(ringPatternSeed, dopplerType(style)).isRare) classes.push("ring-rare-glow");
  } else if (style === "default") {
    if (role === "owner") classes.push("chroma");
    else if (hasActivity) classes.push("active");
  } else {
    classes.push(`ring-style-${style}`);
  }
  if (ringSpin) classes.push("ring-spin-active");

  return classes.join(" ");
}

/** The CSS variables for a Doppler ring's gradient, and its glow when the pattern is rare. */
export function ringGradientStyle(ringPatternSeed: number | null | undefined, ringStyle?: string): CSSProperties | undefined {
  if (ringPatternSeed == null) return undefined;
  const pattern = seedToPattern(ringPatternSeed, dopplerType(ringStyle));
  return pattern.glowColor
    ? { "--ring-doppler-bg": pattern.background, "--ring-glow": pattern.glowColor }
    : { "--ring-doppler-bg": pattern.background };
}

const BANNER_GRADIENTS: Record<string, string> = {
  sunset: "linear-gradient(135deg, #ff6b35, #f7c59f, #efefd0)",
  aurora: "linear-gradient(135deg, #00c9ff, #92fe9d, #f0f, #00c9ff)",
  cityscape: "linear-gradient(to bottom, #0f0c29, #302b63, #24243e)",
  space: "linear-gradient(135deg, #000428, #004e92)",
};

const BANNER_IMAGES: Record<string, string> = {
  wyrm_manuscript: "/banners/wyrm_manuscript.jpg",
};

/** Headers uploaded in Settings are stored as base64 image data URLs. Anything else is untrusted CSS. */
const UPLOADED_BANNER = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/;

/** The CSS background for a user's banner, or undefined when they have none. */
export function bannerBackground(
  bannerCss: string | null | undefined,
  bannerPatternSeed: number | null | undefined,
): string | undefined {
  if (!bannerCss) return undefined;
  if (UPLOADED_BANNER.test(bannerCss)) return `url("${bannerCss}") center/cover no-repeat`;
  if (bannerCss === "doppler" || bannerCss === "gamma_doppler") {
    return bannerPatternSeed != null
      ? seedToPattern(bannerPatternSeed, bannerCss).background
      : RING_GRADIENTS[bannerCss];
  }
  if (BANNER_IMAGES[bannerCss]) return `url(${BANNER_IMAGES[bannerCss]}) center/cover no-repeat`;
  return BANNER_GRADIENTS[bannerCss];
}
