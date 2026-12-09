import { useId, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ProfileUpdate } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { Button, Input } from "@/components/ui/index.js";
import { ChangePasswordDialog } from "@/components/dm-keys/PasswordDialogs.js";
import { useChatStore } from "@/stores/chat/index.js";
import { ProfileCard } from "@/components/profile/ProfileCard.js";
import { NicknameDialog, type NicknameTarget } from "@/components/modals/NicknameDialog.js";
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

type ErrorPlace = "avatar" | "header" | "username";

/**
 * The Athion password, chosen and changed here in Flux, which never sends it anywhere. Someone
 * who joined with a code has none until they choose one (src/lib/setup-code.ts).
 */
function PasswordRow() {
  const needsPassword = useCryptoStore((s) => s.needsPassword);
  const [changing, setChanging] = useState(false);
  if (needsPassword) {
    return (
      <SettingsRow label="Password" description="Choose one to sign in to Flux, athion.me, Volumes and Prime.">
        <Button onClick={useCryptoStore.getState().openChoosePassword}>Choose a password</Button>
      </SettingsRow>
    );
  }
  return (
    <>
      <SettingsRow label="Password" description="Your Athion password, for Flux, athion.me, Volumes and Prime. It also opens your messages on a new computer.">
        <Button onClick={() => setChanging(true)}>Change password</Button>
      </SettingsRow>
      <ChangePasswordDialog open={changing} onClose={() => setChanging(false)} />
    </>
  );
}

/**
 * The username, with an inline editor: Enter saves, Escape cancels. The name itself shows in the
 * preview at the top of the page, so the row doesn't repeat it.
 */
function UsernameRow({ username, saving, error, onSave }: {
  username: string;
  saving: boolean;
  error?: string;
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
      <SettingsRow label="Username" below={error && <SettingsError>{error}</SettingsError>}>
        <Button onClick={() => setDraft(username)}>Edit</Button>
      </SettingsRow>
    );
  }
  return (
    <SettingsRow label="Username" htmlFor={id} description="2 to 32 characters" below={error && <SettingsError>{error}</SettingsError>}>
      <div ref={editRef} className="settings-actions">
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

/**
 * What the server calls you, as Discord's server profile: your nickname there (everywhere it shows
 * you), or your username. Direct messages and this page keep the username.
 */
function ServerNicknameSection() {
  const userId = useAuthStore((s) => s.user?.id);
  const { member, serverName } = useChatStore(useShallow((s) => {
    const found = s.members.find((m) => m.userId === userId);
    return { member: found, serverName: s.servers.find((sv) => sv.id === found?.serverId)?.name };
  }));
  const [renaming, setRenaming] = useState<NicknameTarget | null>(null);
  if (!member || !serverName) return null;
  return (
    <SettingsSection label="Server profile">
      <SettingsRow
        label="Nickname"
        description={member.nickname
          ? `${serverName} shows you as ${member.nickname}.`
          : `What ${serverName} calls you instead of your username.`}
      >
        <Button onClick={() => setRenaming(member)}>{member.nickname ? "Change" : "Set nickname"}</Button>
      </SettingsRow>
      <NicknameDialog target={renaming} onClose={() => setRenaming(null)} />
    </SettingsSection>
  );
}

export function ProfileTab() {
  const { user, updateProfile, logout } = useAuthStore(useShallow((s) => ({
    user: s.user, updateProfile: s.updateProfile, logout: s.logout,
  })));
  // An error shows under the row it came from.
  const [error, setError] = useState<{ where: ErrorPlace; message: string } | null>(null);
  const errorAt = (where: ErrorPlace) => (error?.where === where ? error.message : undefined);
  const reportAt = (where: ErrorPlace) => (message: string | null) => setError(message ? { where, message } : null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingBanner, setSavingBanner] = useState(false);
  const [avatarToCrop, setAvatarToCrop] = useState<string | null>(null);
  const [bannerToCrop, setBannerToCrop] = useState<string | null>(null);

  async function save(update: ProfileUpdate, setBusy: (busy: boolean) => void, failure: string, where: ErrorPlace) {
    setBusy(true);
    setError(null);
    try {
      await updateProfile(update);
      return true;
    } catch (err) {
      setError({ where, message: err instanceof Error ? err.message : failure });
      return false;
    } finally {
      setBusy(false);
    }
  }

  // GIFs skip the cropper so their animation survives.
  const avatarPicker = useImagePicker((dataUrl, file) => {
    if (file.type === "image/gif") save({ image: dataUrl }, setSavingProfile, "Failed to upload image", "avatar");
    else setAvatarToCrop(dataUrl);
  }, reportAt("avatar"));
  const bannerPicker = useImagePicker((dataUrl) => setBannerToCrop(dataUrl), reportAt("header"));

  async function saveUsername(draft: string) {
    const trimmed = draft.trim();
    if (!trimmed || trimmed === user?.username) return true;
    if (trimmed.length < 2 || trimmed.length > 32) {
      setError({ where: "username", message: "Username must be 2-32 characters" });
      return false;
    }
    return save({ username: trimmed }, setSavingProfile, "Failed to update username", "username");
  }

  const username = user?.username ?? "";
  return (
    <>
      {/* How others see you: your profile card, as it opens from your avatar (in a DM, by your username). */}
      {user && (
        <div className="profile-preview">
          <ProfileCard userId={user.id} scope="account" preview />
        </div>
      )}

      <SettingsSection label="Pictures">
        <SettingsRow label="Avatar" description="A square image. GIFs keep their animation." below={errorAt("avatar") && <SettingsError>{errorAt("avatar")}</SettingsError>}>
          <div className="settings-actions">
            {user?.image && (
              <Button variant="ghost" onClick={() => save({ image: null }, setSavingProfile, "Failed to remove image", "avatar")} disabled={savingProfile}>
                Remove
              </Button>
            )}
            <Button onClick={avatarPicker.open} loading={savingProfile}>Upload avatar</Button>
            <input ref={avatarPicker.inputRef} type="file" accept="image/*,image/gif" hidden onChange={avatarPicker.handleChange} />
          </div>
        </SettingsRow>
        <SettingsRow label="Header" description="A wide image across the top of your profile, cropped to 3:1." below={errorAt("header") && <SettingsError>{errorAt("header")}</SettingsError>}>
          <div className="settings-actions">
            {user?.bannerCss && (
              <Button variant="ghost" onClick={() => save({ bannerCss: null }, setSavingBanner, "Failed to remove header", "header")} disabled={savingBanner}>
                Remove
              </Button>
            )}
            <Button onClick={bannerPicker.open} loading={savingBanner}>Upload header</Button>
            <input ref={bannerPicker.inputRef} type="file" accept="image/*" hidden onChange={bannerPicker.handleChange} />
          </div>
        </SettingsRow>
      </SettingsSection>

      <ServerNicknameSection />

      <SettingsSection label="Account">
        <UsernameRow username={username} saving={savingProfile} error={errorAt("username")} onSave={saveUsername} />
        <SettingsRow label="Email" description={user?.email} />
        <PasswordRow />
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
            save({ image: cropped }, setSavingProfile, "Failed to upload image", "avatar");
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
            save({ bannerCss: cropped }, setSavingBanner, "Failed to upload header", "header");
          }}
          onCancel={() => setBannerToCrop(null)}
        />
      )}
    </>
  );
}
