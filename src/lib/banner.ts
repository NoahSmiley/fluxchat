/** Headers uploaded in Settings are stored as base64 image data URLs. Anything else is untrusted CSS. */
const UPLOADED_BANNER = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/;

/** The CSS background for a user's uploaded header, or undefined when they have none. */
export function bannerBackground(bannerCss: string | null | undefined): string | undefined {
  return bannerCss && UPLOADED_BANNER.test(bannerCss) ? `url("${bannerCss}") center/cover no-repeat` : undefined;
}
