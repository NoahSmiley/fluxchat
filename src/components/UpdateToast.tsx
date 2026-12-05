import { useEffect, useState } from "react";
import { ArrowDownToLine, CircleAlert, RotateCw } from "lucide-react";
import { useUIStore } from "@/stores/ui.js";
import { useUpdater, type UpdateStatus } from "@/hooks/useUpdater.js";
import { Button, Spinner } from "@/components/ui/index.js";
import { AnimatedList } from "@/components/AnimatedList.js";
import { Toast, ToastPortal, TOAST_EXIT_MS } from "@/layouts/Toasts.js";

type ShownStatus = Extract<UpdateStatus, "available" | "downloading" | "ready" | "error">;

/** The update notice for one updater state; exported for the dev shell fixture. */
export function UpdateToastView({ status, version, progress, state, onInstall, onRelaunch, onDismiss }: {
  status: ShownStatus;
  version: string | null;
  progress: number;
  state?: "entering" | "exiting" | "idle";
  onInstall: () => void;
  onRelaunch: () => void;
  onDismiss: () => void;
}) {
  switch (status) {
    case "available":
      return (
        <Toast
          state={state}
          icon={<ArrowDownToLine />}
          title={version ? `Flux ${version} is available` : "An update is available"}
          description="Download it now; a restart finishes the update."
          actions={(
            <>
              <Button size="sm" variant="ghost" onClick={onDismiss}>Later</Button>
              <Button size="sm" variant="primary" onClick={onInstall}>Update</Button>
            </>
          )}
        />
      );
    case "downloading":
      return (
        <Toast
          state={state}
          icon={<Spinner size={16} label="Downloading" />}
          title={<>Downloading update <span className="tabular-nums">{progress}%</span></>}
        />
      );
    case "ready":
      return (
        <Toast
          state={state}
          icon={<RotateCw />}
          title="Update ready"
          description="Restart Flux to finish updating."
          actions={<Button size="sm" variant="primary" onClick={onRelaunch}>Restart</Button>}
        />
      );
    case "error":
      return (
        <Toast
          state={state}
          icon={<CircleAlert />}
          title="The update didn't install"
          description="Flux will try again next time it starts."
          actions={<Button size="sm" variant="ghost" onClick={onDismiss}>Dismiss</Button>}
        />
      );
  }
}

const isShown = (status: UpdateStatus): status is ShownStatus =>
  status === "available" || status === "downloading" || status === "ready" || status === "error";

/**
 * Checks for an update on launch and offers to install it (desktop app only; not in a dev build,
 * which has nothing to update). A check that fails says nothing (Settings, Updates shows it): the
 * error notice is only for an install you started.
 */
export function UpdateToast() {
  const betaUpdates = useUIStore((s) => s.betaUpdates);
  const { status, version, progress, checkForUpdate, downloadAndInstall, relaunch } = useUpdater(betaUpdates);
  const [dismissed, setDismissed] = useState(false);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    if (!import.meta.env.DEV) checkForUpdate();
  }, [checkForUpdate]);

  const visible = isShown(status) && (status !== "error" || installing);
  const shown = !dismissed && visible ? [{ key: "update", status }] : [];
  return (
    <ToastPortal>
      <AnimatedList
        items={shown}
        duration={TOAST_EXIT_MS}
        renderItem={(item, state) => (
          <UpdateToastView
            key={item.key}
            status={item.status}
            version={version}
            progress={progress}
            state={state}
            onInstall={() => { setInstalling(true); downloadAndInstall(); }}
            onRelaunch={relaunch}
            onDismiss={() => setDismissed(true)}
          />
        )}
      />
    </ToastPortal>
  );
}
