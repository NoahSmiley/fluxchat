import { useShallow } from "zustand/react/shallow";
import { useUIStore } from "@/stores/ui.js";
import { useUpdater, type UpdateStatus } from "@/hooks/useUpdater.js";
import { openExternal } from "@/lib/tauri.js";
import { Badge, Button } from "@/components/ui/index.js";
import { SettingsError, SettingsProgress, SettingsRow, SettingsSection, ToggleRow } from "./SettingsSection.js";

/** The emoji images' license (public/twemoji.svg); Twemoji asks for credit where the app is described. */
const TWEMOJI_LICENSE = "https://creativecommons.org/licenses/by/4.0/";

const STATUS_LABELS: Record<UpdateStatus, string> = {
  idle: "Not checked yet",
  checking: "Checking for updates",
  available: "Update available",
  downloading: "Downloading",
  ready: "Update ready. Restart to apply it.",
  "up-to-date": "You're up to date",
  error: "The update check failed",
};

export function UpdatesTab() {
  const { betaUpdates, setBetaUpdates } = useUIStore(useShallow((s) => ({
    betaUpdates: s.betaUpdates, setBetaUpdates: s.setBetaUpdates,
  })));
  const updater = useUpdater(betaUpdates);
  const { status } = updater;
  const statusText = status === "available" && updater.version ? `Version ${updater.version} is available` : STATUS_LABELS[status];

  return (
    <>
      <SettingsSection label="Version">
        <SettingsRow
          label={
            <>
              Flux <span className="settings-version">{__APP_VERSION__}</span>
              {betaUpdates && <Badge>Beta channel</Badge>}
            </>
          }
          description={statusText}
          below={(status === "downloading" || updater.error) && (
            <>
              {status === "downloading" && <SettingsProgress label="Downloading the update" value={updater.progress} />}
              {updater.error && <SettingsError>{updater.error}</SettingsError>}
            </>
          )}
        >
          {(status === "idle" || status === "up-to-date" || status === "error") && (
            <Button onClick={updater.checkForUpdate}>{status === "idle" ? "Check for updates" : "Check again"}</Button>
          )}
          {status === "checking" && <Button loading>Checking</Button>}
          {status === "available" && <Button variant="primary" onClick={updater.downloadAndInstall}>Update</Button>}
          {status === "ready" && <Button variant="primary" onClick={updater.relaunch}>Restart</Button>}
        </SettingsRow>
        <ToggleRow
          label="Beta updates"
          description="Early builds, before everyone else. They may be less stable."
          checked={betaUpdates}
          onChange={setBetaUpdates}
        />
      </SettingsSection>
      <SettingsSection label="Credits">
        <SettingsRow label="Twemoji" description="Emoji graphics by Twitter and other contributors, licensed under CC-BY 4.0.">
          <Button variant="ghost" onClick={() => void openExternal(TWEMOJI_LICENSE)}>License</Button>
        </SettingsRow>
      </SettingsSection>
    </>
  );
}
