import { useShallow } from "zustand/react/shallow";
import { Eye, MonitorOff, MonitorUp } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import type { ScreenShareInfo, ScreenShareQuality } from "@/stores/voice/index.js";
import { Badge, Button, Select, type SelectOption } from "@/components/ui/index.js";
import { StreamTile } from "./StreamTile.js";

const QUALITY_OPTIONS: SelectOption<ScreenShareQuality>[] = [
  { value: "480p30", label: "480p, 30 fps" },
  { value: "720p30", label: "720p, 30 fps" },
  { value: "720p60", label: "720p, 60 fps" },
  { value: "1080p30", label: "1080p, 30 fps" },
  { value: "1080p60", label: "1080p, 60 fps" },
  { value: "1080p144", label: "1080p, 144 fps" },
  { value: "Lossless", label: "Lossless", description: "1080p at up to 240 fps, 20 Mbps" },
];

interface StreamsTabProps {
  pinned: ScreenShareInfo | undefined;
  others: ScreenShareInfo[];
  /** Everyone in the channel, sharers included. */
  audienceSize: number;
}

/** Your own stream's bar: that you are live, who can watch, the quality you send, and stop. */
function OwnStreamBar({ viewers }: { viewers: number }) {
  const { screenShareQuality, setScreenShareQuality, toggleScreenShare } = useVoiceStore(useShallow((s) => ({
    screenShareQuality: s.screenShareQuality,
    setScreenShareQuality: s.setScreenShareQuality,
    toggleScreenShare: s.toggleScreenShare,
  })));
  return (
    <section className="stream-own" aria-label="Your stream">
      <div className="stream-own-status">
        <Badge tone="danger" variant="solid">Live</Badge>
        <span className="stream-own-title">You are sharing your screen</span>
        <span className="stream-own-viewers" title={`${viewers} can watch`}>
          <Eye aria-hidden="true" />
          <span>{viewers}</span>
        </span>
      </div>
      <div className="stream-own-actions">
        <Select
          aria-label="Stream quality"
          size="sm"
          width="auto"
          value={screenShareQuality}
          onChange={setScreenShareQuality}
          options={QUALITY_OPTIONS}
        />
        <Button variant="secondary" size="sm" icon={<MonitorOff />} onClick={() => toggleScreenShare()}>
          Stop sharing
        </Button>
      </div>
    </section>
  );
}

export function StreamsTab({ pinned, others, audienceSize }: StreamsTabProps) {
  const { isScreenSharing, sharerCount, toggleScreenShare } = useVoiceStore(useShallow((s) => ({
    isScreenSharing: s.isScreenSharing,
    sharerCount: s.screenSharers.length,
    toggleScreenShare: s.toggleScreenShare,
  })));

  if (sharerCount === 0) {
    return (
      <div className="streams-tab-view">
        <div className="call-empty">
          <h2 className="call-empty-title">No one is sharing</h2>
          <p className="call-empty-text">When someone shares their screen, it shows here.</p>
          <Button variant="secondary" icon={<MonitorUp />} onClick={() => toggleScreenShare()}>
            Share your screen
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="streams-tab-view">
      <div className="streams-area">
        {pinned && <StreamTile key={pinned.participantId} participantId={pinned.participantId} username={pinned.username} isPinned />}
        {others.length > 0 && (
          <div className="streams-secondary" aria-label="Other streams">
            {others.map((sharer) => (
              <StreamTile key={sharer.participantId} participantId={sharer.participantId} username={sharer.username} isPinned={false} />
            ))}
          </div>
        )}
      </div>
      {isScreenSharing && <OwnStreamBar viewers={Math.max(0, audienceSize - 1)} />}
    </div>
  );
}
