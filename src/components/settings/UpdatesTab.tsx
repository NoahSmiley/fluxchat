import { useShallow } from "zustand/react/shallow";
import { useUIStore } from "@/stores/ui.js";
import { useUpdater, type UpdateStatus } from "@/hooks/useUpdater.js";
import { SettingsCard, SettingsRow, ToggleSwitch } from "./SettingsCard.js";

const STATUS_LABELS: Record<UpdateStatus, string> = {
  idle: "Check for updates",
  checking: "Checking for updates...",
  available: "Update available",
  downloading: "Downloading...",
  ready: "Update ready — restart to apply",
  "up-to-date": "You're up to date",
  error: "Update check failed",
};

export function UpdatesTab() {
  const { betaUpdates, setBetaUpdates } = useUIStore(useShallow((s) => ({
    betaUpdates: s.betaUpdates, setBetaUpdates: s.setBetaUpdates,
  })));
  const updater = useUpdater(betaUpdates);

  const label = updater.status === "available" ? `Update available: v${updater.version}`
    : updater.status === "downloading" ? `Downloading... ${updater.progress}%`
    : STATUS_LABELS[updater.status];

  return (
    <SettingsCard title="App Version" description={`v${__APP_VERSION__}${betaUpdates ? " (Beta Channel)" : ""}`}>
      <SettingsRow label="Beta Updates" description="Receive early access builds (may be less stable)">
        <ToggleSwitch checked={betaUpdates} onChange={setBetaUpdates} />
      </SettingsRow>
      <SettingsRow label={label} description={updater.error && <span className="settings-row-error-text">{updater.error}</span>}>
        {updater.status === "idle" && <button className="btn-small" onClick={updater.checkForUpdate}>Check</button>}
        {updater.status === "up-to-date" && <button className="btn-small" onClick={updater.checkForUpdate}>Check Again</button>}
        {updater.status === "available" && <button className="btn-small" onClick={updater.downloadAndInstall}>Update</button>}
        {updater.status === "ready" && <button className="btn-small" onClick={updater.relaunch}>Restart</button>}
      </SettingsRow>
      {updater.status === "downloading" && (
        <div className="update-progress-bar">
          <div className="update-progress-fill" style={{ width: `${updater.progress}%` }} />
        </div>
      )}
    </SettingsCard>
  );
}
