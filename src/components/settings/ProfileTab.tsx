import { useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ProfileUpdate } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { Avatar } from "@/components/ui/index.js";
import { ImageCropModal, AVATAR_CROP, BANNER_CROP } from "@/components/modals/ImageCropModal.js";
import { SettingsCard, SettingsRow } from "./SettingsCard.js";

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

export function ProfileTab() {
  const { user, updateProfile, logout } = useAuthStore(useShallow((s) => ({
    user: s.user, updateProfile: s.updateProfile, logout: s.logout,
  })));
  const [usernameDraft, setUsernameDraft] = useState<string | null>(null);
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

  async function submitUsername() {
    const trimmed = usernameDraft?.trim();
    if (!trimmed || trimmed === user?.username) return setUsernameDraft(null);
    if (trimmed.length < 2 || trimmed.length > 32) return setError("Username must be 2-32 characters");
    if (await save({ username: trimmed }, setSavingProfile, "Failed to update username")) setUsernameDraft(null);
  }

  return (
    <>
      <SettingsCard title="Avatar">
        <div className="profile-avatar-section">
          <Avatar name={user?.username ?? ""} src={user?.image} size={72} />
          <div className="profile-avatar-actions">
            <button className="btn-small btn-primary" onClick={avatarPicker.open} disabled={savingProfile}>
              Upload Photo
            </button>
            {user?.image && (
              <button className="btn-small" onClick={() => save({ image: null }, setSavingProfile, "Failed to remove image")} disabled={savingProfile}>
                Remove
              </button>
            )}
            <input ref={avatarPicker.inputRef} type="file" accept="image/*,image/gif" hidden onChange={avatarPicker.handleChange} />
          </div>
        </div>
      </SettingsCard>

      <SettingsCard title="Profile Header">
        {user?.bannerCss && <div className="banner-preview" style={{ backgroundImage: `url(${user.bannerCss})` }} />}
        <div className="profile-avatar-actions">
          <button className="btn-small btn-primary" onClick={bannerPicker.open} disabled={savingBanner}>
            Upload Header
          </button>
          {user?.bannerCss && (
            <button className="btn-small" disabled={savingBanner} onClick={() => save({ bannerCss: null }, setSavingBanner, "Failed to remove header")}>
              Remove
            </button>
          )}
          <input ref={bannerPicker.inputRef} type="file" accept="image/*" hidden onChange={bannerPicker.handleChange} />
        </div>
      </SettingsCard>

      <SettingsCard title="Username">
        {usernameDraft !== null ? (
          <div className="profile-field-edit">
            <input
              type="text"
              value={usernameDraft}
              onChange={(e) => setUsernameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitUsername();
                if (e.key === "Escape") setUsernameDraft(null);
              }}
              autoFocus
              disabled={savingProfile}
            />
            <button className="btn-small btn-primary" onClick={submitUsername} disabled={savingProfile}>Save</button>
            <button className="btn-small" onClick={() => setUsernameDraft(null)}>Cancel</button>
          </div>
        ) : (
          <SettingsRow label={user?.username}>
            <button className="btn-small" onClick={() => setUsernameDraft(user?.username ?? "")}>Edit</button>
          </SettingsRow>
        )}
      </SettingsCard>

      <SettingsCard title="Email">
        <SettingsRow label={user?.email} />
      </SettingsCard>

      {error && <div className="profile-error">{error}</div>}

      <SettingsCard>
        <SettingsRow label="Sign Out" description="Sign out of your account">
          <button className="btn-small btn-danger" onClick={logout}>Sign Out</button>
        </SettingsRow>
      </SettingsCard>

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
