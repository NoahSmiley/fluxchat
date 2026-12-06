import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { AppWindow, LayoutGrid, Monitor, Radio, ShieldAlert } from "lucide-react";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import {
  frameRateOptions, resolutionOptions, startingMbps, streamSize,
  type GoLiveChoice, type GoLiveTab,
} from "@/stores/voice/go-live.js";
import type { NativeStreamMode, NativeStreamTarget } from "@/stores/voice/native.js";
import { useScrollMore } from "@/hooks/useScrollMore.js";
import { Button, Dialog, SegmentedControl, Spinner, Toggle, isMac, type SegmentOption } from "@/components/ui/index.js";

/** How often the picker's pictures are retaken while it is open. */
const THUMBNAILS_EVERY_MS = 3000;

const TABS: SegmentOption<GoLiveTab>[] = [
  { value: "display", label: "Screens", icon: <Monitor /> },
  { value: "window", label: "Windows", icon: <AppWindow /> },
  { value: "application", label: "Applications", icon: <LayoutGrid /> },
];

const MODES: SegmentOption<NativeStreamMode>[] = [
  { value: "motion", label: "Motion" },
  { value: "detail", label: "Detail" },
];

const MODE_TEXT: Record<NativeStreamMode, string> = {
  motion: "For games and video. Movement stays smooth: when the connection is tight, the picture gets softer before it gets choppy.",
  detail: "For code, documents and slides. Text stays sharp: when the connection is tight, the frame rate drops before the picture softens.",
};

const KIND_ICON: Record<GoLiveTab, typeof Monitor> = { display: Monitor, window: AppWindow, application: LayoutGrid };

function targetMeta(target: NativeStreamTarget): string {
  switch (target.kind) {
    case "display": return `${target.width} × ${target.height} · ${target.refreshHz} Hz`;
    case "window": return target.appName ?? `${target.width} × ${target.height}`;
    case "application": return "Every window";
  }
}

function TargetCard({ target, thumbnail, selected, onSelect, onConfirm }: {
  target: NativeStreamTarget;
  thumbnail: string | undefined;
  selected: boolean;
  onSelect: () => void;
  onConfirm: () => void;
}) {
  const Icon = KIND_ICON[target.kind];
  return (
    <button
      type="button"
      className="golive-target"
      aria-pressed={selected}
      onClick={onSelect}
      onDoubleClick={onConfirm}
      title={target.name}
    >
      <span className="golive-thumb">
        {thumbnail ? <img src={thumbnail} alt="" draggable={false} /> : <Icon aria-hidden="true" />}
      </span>
      <span className="golive-target-name">{target.name}</span>
      <span className="golive-target-meta">{targetMeta(target)}</span>
    </button>
  );
}

/** What Screen Recording permission is and how to give it, in place of the targets. */
function PermissionHelp({ onOpenSettings, onRetry }: { onOpenSettings: () => void; onRetry: () => void }) {
  return (
    <div className="golive-permission" role="alert">
      <ShieldAlert className="golive-permission-icon" aria-hidden="true" />
      <div className="golive-permission-text">
        <h3 className="golive-permission-title">Flux can't see your screen yet</h3>
        {isMac ? (
          <ol className="golive-permission-steps">
            <li>Open System Settings and go to Privacy & Security, then Screen & System Audio Recording.</li>
            <li>Turn on Flux.</li>
            <li>Quit Flux and open it again. macOS applies the change after a restart.</li>
          </ol>
        ) : (
          <p>Screen capture is turned off for apps on this computer. Allow it in your privacy settings, then try again.</p>
        )}
        <div className="golive-permission-actions">
          {isMac && <Button variant="primary" size="sm" onClick={onOpenSettings}>Open System Settings</Button>}
          <Button variant={isMac ? "ghost" : "secondary"} size="sm" onClick={onRetry}>Try again</Button>
        </div>
      </div>
    </div>
  );
}

/** The targets, in a grid that scrolls when there are many; its foot fades while more lie below. */
function TargetGrid({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useScrollMore(ref);
  return <div ref={ref} className="golive-targets" role="group" aria-label="Targets">{children}</div>;
}

function SettingRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="golive-row">
      <div className="golive-row-text">
        <span className="golive-row-label">{label}</span>
        {hint && <span className="golive-row-hint">{hint}</span>}
      </div>
      <div className="golive-row-control">{children}</div>
    </div>
  );
}

/** The summary under the choices: "2560 × 1440 at 60 fps, starting at 20 Mbps". */
function summaryOf(target: NativeStreamTarget | undefined, choice: GoLiveChoice): string | null {
  if (!target) return null;
  const size = streamSize(target, choice.resolution);
  const fps = choice.resolution === "source" ? Math.min(target.refreshHz || 60, 144) : choice.fps;
  const mbps = startingMbps(choice.resolution, fps, size);
  return `${size.width} × ${size.height} at ${fps} fps, starting at ${Math.round(mbps)} Mbps`;
}

/**
 * Go Live: pick a screen, window or application (with live-ish pictures of each), then the
 * resolution, frame rate, Motion or Detail, and sound. Remembers the last choices.
 */
