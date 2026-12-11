import { FluxLogo } from "@/components/FluxLogo.js";
// The primitive itself, not the ui index: the index brings every primitive's stylesheet.
import { Spinner } from "@/components/ui/Spinner.js";

/** The launch's step, as the shell tells it (`Splash` in src-tauri/src/updater/flow.rs). */
export type SplashStep =
  | { phase: "checking" }
  | { phase: "downloading"; version: string; percent: number | null }
  | { phase: "installing"; version: string }
  | { phase: "restarting"; version: string }
  | { phase: "opening" };

/** What the splash says at a step: one line, and the versions under it. */
function splashText(step: SplashStep, current: string): { line: string; detail: string } {
  switch (step.phase) {
    case "checking":
      return { line: "Checking for updates…", detail: `Flux ${current}` };
    case "downloading":
      return {
        line: step.percent === null ? "Updating Flux…" : `Updating Flux… ${step.percent}%`,
        detail: `${current} to ${step.version}`,
      };
    case "installing":
      return { line: "Installing the update…", detail: `${current} to ${step.version}` };
    case "restarting":
      return { line: `Starting Flux ${step.version}…`, detail: `${current} to ${step.version}` };
    case "opening":
      return { line: "Starting Flux…", detail: `Flux ${current}` };
  }
}

/**
 * The small window a launch shows while it checks for an update and, when there is one, while
 * it downloads and installs it: the mark, one line, and a spinner, or the download's line filling
 * in cyan. The versions sit at the foot.
 */
export function Splash({ step, current }: { step: SplashStep; current: string }) {
  const { line, detail } = splashText(step, current);
  const percent = step.phase === "downloading" ? step.percent : null;
  return (
    <main className="splash">
      <FluxLogo size={56} className="splash-mark" />
      <div className="splash-status" role="status">
        <p className="splash-line">{line}</p>
        <div className="splash-meter">
          {percent === null ? (
            <Spinner size={14} label={line} />
          ) : (
            <div className="splash-track" role="progressbar" aria-label="Downloading the update" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
              <div className="splash-fill" style={{ transform: `scaleX(${percent / 100})` }} />
            </div>
          )}
        </div>
      </div>
      <p className="splash-detail">{detail}</p>
    </main>
  );
}
