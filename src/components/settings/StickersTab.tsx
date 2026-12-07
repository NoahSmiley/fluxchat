import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { ImagePlus, Pencil, Trash2 } from "lucide-react";
import type { ServerWithRole, Sticker } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { stickerUrl, useStickerStore } from "@/stores/stickers.js";
import { Avatar, Button, Dialog, IconButton, Input, Spinner, Tooltip } from "@/components/ui/index.js";
import { SettingsError, SettingsProgress, SettingsRow, SettingsSection, useEscapeToCancel } from "./SettingsSection.js";
import "./styles/settings-stickers.css";

const MAX_BYTES = 512 * 1024;
const MAX_SIDE = 1024;
const NAME = /^[\p{L}\p{N} _-]{1,30}$/u;
const NAME_RULE = "Sticker names are 1 to 30 letters, numbers, spaces, - and _";

/** A name as the server keeps it: trimmed, runs of spaces made one. */
const cleanName = (raw: string) => raw.split(" ").filter(Boolean).join(" ");

/** PNG (APNG too), GIF or WebP, from the file's first bytes; the server checks again. */
async function isStickerImage(file: File): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const ascii = (from: number, to: number) => String.fromCharCode(...head.slice(from, to));
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, i) => head[i] === byte);
  const gif = ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a";
  const webp = ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
  return png || gif || webp;
}

