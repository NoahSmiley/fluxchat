import { useShallow } from "zustand/react/shallow";
import { Monitor, MonitorOff, Eye, Radio } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import type { ScreenShareInfo, ScreenShareQuality } from "@/stores/voice/index.js";
import { StreamTile } from "./StreamTile.js";

const QUALITY_OPTIONS: [ScreenShareQuality, string][] = [
  ["480p30", "480p 30fps"],
  ["720p30", "720p 30fps"],
  ["720p60", "720p 60fps"],
  ["1080p30", "1080p 30fps"],
  ["1080p60", "1080p 60fps"],
  ["1080p144", "1080p 144fps"],
  ["Lossless", "Lossless"],
];

interface StreamsTabProps {
  pinned: ScreenShareInfo | undefined;
  others: ScreenShareInfo[];
  /** Everyone in the channel, sharers included. */
  audienceSize: number;
}

export function StreamsTab({ pinned, others, audienceSize }: StreamsTabProps) {
  const { isScreenSharing, sharerCount, screenShareQuality, setScreenShareQuality, toggleScreenShare } = useVoiceStore(useShallow((s) => ({
    isScreenSharing: s.isScreenSharing,
    sharerCount: s.screenSharers.length,
    screenShareQuality: s.screenShareQuality,
    setScreenShareQuality: s.setScreenShareQuality,
    toggleScreenShare: s.toggleScreenShare,
  })));

  if (sharerCount === 0) {
    return (
      <div className="streams-tab-view">
        <div className="streams-empty">
          <div className="streams-empty-icon">
            <Monitor size={48} />
          </div>
          <h3>No Active Streams</h3>
          <p>When someone shares their screen, it will appear here.</p>
          <button className="streams-start-btn" onClick={() => toggleScreenShare()}>
            <Monitor size={16} />
            Start Streaming
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="streams-tab-view">
      <div className="streams-layout">
        <div className="streams-main">
          <div className="streams-area">
            {pinned && <StreamTile participantId={pinned.participantId} username={pinned.username} isPinned />}
            {others.length > 0 && (
              <div className="streams-secondary">
                {others.map((sharer) => (
                  <StreamTile key={sharer.participantId} participantId={sharer.participantId} username={sharer.username} isPinned={false} />
                ))}
              </div>
            )}
          </div>

          {isScreenSharing && (
            <div className="stream-your-controls">
              <div className="stream-your-status">
                <Radio size={14} className="stream-pulse-icon" />
                <span>You are streaming</span>
                <div className="stream-viewer-pill">
                  <Eye size={11} />
                  <span>{audienceSize - sharerCount}</span>
                </div>
              </div>
              <div className="stream-your-actions">
                <div className="stream-quality-select-wrap">
                  <select
                    className="stream-quality-select"
                    value={screenShareQuality}
                    onChange={(e) => setScreenShareQuality(e.target.value as ScreenShareQuality)}
                  >
                    {QUALITY_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </div>
                <button className="stream-stop-btn" onClick={() => toggleScreenShare()}>
                  <MonitorOff size={14} />
                  Stop Stream
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
