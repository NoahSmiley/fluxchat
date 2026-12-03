import { useShallow } from "zustand/react/shallow";
import { Activity, Eye, Info, MonitorOff, MonitorUp, TriangleAlert, X } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import type { ScreenShareInfo, ScreenShareQuality } from "@/stores/voice/index.js";
import { Badge, Button, IconButton, Popover, Select, type SelectOption } from "@/components/ui/index.js";
import { nativeStreamDetails, nativeStreamSummary, PHASE_LABEL, streamPhase } from "./nativeStreamText.js";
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

function Viewers({ viewers }: { viewers: number }) {
  return (
    <span className="stream-own-viewers" title={`${viewers} can watch`}>
      <Eye aria-hidden="true" />
      <span>{viewers}</span>
    </span>
  );
}

/** A browser share's bar: that you are live, who can watch, the quality you send, and stop. */
function BrowserStreamBar({ viewers }: { viewers: number }) {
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
        <Viewers viewers={viewers} />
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

/** Everything the engine measures about our stream. */
function StreamDetails() {
  const { stats, codec, caps } = useGoLiveStore(useShallow((s) => ({ stats: s.stats, codec: s.codec, caps: s.caps })));
  if (!stats || stats.width === 0) return <p className="stream-details-empty">Measuring the first second.</p>;
  const encoder = caps?.find((c) => c.codec === (codec ?? stats.codec))?.name ?? null;
  return (
    <div className="stream-details">
      <span className="type-2xs stream-details-title">Your stream</span>
      <dl className="stream-details-rows">
        {nativeStreamDetails(stats, encoder).map((row) => (
          <div key={row.label} className="stream-details-row">
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** The desktop app's native stream: its state, what it sends, who can watch, and stop. */
function NativeStreamBar({ viewers }: { viewers: number }) {
  const { live, engineState, encryption, stats, codec, stop } = useGoLiveStore(useShallow((s) => ({
    live: s.live,
    engineState: s.engineState,
    encryption: s.encryption,
    stats: s.stats,
    codec: s.codec,
    stop: s.stop,
  })));
  if (!live) return null;
  const phase = streamPhase(engineState, encryption);
  const summary = nativeStreamSummary(stats, codec);
  return (
    <section className="stream-own" aria-label="Your stream">
      <div className="stream-own-status">
        <Badge tone={phase === "live" ? "danger" : "neutral"} variant={phase === "live" ? "solid" : undefined}>{PHASE_LABEL[phase]}</Badge>
        <span className="stream-own-title" title={live.target.name}>Streaming {live.target.name}</span>
        <Viewers viewers={viewers} />
      </div>
      <div className="stream-own-actions">
        {summary && <span className="stream-own-stats">{summary}</span>}
        <Popover
          side="top"
          align="end"
          aria-label="Stream details"
          trigger={<IconButton size="sm" label="Stream details" icon={<Activity />} />}
        >
          <StreamDetails />
        </Popover>
        <Button variant="secondary" size="sm" icon={<MonitorOff />} onClick={() => void stop()}>
          Stop streaming
        </Button>
      </div>
    </section>
  );
}

/** What the engine fell back to while live, or why our stream ended. */
function StreamNotice() {
  const { notice, dismissNotice } = useGoLiveStore(useShallow((s) => ({ notice: s.notice, dismissNotice: s.dismissNotice })));
  if (!notice) return null;
  const Icon = notice.tone === "error" ? TriangleAlert : Info;
  return (
    <div className="stream-notice" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
      <Icon aria-hidden="true" />
      <span className="stream-notice-text">{notice.text}</span>
      <IconButton size="sm" label="Dismiss" icon={<X />} onClick={dismissNotice} />
    </div>
  );
}

export function StreamsTab({ pinned, others, audienceSize }: StreamsTabProps) {
  const { isScreenSharing, sharerCount, toggleScreenShare } = useVoiceStore(useShallow((s) => ({
    isScreenSharing: s.isScreenSharing,
    sharerCount: s.screenSharers.length,
    toggleScreenShare: s.toggleScreenShare,
  })));
  const nativeLive = useGoLiveStore((s) => s.live !== null);
  const viewers = Math.max(0, audienceSize - 1);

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
        <StreamNotice />
      </div>
    );
  }

  return (
    <div className="streams-tab-view">
      <div className="streams-area">
        {pinned && <StreamTile key={pinned.identity} participantId={pinned.participantId} identity={pinned.identity} username={pinned.username} isPinned />}
        {others.length > 0 && (
          <div className="streams-secondary" aria-label="Other streams">
            {others.map((sharer) => (
              <StreamTile key={sharer.identity} participantId={sharer.participantId} identity={sharer.identity} username={sharer.username} isPinned={false} />
            ))}
          </div>
        )}
      </div>
      <StreamNotice />
      {nativeLive ? <NativeStreamBar viewers={viewers} /> : isScreenSharing && <BrowserStreamBar viewers={viewers} />}
    </div>
  );
}
