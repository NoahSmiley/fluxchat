import { useId, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ProfileUpdate } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { Avatar, Button, Input } from "@/components/ui/index.js";
import { ImageCropModal, AVATAR_CROP, BANNER_CROP } from "@/components/modals/ImageCropModal.js";
import { SettingsError, SettingsRow, SettingsSection, useEscapeToCancel } from "./SettingsSection.js";

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** A hidden file input plus the image validation both pickers share. */
function useImagePicker(onPicked: (dataUrl: string, file: File) => void, onError: (message: string | null) => void) {
  const inputRef = useRef<HTMLInputElement>(null);
  async function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) return onError("Please select an image file");
    onError(null);
    try {
      onPicked(await readAsDataUrl(file), file);
    } catch {
      onError("Failed to read image");
    }
  }
  return { inputRef, handleChange, open: () => inputRef.current?.click() };
}

/** The username, with an inline editor: Enter saves, Escape cancels. */
function UsernameRow({ username, saving, onSave }: {
  username: string;
  saving: boolean;
  onSave: (name: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const editRef = useRef<HTMLDivElement>(null);
  const id = useId();
  useEscapeToCancel(draft !== null, editRef, () => setDraft(null));

  async function submit() {
    if (await onSave(draft ?? "")) setDraft(null);
  }

  if (draft === null) {
    return (
      <SettingsRow label="Username" description={username}>
        <Button onClick={() => setDraft(username)}>Edit</Button>
      </SettingsRow>
    );
  }
  return (
    <SettingsRow label="Username" htmlFor={id} description="2 to 32 characters">
      <div ref={editRef} className="settings-actions profile-field-edit">
        <Input
          id={id}
          className="settings-field"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
          autoFocus
          disabled={saving}
        />
        <Button variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
        <Button variant="primary" onClick={submit} loading={saving}>Save</Button>
      </div>
    </SettingsRow>
  );
}

export function ProfileTab() {
  const { user, updateProfile, logout } = useAuthStore(useShallow((s) => ({
    user: s.user, updateProfile: s.updateProfile, logout: s.logout,
  })));
  const [error, setError] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingBanner, setSavingBanner] = useState(false);
  const [avatarToCrop, setAvatarToCrop] = useState<string | null>(null);
  const [bannerToCrop, setBannerToCrop] = useState<string | null>(null);

  async function save(update: ProfileUpdate, setBusy: (busy: boolean) => void, failure: string) {
    setBusy(true);
    setError(null);
    try {
      await updateProfile(update);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : failure);
      return false;
    } finally {
      setBusy(false);
    }
  }

  // GIFs skip the cropper so their animation survives.
  const avatarPicker = useImagePicker((dataUrl, file) => {
    if (file.type === "image/gif") save({ image: dataUrl }, setSavingProfile, "Failed to upload image");
    else setAvatarToCrop(dataUrl);
  }, setError);
  const bannerPicker = useImagePicker((dataUrl) => setBannerToCrop(dataUrl), setError);

  async function saveUsername(draft: string) {
    const trimmed = draft.trim();
    if (!trimmed || trimmed === user?.username) return true;
    if (trimmed.length < 2 || trimmed.length > 32) {
      setError("Username must be 2-32 characters");
      return false;
    }
    return save({ username: trimmed }, setSavingProfile, "Failed to update username");
  }

  const username = user?.username ?? "";
  return (
    <>
      {/* How others see you: the header, with your avatar over its lower edge. */}
      <div className="profile-preview">
        <div
          className="profile-preview-banner"
          style={user?.bannerCss ? { backgroundImage: `url(${user.bannerCss})` } : undefined}
          data-empty={!user?.bannerCss || undefined}
        />
        <div className="profile-preview-identity">
          <span className="profile-preview-avatar">
            <Avatar name={username} src={user?.image} size={72} decorative />
          </span>
          <span className="profile-preview-name">{username}</span>
        </div>
      </div>

      {error && <SettingsError>{error}</SettingsError>}

      <SettingsSection label="Pictures">
        <SettingsRow label="Avatar" description="A square image. GIFs keep their animation.">
          <div className="settings-actions">
            {user?.image && (
              <Button variant="ghost" onClick={() => save({ image: null }, setSavingProfile, "Failed to remove image")} disabled={savingProfile}>
                Remove
              </Button>
            )}
            <Button onClick={avatarPicker.open} loading={savingProfile}>Upload avatar</Button>
            <input ref={avatarPicker.inputRef} type="file" accept="image/*,image/gif" hidden onChange={avatarPicker.handleChange} />
          </div>
        </SettingsRow>
        <SettingsRow label="Header" description="A wide image across the top of your profile, cropped to 3:1.">
          <div className="settings-actions">
            {user?.bannerCss && (
              <Button variant="ghost" onClick={() => save({ bannerCss: null }, setSavingBanner, "Failed to remove header")} disabled={savingBanner}>
                Remove
              </Button>
            )}
            <Button onClick={bannerPicker.open} loading={savingBanner}>Upload header</Button>
            <input ref={bannerPicker.inputRef} type="file" accept="image/*" hidden onChange={bannerPicker.handleChange} />
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection label="Account">
        <UsernameRow username={username} saving={savingProfile} onSave={saveUsername} />
        <SettingsRow label="Email" description={user?.email} />
        <SettingsRow label="Sign out" description="Sign out of Flux on this device.">
          <Button onClick={logout}>Sign out</Button>
        </SettingsRow>
      </SettingsSection>

      {avatarToCrop && (
        <ImageCropModal
          shape={AVATAR_CROP}
          imageUrl={avatarToCrop}
          onConfirm={(cropped) => {
            setAvatarToCrop(null);
            save({ image: cropped }, setSavingProfile, "Failed to upload image");
          }}
          onCancel={() => setAvatarToCrop(null)}
        />
      )}
      {bannerToCrop && (
        <ImageCropModal
          shape={BANNER_CROP}
          imageUrl={bannerToCrop}
          onConfirm={(cropped) => {
            setBannerToCrop(null);
            save({ bannerCss: cropped }, setSavingBanner, "Failed to upload header");
          }}
          onCancel={() => setBannerToCrop(null)}
        />
      )}
    </>
  );
}
