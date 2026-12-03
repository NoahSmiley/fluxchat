import { useEffect, useState } from "react";
import type { LinkPreview } from "@/types/shared.js";
import { getLinkPreview } from "@/lib/api/index.js";

const DESCRIPTION_LENGTH = 220;
const previewCache = new Map<string, LinkPreview | null>();

/** Seeds the preview for a URL so it shows without a fetch (the dev fixture). */
export function primeLinkPreview(url: string, preview: LinkPreview | null) {
  previewCache.set(url, preview);
}

/** A link preview: site, title (the link), description and a thumbnail, on a raised card. */
export function LinkEmbed({ url }: { url: string }) {
  const [preview, setPreview] = useState<LinkPreview | null | undefined>(
    previewCache.has(url) ? previewCache.get(url) : undefined,
  );

  useEffect(() => {
    if (preview !== undefined) return;
    let cancelled = false;
    getLinkPreview(url).then((data) => {
      previewCache.set(url, data);
      if (!cancelled) setPreview(data);
    });
    return () => {
      cancelled = true;
    };
  }, [url, preview]);

  if (!preview || (!preview.title && !preview.description && !preview.image)) return null;
  const description = preview.description && preview.description.length > DESCRIPTION_LENGTH
    ? `${preview.description.slice(0, DESCRIPTION_LENGTH).trimEnd()}…`
    : preview.description;

  return (
    <div className="msg-embed">
      <div className="msg-embed-text">
        {preview.domain && <span className="msg-embed-site">{preview.domain}</span>}
        {preview.title && (
          <a className="msg-embed-title" href={url} target="_blank" rel="noopener noreferrer">{preview.title}</a>
        )}
        {description && <p className="msg-embed-description">{description}</p>}
      </div>
      {preview.image && (
        <img className="msg-embed-image" src={preview.image} alt="" loading="lazy" crossOrigin="anonymous" draggable={false} />
      )}
    </div>
  );
}
