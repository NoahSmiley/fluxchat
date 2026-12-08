import type { CSSProperties } from "react";
import { Download, FileArchive, FileAudio, FileCode, FileText, FileVideo, type LucideIcon } from "lucide-react";
import type { Attachment } from "@/types/shared.js";
import { getFileUrl } from "@/lib/api/index.js";
import { openExternal } from "@/lib/tauri.js";
import { IconButton } from "@/components/ui/index.js";
import { BARE_MEDIA, GALLERY, coverWidth, fit, galleryAreas, galleryCell, type Size } from "./embeds/layout.js";
import { openImage } from "./ImageViewer.js";

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(1)} GB`;
}

export function fileIcon(contentType: string, filename: string): LucideIcon {
  if (contentType.startsWith("audio/")) return FileAudio;
  if (contentType.startsWith("video/")) return FileVideo;
  if (/zip|tar|gzip|7z|rar|compressed/.test(contentType) || /\.(zip|tar|gz|7z|rar)$/i.test(filename)) return FileArchive;
  if (/json|javascript|typescript|xml|x-sh|x-python|x-rust/.test(contentType) || /\.(js|ts|tsx|json|rs|py|sh|toml|yml|yaml)$/i.test(filename)) return FileCode;
  return FileText;
}

function FileCard({ att, url, children }: { att: Attachment; url: string; children?: React.ReactNode }) {
  const Icon = fileIcon(att.contentType, att.filename);
  return (
    <div className="msg-file">
      <div className="msg-file-row">
        <span className="msg-file-icon" aria-hidden="true"><Icon /></span>
        <span className="msg-file-text">
          <a
            className="msg-file-name"
            href={url}
            download={att.filename}
            onClick={(e) => {
              e.preventDefault();
              openExternal(url);
            }}
          >
            {att.filename}
          </a>
          <span className="msg-file-size">{formatFileSize(att.size)}</span>
        </span>
        <IconButton label="Download" icon={<Download />} size="sm" onClick={() => openExternal(url)} />
      </div>
      {children}
    </div>
  );
}

const isImage = (att: Attachment) => att.contentType.startsWith("image/");

/** A gallery takes up to four photos; more make another gallery under it. */
const GALLERY_MAX = 4;
/** A search result's thumbnails. */
const THUMB = { width: 64, height: 64 } as const;

/**
 * The widths the server makes scaled copies of photos at (`?w=` on /api/files, as for embed images:
 * crates/server/src/embeds/resize.rs), up to 1280: a photo's 420 CSS pixels at 3x. Animated
 * GIFs never get smaller, so they are always asked for whole.
 */
const SCALED_WIDTHS = [64, 160, 320, 480, 640, 840, 1280] as const;
const SCALED_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/bmp"]);

/**
 * The photo's scaled copies, for `srcset`: the browser loads the smallest that is at least as wide
 * as the box (`sizes`) at this display's pixel ratio. None wider than the photo itself (the server
 * would send the file as it is). Undefined for a file the server doesn't scale.
 */
export function photoSrcSet(url: string, att: Pick<Attachment, "contentType" | "width">): string | undefined {
  if (!SCALED_TYPES.has(att.contentType)) return undefined;
  const own = att.width ?? Infinity;
  const widths: number[] = [];
  for (const w of SCALED_WIDTHS) {
    widths.push(w);
    if (w >= own) break;
  }
  return widths.map((w) => `${url}?w=${w} ${Math.min(w, own)}w`).join(", ");
}

/**
 * One photo, as a button: a click (with any modifier, or the middle button) only enlarges it. The
 * viewer's "Open original" is the way to the browser. In the list it is a copy scaled to its box
 * (`shownWidth`, CSS pixels: what `object-fit: cover` draws, crop included); its `src` stays the
 * file itself, which the viewer, Open image and Save image take.
 */
function Photo({ att, className, shownWidth, style }: { att: Attachment; className: string; shownWidth: number; style?: CSSProperties }) {
  const url = getFileUrl(att.id, att.filename);
  const srcSet = photoSrcSet(url, att);
  return (
    <button
      type="button"
      className={className}
      style={style}
      aria-label={`Open image: ${att.filename}`}
      onClick={(e) => {
        const img = e.currentTarget.querySelector("img");
        openImage({ src: url, original: url, width: att.width ?? img?.naturalWidth, height: att.height ?? img?.naturalHeight, alt: att.filename });
      }}
    >
      <img
        src={url}
        srcSet={srcSet}
        sizes={srcSet ? `${Math.ceil(shownWidth)}px` : undefined}
        alt={att.filename}
        loading="lazy"
        decoding="async"
        draggable={false}
      />
    </button>
  );
}

/** The width a photo is drawn at to cover `box`. */
const covering = (att: Attachment, box: Size) => coverWidth(att, box);

/**
 * A message's photos, laid out like link embeds' galleries: one at its own shape (up to 420 x 320,
 * its box kept from its known size before it loads), two side by side, three as one and two,
 * four as a square, in a 400 x 300 box. `compact` (search results): 64px thumbnails in a row.
 */
function Photos({ images, compact }: { images: Attachment[]; compact: boolean }) {
  if (compact) {
    return (
      <div className="msg-thumbs">
        {images.map((att) => <Photo key={att.id} att={att} className="msg-thumb" shownWidth={covering(att, THUMB)} />)}
      </div>
    );
  }
  const groups: Attachment[][] = [];
  for (let i = 0; i < images.length; i += GALLERY_MAX) groups.push(images.slice(i, i + GALLERY_MAX));
  return groups.map((group) => {
    if (group.length === 1) {
      const [att] = group;
      const size = att.width && att.height ? fit(att.width, att.height, BARE_MEDIA) : null;
      return (
        <Photo
          key={att.id}
          att={att}
          className="msg-image"
          shownWidth={size?.width ?? BARE_MEDIA.width}
          style={size ? { width: size.width, aspectRatio: `${size.width} / ${size.height}` } : undefined}
        />
      );
    }
    const areas = galleryAreas(group.length);
    return (
      <div key={group[0].id} className="msg-gallery" style={{ width: GALLERY.width, aspectRatio: `${GALLERY.width} / ${GALLERY.height}` }}>
        {group.map((att, i) => (
          <Photo
            key={att.id}
            att={att}
            className="msg-gallery-cell"
            shownWidth={covering(att, galleryCell(group.length, i))}
            style={{ gridArea: areas[i] }}
          />
        ))}
      </div>
    );
  });
}

/**
 * Photos first, as a gallery; then video inline, and audio and other files as cards with name,
 * size and download. `compact`: search results, whose photos are thumbnails.
 */
export function MessageAttachments({ attachments, compact = false }: { attachments: Attachment[]; compact?: boolean }) {
  const images = attachments.filter(isImage);
  return (
    <div className="msg-attachments">
      {images.length > 0 && <Photos images={images} compact={compact} />}
      {attachments.filter((att) => !isImage(att)).map((att) => {
        const url = getFileUrl(att.id, att.filename);

        if (att.contentType.startsWith("video/")) {
          return (
            <div key={att.id} className="msg-video">
              <video src={url} controls preload="metadata" />
            </div>
          );
        }

        if (att.contentType.startsWith("audio/")) {
          return (
            <FileCard key={att.id} att={att} url={url}>
              <audio className="msg-file-audio" src={url} controls preload="metadata" />
            </FileCard>
          );
        }

        return <FileCard key={att.id} att={att} url={url} />;
      })}
    </div>
  );
}
