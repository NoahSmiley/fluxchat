import { storedProfileImageUrl } from "./profileImages.js";

/** Headers from before the server kept them as files are base64 image data URLs. */
const INLINE_BANNER = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/;

/**
 * Where to load a user's uploaded header from, or undefined when they have none. Only the server's
 * own header files and image data URLs are taken: anything else in the field is untrusted CSS (or
 * someone else's address) and shows no header.
 */
export function bannerUrl(bannerCss: string | null | undefined): string | undefined {
  return storedProfileImageUrl(bannerCss) ?? (bannerCss && INLINE_BANNER.test(bannerCss) ? bannerCss : undefined);
}

/** The CSS background for a user's uploaded header, or undefined when they have none. */
export function bannerBackground(bannerCss: string | null | undefined): string | undefined {
  const url = bannerUrl(bannerCss);
  return url && `url("${url}") center/cover no-repeat`;
}
