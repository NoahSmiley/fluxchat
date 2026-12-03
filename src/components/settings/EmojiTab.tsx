import { useState, useEffect, useRef } from "react";
import { ImagePlus, Trash2 } from "lucide-react";
import type { CustomEmoji, ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { customEmojiUrl } from "@/lib/emoji.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Avatar, Button, IconButton, Input, Spinner, Tooltip } from "@/components/ui/index.js";
import { SettingsError, SettingsRow, SettingsSection } from "./SettingsSection.js";

const MAX_EMOJI_BYTES = 256 * 1024;
const NAME_REGEX = /^[a-zA-Z0-9_]{1,32}$/;

function UploadRow({ serverId, onUploaded }: { serverId: string; onUploaded: (emoji: CustomEmoji) => void }) {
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

  const uploadingNow = progress > 0 && progress < 100;
  return (
    <SettingsRow
      label="Add emoji"
      description="PNG, GIF or WebP, up to 256 KB. Names are 1 to 32 letters, numbers and underscores."
      alignTop
      below={(uploadingNow || error) && (
        <>
          {uploadingNow && (
            <div className="progress" role="progressbar" aria-label="Uploading" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${progress}%` }} />
              </div>
              <span className="progress-value">{progress}%</span>
            </div>
          )}
          {error && <SettingsError>{error}</SettingsError>}
        </>
      )}
    >
      <div className="settings-actions">
        <Tooltip content={preview ? "Change image" : "Choose image"} describe={false}>
          <button
            type="button"
            className="emoji-upload-drop"
            onClick={() => fileInputRef.current?.click()}
            aria-label={preview ? "Change image" : "Choose image"}
          >
            {preview ? <img src={preview} alt="" className="emoji-upload-preview" /> : <ImagePlus />}
          </button>
        </Tooltip>
        <input ref={fileInputRef} type="file" accept="image/*" hidden onChange={pickFile} />
        <Input
          className="emoji-upload-name"
          placeholder="emoji_name"
          aria-label="Emoji name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") upload(); }}
          disabled={uploading}
          spellCheck={false}
        />
        <Button variant="primary" onClick={upload} disabled={!file || !name.trim()} loading={uploading}>
          Upload
        </Button>
      </div>
    </SettingsRow>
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

  if (!emojis && !error) return <div className="settings-loading"><Spinner label="Loading emojis" /></div>;

  return (
    <>
      {error && <SettingsError>{error}</SettingsError>}

      {isAdmin && (
        <SettingsSection label="Upload">
          <UploadRow
            serverId={server.id}
            onUploaded={(emoji) => {
              setEmojis((prev) => [...(prev ?? []), emoji]);
              refreshPicker();
            }}
          />
        </SettingsSection>
      )}

      <SettingsSection label={`${emojis?.length ?? 0} ${emojis?.length === 1 ? "emoji" : "emojis"}`}>
        {!emojis?.length ? (
          <p className="settings-footnote">No custom emojis yet.</p>
        ) : (
          emojis.map((emoji) => (
            <div key={emoji.id} className="settings-row emoji-row">
              <img src={customEmojiUrl(emoji)} alt={`:${emoji.name}:`} className="emoji-row-img" />
              <span className="emoji-row-name">:{emoji.name}:</span>
              <span className="emoji-row-uploader">
                <Avatar name={emoji.uploaderUsername} src={emoji.uploaderImage} size={16} decorative />
                {emoji.uploaderUsername}
              </span>
              {isAdmin && (
                <IconButton size="sm" label={`Delete :${emoji.name}:`} icon={<Trash2 />} onClick={() => remove(emoji.id)} />
              )}
            </div>
          ))
        )}
      </SettingsSection>
    </>
  );
}
