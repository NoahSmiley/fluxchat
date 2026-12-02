import { useState } from "react";
import { dumpLogs, getDebugEnabled, setDebugEnabled } from "@/lib/debug.js";
import { SettingsCard, SettingsRow, ToggleSwitch } from "./SettingsCard.js";

export function DebugTab() {
  const [debugMode, setDebugMode] = useState(getDebugEnabled);
  const [logsCopied, setLogsCopied] = useState(false);

  async function copyLogs() {
    await navigator.clipboard.writeText(dumpLogs());
    setLogsCopied(true);
    setTimeout(() => setLogsCopied(false), 2000);
  }

  return (
    <SettingsCard title="Diagnostics" description="Logs are buffered in memory even when debug mode is off.">
      <SettingsRow label="Debug Mode" description="Show detailed logs in browser console">
        <ToggleSwitch checked={debugMode} onChange={(v) => { setDebugEnabled(v); setDebugMode(v); }} />
      </SettingsRow>
      <SettingsRow label="Export Logs" description="Copy all buffered logs to clipboard for bug reports">
        <button className="btn-small" onClick={copyLogs}>{logsCopied ? "Copied!" : "Copy Logs"}</button>
      </SettingsRow>
    </SettingsCard>
  );
}