function UploadRow({ serverId }: { serverId: string }) {
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  function clearFile() {
    setFile(null);
    setPreview(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  async function pickFile(e: ChangeEvent<HTMLInputElement>) {
    const picked = e.target.files?.[0];
    if (!picked) return;
    setError("");
    if (picked.size > MAX_BYTES) {
      clearFile();
      return setError("Stickers are 512 KB or smaller");
    }
    if (!(await isStickerImage(picked))) {
      clearFile();
      return setError("Stickers are PNG, APNG, GIF or WebP images");
    }
    setFile(picked);
    setPreview(URL.createObjectURL(picked));
    // The file's name, when it makes a good sticker name.
    const suggested = cleanName(picked.name.replace(/\.[^.]*$/, "").replace(/[^\p{L}\p{N} _-]+/gu, " ")).slice(0, 30).trim();
    if (!name.trim() && NAME.test(suggested)) setName(suggested);
  }

  async function upload() {
    const trimmed = cleanName(name);
    if (!file || !trimmed) return;
    if (!NAME.test(trimmed)) return setError(NAME_RULE);

    setUploading(true);
    setError("");
    setProgress(0);
    try {
      const attachment = await api.uploadFile(file, setProgress);
      await api.createSticker(serverId, { name: trimmed, attachmentId: attachment.id });
      // The server tells every app (this one too) to load the set again.
      setName("");
      clearFile();
      setProgress(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  }

  const uploadingNow = progress > 0 && progress < 100;
  return (
    <SettingsRow
      label="Add sticker"
      description="PNG, APNG, GIF or WebP, up to 512 KB and 1024 pixels on a side. Names are 1 to 30 letters, numbers, spaces, - and _."
      alignTop
      below={(uploadingNow || error) && (
        <>
          {uploadingNow && <SettingsProgress label="Uploading" value={Math.round(progress)} />}
          {error && <SettingsError>{error}</SettingsError>}
        </>
      )}
    >
      <div className="settings-actions">
        <Tooltip content={preview ? "Change image" : "Choose image"} describe={false}>
          <button
            type="button"
            className="emoji-upload-drop sticker-upload-drop"
            onClick={() => fileInputRef.current?.click()}
            aria-label={preview ? "Change image" : "Choose image"}
          >
            {preview ? (
              <img
                src={preview}
                alt=""
                className="emoji-upload-preview"
                onLoad={(e) => {
                  const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                  if (w > MAX_SIDE || h > MAX_SIDE) {
                    clearFile();
                    setError("Stickers are at most 1024 pixels on a side");
                  }
                }}
              />
            ) : <ImagePlus />}
          </button>
        </Tooltip>
        <input ref={fileInputRef} type="file" accept="image/png,image/apng,image/gif,image/webp" hidden onChange={pickFile} />
        <Input
          className="emoji-upload-name"
          placeholder="Sticker name"
          aria-label="Sticker name"
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void upload(); }}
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

/** A sticker of the set: its image, name and uploader; for admins, Rename and Delete on hover. */
function StickerTile({ sticker, canEdit, onDelete }: { sticker: Sticker; canEdit: boolean; onDelete: (sticker: Sticker) => void }) {
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(sticker.name);
  const [error, setError] = useState("");
  const fieldRef = useRef<HTMLDivElement>(null);
  /** Saved, saving or cancelled: the field's blur as it closes starts nothing more. */
  const settled = useRef(false);
  const close = () => {
    settled.current = true;
    setRenaming(false);
    setError("");
  };
  useEscapeToCancel(renaming, fieldRef, close);

  /** Enter, or leaving the field: the new name, if it is one. */
  async function save() {
    if (settled.current) return;
    const name = cleanName(draft);
    if (name === sticker.name) return close();
    if (!NAME.test(name)) return setError(NAME_RULE);
    settled.current = true;
    try {
      await api.renameSticker(sticker.serverId, sticker.id, name);
      close();
    } catch (err) {
      settled.current = false;
      setError(err instanceof Error ? err.message : "Couldn't rename it");
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") void save();
  }

  return (
    <li className="sticker-tile" data-renaming={renaming || undefined}>
      <span className="sticker-tile-image">
        <img src={stickerUrl(sticker)} alt="" draggable={false} />
      </span>
      {renaming ? (
        <div ref={fieldRef} className="sticker-tile-rename">
          <Input
            size="sm"
            aria-label={`New name for ${sticker.name}`}
            value={draft}
            maxLength={60}
            autoFocus
            invalid={!!error}
            spellCheck={false}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            onBlur={() => void save()}
          />
          {error && <SettingsError>{error}</SettingsError>}
        </div>
      ) : (
        <span className="sticker-tile-name truncate" title={sticker.name}>{sticker.name}</span>
      )}
      <span className="sticker-tile-uploader">
        <Avatar name={sticker.uploaderUsername} src={sticker.uploaderImage} size={16} decorative />
        <span className="truncate">{sticker.uploaderUsername}</span>
      </span>
      {canEdit && !renaming && (
        <span className="sticker-tile-actions">
          <IconButton
            size="sm"
            label={`Rename ${sticker.name}`}
            icon={<Pencil />}
            onClick={() => {
              settled.current = false;
              setDraft(sticker.name);
              setError("");
              setRenaming(true);
            }}
          />
          <IconButton size="sm" label={`Delete ${sticker.name}`} icon={<Trash2 />} onClick={() => onDelete(sticker)} />
        </span>
      )}
    </li>
  );
}

/**
 * Settings, the server's Stickers: admins upload, rename and delete; everyone sees the set. Built
 * like Emojis. The set comes from the sticker store, which the server keeps current.
 */
export function StickersTab({ server }: { server: ServerWithRole }) {
  const isAdmin = server.role === "admin" || server.role === "owner";
  const stickers = useStickerStore((s) => s.sets[server.id]);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState<Sticker | null>(null);

  useEffect(() => {
    useStickerStore.getState().load(server.id).catch(() => setError("Couldn't load stickers"));
  }, [server.id]);

  async function remove(sticker: Sticker) {
    setDeleting(null);
    try {
      await api.deleteSticker(server.id, sticker.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't delete it");
    }
  }

  if (!stickers && !error) return <div className="settings-loading"><Spinner label="Loading stickers" /></div>;

  return (
    <>
      {error && <SettingsError>{error}</SettingsError>}

      {isAdmin && (
        <SettingsSection label="Upload">
          <UploadRow serverId={server.id} />
        </SettingsSection>
      )}

      <SettingsSection label={`${stickers?.length ?? 0} ${stickers?.length === 1 ? "sticker" : "stickers"}`}>
        {!stickers?.length ? (
          <p className="settings-footnote">No stickers yet.</p>
        ) : (
          <ul className="sticker-tiles">
            {stickers.map((sticker) => (
              <StickerTile key={sticker.id} sticker={sticker} canEdit={isAdmin} onDelete={setDeleting} />
            ))}
          </ul>
        )}
      </SettingsSection>

      <Dialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        size="sm"
        title="Delete sticker"
        description={deleting ? `${deleting.name} leaves the server's stickers. Messages that sent it will say Sticker.` : undefined}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => deleting && void remove(deleting)}>Delete</Button>
          </>
        )}
      />
    </>
  );
}
