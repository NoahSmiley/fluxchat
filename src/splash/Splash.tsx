import { FluxLogo } from "@/components/FluxLogo.js";

/** The launch's step, as the shell tells it (`Splash` in src-tauri/src/updater/flow.rs). */
export type SplashStep =
  | { phase: "checking" }
  | { phase: "downloading"; version: string; percent: number | null }
  | { phase: "installing"; version: string }
  | { phase: "restarting"; version: string }
  | { phase: "opening" };

interface Shown {
  /** What is happening, in a word or three. */
  status: string;
  /** The download's percent, beside the status in a quieter tone. */
  percent: number | null;
  /** How full the bar is, in percent, or null while it can't say: the bar slides instead. */
  fill: number | null;
  /** The versions, under the bar. */
  versions: string;
}

/** What the splash shows at a step. */
function shown(step: SplashStep, current: string): Shown {
  const moving = (to: string) => `${current} → ${to}`;
  switch (step.phase) {
    case "checking":
      return { status: "Checking for updates…", percent: null, fill: null, versions: `Version ${current}` };
    case "downloading":
      return step.percent === null
        ? { status: "Updating…", percent: null, fill: null, versions: moving(step.version) }
        : { status: "Updating", percent: step.percent, fill: step.percent, versions: moving(step.version) };
    case "installing":
      return { status: "Installing…", percent: null, fill: 100, versions: moving(step.version) };
    case "restarting":
      return { status: "Restarting…", percent: null, fill: 100, versions: moving(step.version) };
    case "opening":
      return { status: "Starting Flux…", percent: null, fill: null, versions: `Version ${current}` };
  }
}

/**
 * The small window a launch shows while it checks for an update and, when there is one, while it
 * downloads and installs it: one rounded card that rises in, with the mark, the status, a slim
 * bar (sliding while it can't say how far, filling in the accent once it can) and the versions.
 * Everything sits in one column, so nothing overlaps at any percent or version.
 */
export function Splash({ step, current }: { step: SplashStep; current: string }) {
  const { status, percent, fill, versions } = shown(step, current);
  return (
    <div className="splash">
      <main className="splash-card">
        <FluxLogo size={64} className="splash-mark" />
        <div className="splash-status" role="status">
          <span className="splash-status-text">{status}</span>
          {percent !== null && <span className="splash-percent">{percent}%</span>}
        </div>
        <div
          className="splash-bar"
          role="progressbar"
          aria-label={status}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={fill ?? undefined}
          data-indeterminate={fill === null || undefined}
        >
          <div className="splash-bar-fill" style={fill === null ? undefined : { transform: `translateX(${fill - 100}%)` }} />
        </div>
        <p className="splash-versions">{versions}</p>
      </main>
    </div>
  );
}
