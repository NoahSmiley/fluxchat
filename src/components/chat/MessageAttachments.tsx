import { Download, FileArchive, FileAudio, FileCode, FileText, FileVideo, type LucideIcon } from "lucide-react";
import type { Attachment } from "@/types/shared.js";
import { getFileUrl } from "@/lib/api/index.js";
import { IconButton } from "@/components/ui/index.js";
import { openImage } from "./ImageViewer.js";

/** Stand-in files for the dev fixture (/__chat); real attachments resolve on the server. */
export const fixtureFileUrls = new Map<string, string>();

export function attachmentUrl(att: Pick<Attachment, "id" | "filename">): string {
  return fixtureFileUrls.get(att.id) ?? getFileUrl(att.id, att.filename);
}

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

async function openFile(url: string) {
  try {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(url);
  } catch {
    window.open(url, "_blank", "noopener");
  }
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
              openFile(url);
            }}
          >
            {att.filename}
          </a>
          <span className="msg-file-size">{formatFileSize(att.size)}</span>
        </span>
        <IconButton label="Download" icon={<Download />} size="sm" onClick={() => openFile(url)} />
      </div>
      {children}
    </div>
  );
}

/** Images and video inline; audio and other files as cards with name, size and download. */
export function MessageAttachments({ attachments }: { attachments: Attachment[] }) {
  if (!attachments.length) return null;

  return (
    <div className="msg-attachments">
      {attachments.map((att) => {
        const url = attachmentUrl(att);

        if (att.contentType.startsWith("image/")) {
          return (
            // A button, not a link: a click (with any modifier, or the middle button) only
            // enlarges the photo. The viewer's "Open original" is the way to the browser.
            <button
              key={att.id}
              type="button"
              className="msg-image"
              aria-label={`Open image: ${att.filename}`}
              onClick={(e) => {
                const img = e.currentTarget.querySelector("img");
                openImage({ src: url, original: url, width: img?.naturalWidth, height: img?.naturalHeight, alt: att.filename });
              }}
            >
              <img src={url} alt={att.filename} loading="lazy" draggable={false} />
            </button>
          );
        }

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
