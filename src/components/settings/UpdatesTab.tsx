import { useShallow } from "zustand/react/shallow";
import { useUIStore } from "@/stores/ui.js";
import { useUpdater, type UpdateStatus } from "@/hooks/useUpdater.js";
import { Badge, Button } from "@/components/ui/index.js";
import { SettingsError, SettingsRow, SettingsSection, ToggleRow } from "./SettingsSection.js";

const STATUS_LABELS: Record<UpdateStatus, string> = {
  idle: "Not checked yet",
  checking: "Checking for updates",
  available: "Update available",
  downloading: "Downloading",
  ready: "Update ready. Restart to apply it.",
  "up-to-date": "You're up to date",
  error: "The update check failed",
};

/** What the updater exposes, so a fixture can show any state. */
export type UpdaterView = Pick<ReturnType<typeof useUpdater>, "status" | "version" | "progress" | "error" | "checkForUpdate" | "downloadAndInstall" | "relaunch">;

export function UpdatesTab() {
  const betaUpdates = useUIStore((s) => s.betaUpdates);
  return <UpdatesPage updater={useUpdater(betaUpdates)} />;
}

export function UpdatesPage({ updater }: { updater: UpdaterView }) {
  const { betaUpdates, setBetaUpdates } = useUIStore(useShallow((s) => ({
    betaUpdates: s.betaUpdates, setBetaUpdates: s.setBetaUpdates,
  })));
  const { status } = updater;
  const statusText = status === "available" && updater.version ? `Version ${updater.version} is available` : STATUS_LABELS[status];

  return (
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
            {status === "downloading" && (
              <div className="progress" role="progressbar" aria-label="Downloading the update" aria-valuemin={0} aria-valuemax={100} aria-valuenow={updater.progress}>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${updater.progress}%` }} />
                </div>
                <span className="progress-value">{updater.progress}%</span>
              </div>
            )}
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
  );
}
