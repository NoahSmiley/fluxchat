import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useUIStore } from "@/stores/ui.js";
import { useUpdater } from "@/hooks/useUpdater.js";

/** Checks for an update on launch and offers to install it. */
export function UpdateToast() {
  const betaUpdates = useUIStore((s) => s.betaUpdates);
  const { status, version, progress, checkForUpdate, downloadAndInstall, relaunch } = useUpdater(betaUpdates);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    checkForUpdate();
  }, [checkForUpdate]);

  if (dismissed || status === "idle" || status === "checking" || status === "up-to-date") return null;

  return (
    <div className="update-toast">
      <div className="update-toast-info">
        <span className="update-toast-title">
          {status === "available" && `Update v${version} available`}
          {status === "downloading" && `Downloading update... ${progress}%`}
          {status === "ready" && "Update ready"}
          {status === "error" && "Update failed"}
        </span>
        <span className="update-toast-desc">
          {status === "available" && "A new version of Flux is ready to install."}
          {status === "ready" && "Restart to apply the update."}
        </span>
      </div>
      <div className="update-toast-actions">
        {status === "available" && <button className="update-toast-btn primary" onClick={downloadAndInstall}>Update</button>}
        {status === "ready" && <button className="update-toast-btn primary" onClick={relaunch}>Restart</button>}
      </div>
      {(status === "available" || status === "error") && (
        <button className="update-toast-dismiss" onClick={() => setDismissed(true)}>
          <X size={14} />
        </button>
      )}
    </div>
  );
}
