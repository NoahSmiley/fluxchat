import { useEffect, useState } from "react";
import { ArrowDownToLine, CircleAlert, RotateCw } from "lucide-react";
import { useUIStore } from "@/stores/ui.js";
import { useUpdater, type UpdateStatus } from "@/hooks/useUpdater.js";
import { Button, RollingCount, Spinner } from "@/components/ui/index.js";
import { AnimatedList } from "@/components/AnimatedList.js";
import { Toast, ToastPortal, TOAST_EXIT_MS } from "@/layouts/Toasts.js";

type ShownStatus = Extract<UpdateStatus, "available" | "downloading" | "ready" | "error">;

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
  const dismiss = (label: string) => <Button size="sm" variant="ghost" onClick={() => setDismissed(true)}>{label}</Button>;
  // The notice for each state the updater shows.
  const toast = (shownStatus: ShownStatus) => ({
    available: {
      icon: <ArrowDownToLine />,
      title: version ? `Flux ${version} is available` : "An update is available",
      description: "Download it now; a restart finishes the update.",
      actions: <>{dismiss("Later")}<Button size="sm" variant="primary" onClick={() => { setInstalling(true); downloadAndInstall(); }}>Update</Button></>,
    },
    downloading: { icon: <Spinner size={16} label="Downloading" />, title: <>Downloading update <RollingCount className="tabular-nums" value={progress} format={(n) => `${n}%`} /></> },
    ready: {
      icon: <RotateCw />,
      title: "Update ready",
      description: "Restart Flux to finish updating.",
      actions: <Button size="sm" variant="primary" onClick={relaunch}>Restart</Button>,
    },
    error: { icon: <CircleAlert />, title: "The update didn't install", description: "Flux will try again next time it starts.", actions: dismiss("Dismiss") },
  }[shownStatus]);
  return (
    <ToastPortal>
      <AnimatedList
        items={shown}
        duration={TOAST_EXIT_MS}
        renderItem={(item, state) => <Toast key={item.key} state={state} step={item.status} {...toast(item.status)} />}
      />
    </ToastPortal>
  );
}
