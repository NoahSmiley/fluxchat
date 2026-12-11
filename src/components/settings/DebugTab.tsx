import { useState, type ReactNode } from "react";
import { getDebugEnabled, setDebugEnabled } from "@/lib/debug.js";
import { copyDiagnostics } from "@/lib/diagnostics.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { useUpdatesStore } from "@/stores/updates.js";
import { useNativeVoiceStore, type NativeStats } from "@/stores/voice/native.js";
import { Button } from "@/components/ui/index.js";
import { ms } from "./NativeVoiceSettings.js";
import { SettingsRow, SettingsSection, ToggleRow } from "./SettingsSection.js";

/** A term and its value, in a grid of tabular numbers. */
function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="stat">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const DASH = "–";
const count = (v: number) => v.toLocaleString();
const optional = (v: number | null, unit: string) => (v === null ? DASH : `${v.toFixed(1)} ${unit}`);
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The native engine's last snapshot: what the pipeline is doing, in numbers. */
function EngineStats({ stats }: { stats: NativeStats }) {
  const { input, output } = stats.devices;
  return (
    <dl className="stats">
      <Stat label="Connection">{capitalize(stats.connection ?? (stats.micTest ? "mic test" : "idle"))}</Stat>
      <Stat label="Noise model">{stats.model}{stats.switching ? ", switching" : ""}</Stat>
      <Stat label="Processing">{ms(stats.processMs)} ms per 10 ms</Stat>
      <Stat label="Processing peak">{ms(stats.processMaxMs)} ms</Stat>
      <Stat label="Model delay">{ms(stats.captureLatencyMs)} ms</Stat>
      <Stat label="Clock drift">{stats.driftPpm < 0 ? "−" : ""}{Math.abs(stats.driftPpm).toFixed(0)} ppm</Stat>
      <Stat label="Input">{input ? `${input.sampleRate / 1000} kHz, ${ms(stats.inputLatencyMs)} ms` : DASH}</Stat>
      <Stat label="Output">{output ? `${output.sampleRate / 1000} kHz, ${ms(stats.outputLatencyMs)} ms` : DASH}</Stat>
      <Stat label="Playout buffer">{ms(stats.playoutBufferMs)} ms of {ms(stats.playoutTargetMs)} ms</Stat>
      <Stat label="Playout lead">{ms(stats.playoutLeadMs)} ms</Stat>
      <Stat label="Echo suppression">{optional(stats.echo.erleDb, "dB")}</Stat>
      <Stat label="Echo delay">{optional(stats.echo.delayMs, "ms")}</Stat>
      <Stat label="Remote underruns">{count(stats.playoutUnderruns)}, {ms(stats.playoutConcealedMs)} ms hidden</Stat>
      <Stat label="Device underruns">{count(stats.deviceUnderruns)}</Stat>
      <Stat label="Time stretch">{ms(stats.playoutTrimmedMs)} ms cut, {ms(stats.playoutInsertedMs)} ms added</Stat>
      <Stat label="Gate">{stats.gateOpen ? "Open" : "Closed"}, {count(stats.gateOpenings)} openings</Stat>
      <Stat label="Microphone">{stats.transmitting ? "Sent" : "Not sent"}</Stat>
      <Stat label="Frames sent">{count(stats.framesSent)}{stats.sendFailures ? `, ${count(stats.sendFailures)} failed` : ""}</Stat>
      <Stat label="Remote tracks">{count(stats.remoteTracks)}</Stat>
      <Stat label="Input overflows">{count(stats.inputOverflows)}</Stat>
      <Stat label="Limiter">{count(stats.limiterBlocks)} blocks</Stat>
    </dl>
  );
}

export function DebugTab() {
  const [debugMode, setDebugMode] = useState(getDebugEnabled);
  const [logsCopied, setLogsCopied] = useState(false);
  const stats = useNativeVoiceStore((s) => s.stats);
  const updates = useUpdatesStore((s) => s.status);

  async function copyLogs() {
    await copyDiagnostics();
    setLogsCopied(true);
    setTimeout(() => setLogsCopied(false), 2000);
  }

  return (
    <>
      <SettingsSection label="Diagnostics">
        <ToggleRow
          label="Debug mode"
          description="Print detailed logs to the developer console"
          checked={debugMode}
          onChange={(v) => { setDebugEnabled(v); setDebugMode(v); }}
        />
        <SettingsRow
          label="Logs"
          description={`${count(window.__fluxDebugLogs?.length ?? 0)} entries kept in memory, even with debug mode off. Copy them into a bug report.`}
        >
          <Button onClick={copyLogs}>{logsCopied ? "Copied" : "Copy logs"}</Button>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection label="This build">
        <dl className="stats">
          <Stat label="Version">{__APP_VERSION__}{import.meta.env.DEV ? ", development" : ""}</Stat>
          <Stat label="Shell">Desktop app</Stat>
          <Stat label="Voice">Native engine</Stat>
          <Stat label="Server">{API_BASE}</Stat>
          <Stat label="Update state">{updates ? capitalize(updates.state.replace(/-/g, " ")) : DASH}{updates?.available ? `, ${updates.available}` : ""}</Stat>
          <Stat label="Last update check">{updates?.lastCheck ? new Date(updates.lastCheck).toLocaleString() : DASH}</Stat>
          <Stat label="Update error">{updates?.error ?? DASH}</Stat>
        </dl>
      </SettingsSection>

      <SettingsSection label="Voice engine">
        {stats ? <EngineStats stats={stats} /> : <p className="settings-footnote">No numbers yet. Join a room or run the mic test.</p>}
      </SettingsSection>
    </>
  );
}