export function GoLiveDialog() {
  const s = useGoLiveStore(useShallow((st) => ({
    open: st.pickerOpen,
    choice: st.choice,
    targets: st.targets,
    targetsError: st.targetsError,
    permissionDenied: st.permissionDenied,
    thumbnails: st.thumbnails,
    caps: st.caps,
    starting: st.starting,
    startError: st.startError,
    closePicker: st.closePicker,
    setChoice: st.setChoice,
    refreshTargets: st.refreshTargets,
    refreshThumbnails: st.refreshThumbnails,
    goLive: st.goLive,
    openPermissionSettings: st.openPermissionSettings,
  })));
  const { choice, targets, caps } = s;
  const goLiveRef = useRef<HTMLButtonElement>(null);
  const inTab = useMemo(() => (targets ?? []).filter((t) => t.kind === choice.tab), [targets, choice.tab]);
  const target = targets?.find((t) => t.id === choice.targetId);
  const resolutions = resolutionOptions(target ?? null, caps);
  const rates = frameRateOptions(target ?? null, choice.resolution, caps);
  const tabIds = inTab.map((t) => t.id).join("\n");

  // Pictures of the open tab's targets, retaken every few seconds while the picker is open.
  const { open, refreshThumbnails, permissionDenied } = s;
  useEffect(() => {
    if (!open || permissionDenied || !tabIds) return;
    const ids = tabIds.split("\n");
    void refreshThumbnails(ids);
    const timer = setInterval(() => void refreshThumbnails(ids), THUMBNAILS_EVERY_MS);
    return () => clearInterval(timer);
  }, [open, permissionDenied, tabIds, refreshThumbnails]);

  const pick = (patch: Partial<GoLiveChoice>) => s.setChoice({ ...choice, ...patch });
  const pickTab = (tab: GoLiveTab) => {
    const first = (targets ?? []).find((t) => t.kind === tab);
    pick({ tab, targetId: first?.id ?? null });
  };
  const summary = summaryOf(target, choice);
  const canStart = !!target && !s.permissionDenied && !s.starting;

  return (
    <Dialog
      open={s.open}
      onClose={s.closePicker}
      title="Go live"
      description="Everyone in the call can watch. Like the call, the stream is end-to-end encrypted."
      size="lg"
      className="golive"
      // Enter goes live with what is picked; the arrow keys and Tab reach the rest.
      initialFocus={goLiveRef}
      footer={s.permissionDenied ? (
        <Button variant="secondary" onClick={s.closePicker}>Close</Button>
      ) : (
        <>
          <span className={`golive-summary ${s.startError ? "golive-error" : ""}`} role={s.startError ? "alert" : undefined}>
            {s.startError ?? summary}
          </span>
          <Button variant="ghost" onClick={s.closePicker}>Cancel</Button>
          <Button ref={goLiveRef} variant="primary" icon={<Radio />} loading={s.starting} disabled={!canStart} onClick={() => void s.goLive()}>
            Go live
          </Button>
        </>
      )}
    >
      {s.permissionDenied ? (
        <PermissionHelp onOpenSettings={s.openPermissionSettings} onRetry={() => void s.refreshTargets()} />
      ) : (
        <>
          <SegmentedControl aria-label="What to share" value={choice.tab} onChange={pickTab} options={TABS} fullWidth />
          <TargetGrid>
            {targets === null && (
              <div className="golive-targets-status"><Spinner size={16} label="Finding screens and windows" /></div>
            )}
            {targets !== null && inTab.length === 0 && (
              <div className="golive-targets-status">
                {s.targetsError ?? (choice.tab === "display" ? "No screens to share." : choice.tab === "window" ? "No windows to share." : "No applications to share.")}
              </div>
            )}
            {inTab.map((t) => (
              <TargetCard
                key={t.id}
                target={t}
                thumbnail={s.thumbnails[t.id]}
                selected={t.id === choice.targetId}
                onSelect={() => pick({ targetId: t.id })}
                onConfirm={() => {
                  pick({ targetId: t.id });
                  void s.goLive();
                }}
              />
            ))}
          </TargetGrid>
          <div className="golive-settings">
            <SettingRow label="Resolution" hint={choice.resolution === "source" ? "As large as it is on screen, up to 4K" : undefined}>
              <SegmentedControl
                aria-label="Resolution"
                size="sm"
                value={choice.resolution}
                onChange={(resolution) => pick({ resolution })}
                options={resolutions.map((r) => ({ value: r.value, label: r.value === "source" ? "Source" : r.value, disabled: !!r.unavailable }))}
              />
            </SettingRow>
            <SettingRow label="Frame rate" hint={choice.resolution === "source" ? "Your display's refresh rate" : undefined}>
              <SegmentedControl
                aria-label="Frame rate"
                size="sm"
                value={String(rates.includes(choice.fps) ? choice.fps : rates[0])}
                onChange={(fps) => pick({ fps: Number(fps) })}
                options={rates.map((fps) => ({ value: String(fps), label: `${fps} fps` }))}
              />
            </SettingRow>
            <SettingRow label="Optimize for" hint={MODE_TEXT[choice.mode]}>
              <SegmentedControl aria-label="Optimize for" size="sm" value={choice.mode} onChange={(mode) => pick({ mode })} options={MODES} />
            </SettingRow>
            <SettingRow label="Share audio" hint={`Sound from what you share. Flux's own sound is never included.`}>
              <Toggle aria-label="Share audio" checked={choice.audio} onChange={(audio) => pick({ audio })} />
            </SettingRow>
          </div>
        </>
      )}
    </Dialog>
  );
}
