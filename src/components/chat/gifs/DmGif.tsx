import { useState } from "react";
import type { Embed } from "@/types/shared.js";
import { getLinkPreview } from "@/lib/api/index.js";
import { sentInDm } from "@/stores/gifs.js";
import { Button } from "@/components/ui/index.js";
import { EmbedVideo } from "../embeds/EmbedMedia.js";
import { BARE_MEDIA, fit } from "../embeds/layout.js";
import { gifSrc } from "./media.js";
import "./gifs.css";

/** "hello-hi-662" as "Hello hi": a GIF's title, read from its link alone. */
export function titleFromLink(url: string, prefix: string): string {
  let slug = url.slice(prefix.length).split(/[?#]/)[0].replace(/\/+$/, "");
  try {
    slug = decodeURIComponent(slug);
  } catch {
    // Not percent-encoded as it should be: read as it is.
  }
  const words = slug.replace(/-\d+$/, "").replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "GIF";
}

/**
 * A GIF in a DM (docs/E2EE.md, "Links and search"): the server mustn't learn which GIF a DM
 * holds. The app that sent it shows the animation its picker already loaded. Anyone else sees a
 * quiet tile, the title read from the link, and nothing loads until they choose Show; then the
 * server is asked for that one link, as a DM's players load only on Play.
 */
export function DmGif({ url, prefix }: { url: string; prefix: string }) {
  const [shown, setShown] = useState<Embed | null | "loading" | "failed">(null);
  const sent = sentInDm.get(url);
  const title = titleFromLink(url, prefix);

  if (sent) {
    // The very address the picker loaded it from, so it comes from the browser's cache.
    const size = fit(sent.preview.width, sent.preview.height, BARE_MEDIA);
    return (
      <span className="embed-media embed-bare embed-gifv" style={{ width: size.width, aspectRatio: `${size.width} / ${size.height}` }}>
        <img src={gifSrc(sent.preview)} width={size.width} height={size.height} alt={sent.title || title} draggable={false} />
        <span className="embed-gifv-mark" aria-hidden="true">GIF</span>
      </span>
    );
  }
  if (shown && typeof shown === "object" && shown.kind === "gifv" && shown.video) {
    const size = fit(shown.video.width, shown.video.height, BARE_MEDIA, { width: 16, height: 9 });
    return <EmbedVideo className="embed-bare" media={shown.video} size={size} gif label={shown.title ?? title} />;
  }

  async function show() {
    setShown("loading");
    const embed = await getLinkPreview(url);
    setShown(embed?.kind === "gifv" && embed.video ? embed : "failed");
  }

  return (
    <div className="dm-gif" role="group" aria-label={`GIF: ${title}`}>
      <span className="dm-gif-mark" aria-hidden="true">GIF</span>
      <span className="dm-gif-title truncate">{shown === "failed" ? "GIF unavailable" : title}</span>
      {shown !== "failed" && (
        <Button size="sm" variant="secondary" loading={shown === "loading"} onClick={() => void show()}>Show</Button>
      )}
    </div>
  );
}
