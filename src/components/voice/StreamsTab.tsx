import { useShallow } from "zustand/react/shallow";
import { Activity, ArrowUpRight, Info, MonitorOff, MonitorUp, ScreenShare, TriangleAlert, X } from "lucide-react";
import { useChatStore, useDisplayName } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import type { ScreenShareInfo } from "@/stores/voice/index.js";
import { Avatar, Badge, Button, IconButton, Popover } from "@/components/ui/index.js";
import { glideFlow } from "@/lib/glideFlow.js";
import { viewersReceived } from "@/stores/voice/stream-report.js";
import { nativeStreamDetails, nativeStreamSummary, PHASE_LABEL, streamPhase } from "./nativeStreamText.js";
import { StreamTile } from "./StreamTile.js";
import { bringBackStream, stopWatching, watchStream } from "./watchActions.js";

/** Everything the engine measures about our stream, and what each viewer says they get of it. */
function StreamDetails() {
  const { stats, codec, caps } = useGoLiveStore(useShallow((s) => ({ stats: s.stats, codec: s.codec, caps: s.caps })));
  const { room, self, people } = useVoiceStore(useShallow((s) => ({ room: s.screenRoom, self: s.localIdentity, people: s.participants })));
  if (!stats || stats.width === 0) return <p className="stream-details-empty">Measuring the first second.</p>;
  const encoder = caps?.find((c) => c.codec === (codec ?? stats.codec))?.name ?? null;
  // Read as the stats come, once a second: the viewers' reports are room attributes.
  const viewers = room && self
    ? [...viewersReceived(room.remoteParticipants.values(), self)].map(([member, received]) => ({
      name: people.find((p) => p.userId === member)?.username ?? "A viewer",
      received,
    }))
    : [];
  return (
    <div className="stream-details">
      <span className="type-2xs stream-details-title">Your stream</span>
      <dl className="stream-details-rows">
        {nativeStreamDetails(stats, encoder, viewers).map((row) => (
          <div key={row.label} className="stream-details-row">
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** Our stream while live: its state, what it shares and sends, and stop. Who watches is on its card. */
function NativeStreamBar() {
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

/** "No one watching", "1 watching", "3 watching". */
function watchingCount(viewers: number): string {
  return viewers === 0 ? "No one watching" : `${viewers} watching`;
}

/**
 * A live stream you don't watch: whose it is, what it shares (when their app says), how many
 * watch it, and Watch. No picture: nothing of a stream is received until it is watched.
 */
function StreamCard({ sharer, viewers, self }: { sharer: ScreenShareInfo; viewers: string[]; self: boolean }) {
  const name = useDisplayName(sharer.participantId, sharer.username);
  const image = useChatStore((s) => s.members.find((m) => m.userId === sharer.participantId)?.image);
  const watching = viewers.filter((v) => v !== sharer.participantId).length;
  const sharing = self ? undefined : sharer.sharing;
  return (
    <li className="stream-card" data-glide="">
      <span className="stream-card-face">
        <Avatar name={name} src={image} size={40} decorative />
        <span className="stream-card-mark" aria-hidden="true"><ScreenShare /></span>
      </span>
      <span className="stream-card-text">
        <span className="stream-card-name">{self ? "You" : name}</span>
        {/* What they share gives way before who watches does. */}
        <span className="stream-card-meta">
          {sharing && <span className="stream-card-sharing" title={sharing}>{sharing}</span>}
          {sharing && <span aria-hidden="true">·</span>}
          <span className="stream-card-count">{watchingCount(watching)}</span>
        </span>
      </span>
      <Button
        size="sm"
        variant="primary"
        onClick={() => watchStream(sharer.participantId)}
        aria-label={self ? "Watch your stream" : `Watch ${name}'s screen`}
      >
        Watch
      </Button>
    </li>
  );
}

/** The watched stream while it is in its own window: where it is, Bring back, Stop watching. */
function PoppedOut({ sharer }: { sharer: ScreenShareInfo }) {
  const name = useDisplayName(sharer.participantId, sharer.username);
  return (
    <div className="stream-away" role="status">
      <ArrowUpRight className="stream-away-icon" aria-hidden="true" />
      <p className="stream-away-text">{name}'s screen is in its own window.</p>
      <div className="stream-away-actions">
        <Button variant="secondary" size="sm" onClick={bringBackStream}>Bring back</Button>
        <Button variant="ghost" size="sm" onClick={stopWatching}>Stop watching</Button>
      </div>
    </div>
  );
}

/**
 * Cards come and go the way the sidebar's rows do (src/lib/glideFlow.ts): a stream starting drops
 * its card in, one ending (or chosen, which moves it to the player) slides out under the rest
 * closing over its place.
 */
const glideCards = (area: HTMLElement | null) => (area ? glideFlow(area, { motion: "drop" }) : undefined);

/**
 * The Streams tab, where watching happens. The stream you watch plays at the top (in theatre mode,
 * alone across the call view); every other live stream is a card with Watch under it, or, with
 * none watched, the cards are all there is. Your own stream's bar (its state, what it sends, Stop
 * streaming) sits at the foot.
 */
export function StreamsTab() {
  const { sharers, watchedId, poppedOut, streamViewers, localIdentity, toggleScreenShare } = useVoiceStore(useShallow((s) => ({
    sharers: s.screenSharers,
    watchedId: s.watchedScreenShare,
    poppedOut: s.streamPoppedOut,
    streamViewers: s.streamViewers,
    localIdentity: s.localIdentity,
    toggleScreenShare: s.toggleScreenShare,
  })));
  const watched = sharers.find((s) => s.participantId === watchedId);
  const others = sharers.filter((s) => s !== watched);

  if (sharers.length === 0) {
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
      <div className="streams-area" data-watching={watched ? "" : undefined} ref={glideCards}>
        {watched && (poppedOut
          ? <PoppedOut sharer={watched} />
          : <StreamTile key={watched.identity} participantId={watched.participantId} identity={watched.identity} username={watched.username} />)}
        {others.length > 0 && (
          <ul className="stream-cards" aria-label={watched ? "Other streams" : "Live streams"}>
            {others.map((sharer) => (
              <StreamCard
                key={sharer.participantId}
                sharer={sharer}
                viewers={streamViewers[sharer.participantId] ?? []}
                self={sharer.participantId === localIdentity}
              />
            ))}
          </ul>
        )}
      </div>
      <StreamNotice />
      <NativeStreamBar />
    </div>
  );
}
