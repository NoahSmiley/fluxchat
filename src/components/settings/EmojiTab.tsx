import { useState, useEffect, useRef } from "react";
import { Trash2, Upload } from "lucide-react";
import type { CustomEmoji, ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { customEmojiUrl } from "@/lib/emoji.js";
import { useChatStore } from "@/stores/chat/index.js";
import { SettingsCard } from "./SettingsCard.js";

const MAX_EMOJI_BYTES = 256 * 1024;
const NAME_REGEX = /^[a-zA-Z0-9_]{1,32}$/;

function UploadForm({ serverId, onUploaded }: { serverId: string; onUploaded: (emoji: CustomEmoji) => void }) {
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  function pickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const picked = e.target.files?.[0];
    if (!picked) return;
    setError("");
    if (picked.size > MAX_EMOJI_BYTES) return setError("File must be 256 KB or smaller");
    if (!picked.type.startsWith("image/")) return setError("File must be an image");
    setFile(picked);
    setPreview(URL.createObjectURL(picked));
  }

  async function upload() {
    const trimmed = name.trim();
    if (!file || !trimmed) return;
    if (!NAME_REGEX.test(trimmed)) return setError("Name must be 1–32 characters: letters, numbers, and underscores only");

    setUploading(true);
    setError("");
    setProgress(0);
    try {
      const attachment = await api.uploadFile(file, setProgress);
      onUploaded(await api.createCustomEmoji(serverId, { name: trimmed, attachmentId: attachment.id }));
      setName("");
      setFile(null);
      setPreview(null);
      setProgress(0);
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  }

  return (
    <SettingsCard title="Upload Emoji" description="PNG, GIF, or WebP — max 256 KB. Name: letters, numbers, underscores, 1–32 chars.">
      <div className="emoji-upload-form">
        <div className="emoji-upload-drop" onClick={() => fileInputRef.current?.click()}>
          {preview ? (
            <img src={preview} alt="preview" className="emoji-upload-preview" />
          ) : (
            <>
              <Upload size={20} />
              <span>Choose image</span>
            </>
          )}
        </div>
        <input ref={fileInputRef} type="file" accept="image/*" hidden onChange={pickFile} />

        <div className="emoji-upload-fields">
          <input
            type="text"
            placeholder="emoji_name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") upload(); }}
            disabled={uploading}
          />
          {progress > 0 && progress < 100 && (
            <div className="emoji-upload-progress">
              <div className="emoji-upload-progress-bar" style={{ width: `${progress}%` }} />
            </div>
          )}
          {error && <div className="emoji-upload-error">{error}</div>}
          <button className="btn-small btn-primary" onClick={upload} disabled={!file || !name.trim() || uploading}>
            {uploading ? "Uploading..." : "Upload"}
          </button>
        </div>
      </div>
    </SettingsCard>
  );
}

export function EmojiTab({ server }: { server: ServerWithRole }) {
  const isAdmin = server.role === "admin" || server.role === "owner";
  const [emojis, setEmojis] = useState<CustomEmoji[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    api.getCustomEmojis(server.id)
      .then((list) => { if (!cancelled) setEmojis(list); })
      .catch(() => { if (!cancelled) setError("Failed to load emojis"); });
    return () => { cancelled = true; };
  }, [server.id]);

  // Keep the chat store (and so the emoji picker) in sync with edits made here.
  const refreshPicker = () => useChatStore.getState().fetchCustomEmojis(server.id).catch(() => {});

  async function remove(emojiId: string) {
    try {
      await api.deleteCustomEmoji(server.id, emojiId);
      setEmojis((prev) => prev?.filter((e) => e.id !== emojiId) ?? null);
      refreshPicker();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete emoji");
    }
  }

  if (!emojis && !error) return <div className="settings-loading">Loading...</div>;

  return (
    <>
      {error && <div className="auth-error">{error}</div>}

      {isAdmin && (
        <UploadForm
          serverId={server.id}
          onUploaded={(emoji) => {
            setEmojis((prev) => [...(prev ?? []), emoji]);
            refreshPicker();
          }}
        />
      )}

      <SettingsCard title={`Server Emojis (${emojis?.length ?? 0})`}>
        {!emojis?.length ? (
          <p className="settings-card-desc settings-card-empty">No custom emojis yet.</p>
        ) : (
          <div className="emoji-tab-list">
            {emojis.map((emoji) => (
              <div key={emoji.id} className="emoji-tab-row">
                <img src={customEmojiUrl(emoji)} alt={`:${emoji.name}:`} className="emoji-tab-img" />
                <div className="emoji-tab-info">
                  <span className="emoji-tab-name">:{emoji.name}:</span>
                  <span className="emoji-tab-uploader">
                    {emoji.uploaderImage && <img src={emoji.uploaderImage} alt={emoji.uploaderUsername} className="emoji-tab-uploader-avatar" />}
                    {emoji.uploaderUsername}
                  </span>
                </div>
                {isAdmin && (
                  <button className="btn-small btn-danger" onClick={() => remove(emoji.id)} title="Delete">
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </SettingsCard>
    </>
  );
}
