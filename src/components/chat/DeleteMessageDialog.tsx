import { Avatar, Button, Dialog } from "@/components/ui/index.js";
import { snippetOf } from "./renderMessage.js";
import { formatShortDateTime } from "./time.js";

export interface DeleteTarget {
  id: string;
  content: string;
  createdAt: string;
  authorName: string;
  authorImage?: string | null;
  attachmentCount: number;
}

/** Confirms a delete, showing the message so you can see it's the right one. */
export function DeleteMessageDialog({ target, onCancel, onConfirm }: {
  target: DeleteTarget | null;
  onCancel: () => void;
  onConfirm: (id: string) => void;
}) {
  const preview = target ? snippetOf(target.content, 240) : "";
  const attachments = target?.attachmentCount ?? 0;
  return (
    <Dialog
      open={!!target}
      onClose={onCancel}
      size="sm"
      title="Delete message"
      description="It will be removed for everyone. This can't be undone."
      className="confirm-delete-modal"
      footer={(
        <>
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
          <Button variant="danger" onClick={() => target && onConfirm(target.id)}>Delete</Button>
        </>
      )}
    >
      {target && (
        <div className="delete-preview">
          <Avatar name={target.authorName} src={target.authorImage} size={32} decorative />
          <div className="delete-preview-text">
            <div className="delete-preview-header">
              <span className="delete-preview-author">{target.authorName}</span>
              <time className="delete-preview-time" dateTime={target.createdAt}>{formatShortDateTime(target.createdAt)}</time>
            </div>
            {preview && <p className="delete-preview-body">{preview}</p>}
            {attachments > 0 && (
              <p className="delete-preview-meta">{attachments} {attachments === 1 ? "attachment" : "attachments"}</p>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}
