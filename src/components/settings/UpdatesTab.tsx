import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useUIStore } from "@/stores/ui.js";
import { useUpdatesStore, type UpdateStatus } from "@/stores/updates.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { openExternal } from "@/lib/tauri.js";
import { Badge, Button } from "@/components/ui/index.js";
import { SettingsError, SettingsProgress, SettingsRow, SettingsSection, ToggleRow } from "./SettingsSection.js";

/** The emoji images' license (public/twemoji.svg); Twemoji asks for credit where the app is described. */
const TWEMOJI_LICENSE = "https://creativecommons.org/licenses/by/4.0/";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** When the last check got an answer, said plainly: "Last checked 5 minutes ago". */
export function lastChecked(at: number | null, now: number): string {
  if (at === null) return "Not checked yet.";
  const ago = Math.max(0, now - at);
  if (ago < MINUTE) return "Last checked just now.";
  if (ago < HOUR) {
    const minutes = Math.floor(ago / MINUTE);
    return `Last checked ${minutes} ${minutes === 1 ? "minute" : "minutes"} ago.`;
  }
  if (ago < 24 * HOUR) {
    const hours = Math.floor(ago / HOUR);
    return `Last checked ${hours} ${hours === 1 ? "hour" : "hours"} ago.`;
  }
  return `Last checked on ${new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}.`;
}

/** Where updates stand, in a sentence ("" when there is nothing to say beyond the last check). */
function updateLine(status: UpdateStatus | null): string {
  switch (status?.state) {
    case "checking": return "Checking for updates…";
    case "downloading": return `Downloading Flux ${status.available}…`;
    case "ready": return `Flux ${status.available} is ready. It goes in when Flux restarts.`;
    case "up-to-date": return "You're up to date.";
    case "failed": return "The last try didn't work.";
    default: return "";
  }
}

/** The time now, a little stale: enough for "5 minutes ago". */
function useNow(every = 30_000) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

export function UpdatesTab() {
  const { betaUpdates, setBetaUpdates } = useUIStore(useShallow((s) => ({
    betaUpdates: s.betaUpdates, setBetaUpdates: s.setBetaUpdates,
  })));
  const { status, restarting, restartError, checkNow, restart } = useUpdatesStore(useShallow((s) => ({
    status: s.status, restarting: s.restarting, restartError: s.restartError, checkNow: s.checkNow, restart: s.restart,
  })));
  const inCall = useVoiceStore((s) => s.connectedChannelId !== null);
  const now = useNow();
  const state = status?.state ?? "idle";
  const description = [updateLine(status), lastChecked(status?.lastCheck ?? null, now)].filter(Boolean).join(" ");
  const error = restartError ?? status?.error ?? null;

  return (
    <>
      <SettingsSection label="Version">
        <SettingsRow
          label={
            <>
              Flux <span className="settings-version">{status?.version ?? __APP_VERSION__}</span>
              {betaUpdates && <Badge>Beta channel</Badge>}
            </>
          }
          description={description}
          below={(state === "downloading" || error) && (
            <>
              {state === "downloading" && status?.progress != null && (
                <SettingsProgress label="Downloading the update" value={status.progress} />
              )}
              {error && <SettingsError>{error}</SettingsError>}
            </>
          )}
        >
          {state === "ready" ? (
            <Button variant="primary" onClick={() => void restart()} loading={restarting} disabled={inCall}>
              {inCall ? "After the call" : "Restart to update"}
            </Button>
          ) : (
            <Button onClick={() => void checkNow()} loading={state === "checking" || state === "downloading"}>
              Check now
            </Button>
          )}
        </SettingsRow>
        <ToggleRow
          label="Beta updates"
          description="Early builds, before everyone else. They may be less stable."
          checked={betaUpdates}
          onChange={setBetaUpdates}
        />
      </SettingsSection>
      <p className="settings-footnote">
        Flux checks for updates when it starts and every hour while it runs. An update downloads by itself
        and goes in the next time Flux starts, never during a call.
      </p>
      <SettingsSection label="Credits">
        <SettingsRow label="Twemoji" description="Emoji graphics by Twitter and other contributors, licensed under CC-BY 4.0.">
          <Button variant="ghost" onClick={() => void openExternal(TWEMOJI_LICENSE)}>License</Button>
        </SettingsRow>
      </SettingsSection>
    </>
  );
}
