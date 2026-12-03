import { AtSign, X } from "lucide-react";
import type { Attachment } from "@/types/shared.js";
import { IconButton } from "@/components/ui/index.js";
import { attachmentUrl, fileIcon, formatFileSize } from "./MessageAttachments.js";
import { snippetOf } from "./renderMessage.js";

/** Above the field while replying: whom to, what, whether to ping them, and a way out. */
export function ReplyBar({ author, content, ping, onPingChange, onCancel }: {
  author: string;
  content: string;
  ping: boolean;
  onPingChange: (ping: boolean) => void;
  onCancel: () => void;
}) {
  return (
    <div className="composer-bar composer-reply">
      <span className="composer-bar-text">
        Replying to <strong>{author}</strong>
        <span className="composer-reply-snippet">{snippetOf(content, 80)}</span>
      </span>
      <IconButton
        label={ping ? `Mentioning ${author}` : `Not mentioning ${author}`}
        icon={<AtSign />}
        size="sm"
        pressed={ping}
        onClick={() => onPingChange(!ping)}
      />
      <IconButton label="Cancel reply" shortcut="Escape" icon={<X />} size="sm" onClick={onCancel} />
    </div>
  );
}

/** Files attached to the next message, and the ones still uploading. */
export function UploadChips({ attachments, progress, onRemove }: {
  attachments: Attachment[];
  /** Upload progress (0-100) by file name, for files not attached yet. */
  progress: Record<string, number>;
  onRemove: (id: string) => void;
}) {
  const uploading = Object.entries(progress).filter(([name]) => !attachments.some((a) => a.filename === name));
  if (attachments.length === 0 && uploading.length === 0) return null;

  return (
    <div className="composer-uploads pending-attachments">
      {attachments.map((att) => {
        const Icon = fileIcon(att.contentType, att.filename);
        return (
          <div key={att.id} className="upload-chip pending-attachment">
            {att.contentType.startsWith("image/")
              ? <img className="upload-chip-thumb" src={attachmentUrl(att)} alt="" draggable={false} />
              : <span className="upload-chip-icon" aria-hidden="true"><Icon /></span>}
            <span className="upload-chip-text">
              <span className="upload-chip-name">{att.filename}</span>
              <span className="upload-chip-meta">{formatFileSize(att.size)}</span>
            </span>
            <IconButton label={`Remove ${att.filename}`} icon={<X />} size="sm" onClick={() => onRemove(att.id)} />
          </div>
        );
      })}
      {uploading.map(([name, pct]) => {
        const Icon = fileIcon("", name);
        return (
        <div key={name} className="upload-chip" data-uploading="">
          <span className="upload-chip-icon" aria-hidden="true"><Icon /></span>
          <span className="upload-chip-text">
            <span className="upload-chip-name">{name}</span>
            <span className="upload-chip-meta tabular-nums">Uploading {Math.round(pct)}%</span>
          </span>
          <span
            className="upload-chip-progress"
            role="progressbar"
            aria-label={`Uploading ${name}`}
            aria-valuenow={Math.round(pct)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span style={{ width: `${pct}%` }} />
          </span>
        </div>
        );
      })}
    </div>
  );
}

/** "noah is typing", with the dots: the one continuous motion chat allows besides speaking. */
export function TypingLine({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  const text = names.length === 1
    ? <><strong>{names[0]}</strong> is typing</>
    : names.length === 2
      ? <><strong>{names[0]}</strong> and <strong>{names[1]}</strong> are typing</>
      : names.length === 3
        ? <><strong>{names[0]}</strong>, <strong>{names[1]}</strong> and <strong>{names[2]}</strong> are typing</>
        : <>Several people are typing</>;
  return (
    <span className="typing-indicator">
      <span className="typing-dots" aria-hidden="true"><span /><span /><span /></span>
      <span className="typing-text">{text}</span>
    </span>
  );
}
