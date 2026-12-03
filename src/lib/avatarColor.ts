import { seedToPattern, RING_GRADIENTS } from "./dopplerPattern.js";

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
