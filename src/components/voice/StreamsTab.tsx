import { useShallow } from "zustand/react/shallow";
import { Activity, Eye, Info, MonitorOff, MonitorUp, TriangleAlert, X } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import type { ScreenShareInfo } from "@/stores/voice/index.js";
import { Badge, Button, IconButton, Popover } from "@/components/ui/index.js";
import { glideFlow } from "@/lib/glideFlow.js";
import { nativeStreamDetails, nativeStreamSummary, PHASE_LABEL, streamPhase } from "./nativeStreamText.js";
import { StreamTile } from "./StreamTile.js";

interface StreamsTabProps {
  pinned: ScreenShareInfo | undefined;
  others: ScreenShareInfo[];
  /** Everyone in the channel, sharers included. */
  audienceSize: number;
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

/** Our stream while live: its state, what it sends, who can watch, and stop. */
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
        <Badge tone={phase === "live" ? "accent" : "neutral"} variant={phase === "live" ? "solid" : undefined}>{PHASE_LABEL[phase]}</Badge>
        <span className="stream-own-title" title={live.target.name}>Streaming {live.target.name}</span>
        <span className="stream-own-viewers" title={`${viewers} can watch`}>
          <Eye aria-hidden="true" />
          <span>{viewers}</span>
        </span>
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

/**
 * The thumbnails of the streams that aren't pinned come, go and trade places the way the sidebar's
 * rooms move (src/lib/glideFlow.ts): pinning one fades it out of the row while the one it replaces
 * fades in and the rest slide. The stream area carries it, since the row comes and goes with its
 * first and last thumbnail.
 */
const glideThumbnails = (area: HTMLElement | null) => (area ? glideFlow(area) : undefined);

export function StreamsTab({ pinned, others, audienceSize }: StreamsTabProps) {
  const { sharerCount, toggleScreenShare } = useVoiceStore(useShallow((s) => ({
    sharerCount: s.screenSharers.length,
    toggleScreenShare: s.toggleScreenShare,
  })));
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
      <div className="streams-area" ref={glideThumbnails}>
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
      <NativeStreamBar viewers={viewers} />
    </div>
  );
}
