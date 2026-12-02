import { useShallow } from "zustand/react/shallow";
import { Volume1, VolumeX, MicOff, HeadphoneOff, Radio } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useNowPlaying } from "@/components/music/useNowPlaying.js";
import { avatarColor, ringClass, ringGradientStyle, bannerBackground } from "@/lib/avatarColor.js";
import type { MemberWithUser } from "@/types/shared.js";
import type { VoiceUser } from "@/stores/voice/types.js";
import { ParticipantTile } from "./ParticipantTile.js";
import { LobbyMusicBar } from "./LobbyMusicBar.js";

/** Subscribes to its own speaking flag so only this avatar re-renders when it changes. */
function SpeakingAvatar({ userId, username, member, isStreaming }: {
  userId: string;
  username: string;
  member: MemberWithUser | undefined;
  isStreaming: boolean;
}) {
  const speaking = useVoiceStore((s) => s.speakingUserIds.has(userId));
  const ring = ringClass(member?.ringStyle, member?.ringSpin, member?.role, false, member?.ringPatternSeed);

  return (
    <div className="voice-avatar-wrapper large">
      <div
        className={`voice-participant-ring ${ring}`}
        style={{ "--ring-color": avatarColor(username), ...ringGradientStyle(member?.ringPatternSeed, member?.ringStyle) } as React.CSSProperties}
      >
        <div className={`voice-participant-avatar ${speaking ? "speaking" : ""} large`}>
          {member?.image ? <img src={member.image} alt={username} className="avatar-img" /> : username.charAt(0).toUpperCase()}
        </div>
      </div>
      {isStreaming && (
        <div className="voice-avatar-streaming-badge" title="Streaming">
          <Radio size={10} />
        </div>
      )}
    </div>
  );
}

/** The jam session's current track (Spotify or YouTube), with a music volume control. */
function NowPlayingBar() {
  const { hasSession, nextTrack, volume, setVolume } = useSpotifyStore(useShallow((s) => ({
    hasSession: !!s.session,
    nextTrack: s.queue[0],
    volume: s.volume,
    setVolume: s.setVolume,
  })));
  const track = useNowPlaying();
  if (!hasSession || !track?.name) return null;

  return (
    <div className="voice-now-playing">
      {track.albumArtUrl && <img src={track.albumArtUrl} alt="" className="voice-np-art" crossOrigin="anonymous" />}
      <div className="voice-np-info">
        <span className="voice-np-name">{track.name}</span>
        <span className="voice-np-artist">{track.artist}</span>
      </div>
      <div className="voice-np-volume">
        <button
          className="voice-np-mute-btn"
          onClick={() => setVolume(volume > 0 ? 0 : 0.5)}
          title={volume === 0 ? "Unmute Music" : "Mute Music"}
        >
          {volume === 0 ? <VolumeX size={16} /> : <Volume1 size={16} />}
        </button>
        <input
          type="range"
          min="0"
          max="100"
          value={Math.round(volume * 100)}
          onChange={(e) => setVolume(parseInt(e.target.value) / 100)}
          className="volume-slider voice-np-slider"
        />
      </div>
      {nextTrack && (
        <span className="voice-np-next" title={`Next: ${nextTrack.trackName}`}>
          Next: {nextTrack.trackName}
        </span>
      )}
    </div>
  );
}

interface VoiceParticipantGridProps {
  participants: VoiceUser[];
  members: MemberWithUser[];
  screenSharerIds: Set<string>;
}

export function VoiceParticipantGrid({ participants, members, screenSharerIds }: VoiceParticipantGridProps) {
  const { localIdentity, participantVolumes, setParticipantVolume } = useVoiceStore(useShallow((s) => ({
    localIdentity: s.room?.localParticipant.identity,
    participantVolumes: s.participantVolumes,
    setParticipantVolume: s.setParticipantVolume,
  })));

  return (
    <>
      <div className="voice-participants-grid">
        {participants.map((user) => {
          const member = members.find((m) => m.userId === user.userId);
          const volume = participantVolumes[user.userId] ?? 1;
          return (
            <ParticipantTile
              key={user.userId}
              userId={user.userId}
              username={user.username}
              banner={bannerBackground(member?.bannerCss, member?.bannerPatternSeed)}
            >
              <SpeakingAvatar userId={user.userId} username={user.username} member={member} isStreaming={screenSharerIds.has(user.userId)} />
              <span className="voice-tile-name">
                {user.username}
                {(user.isMuted || user.isDeafened) && (
                  <span className="voice-tile-status-icons">
                    {user.isMuted && <MicOff size={14} className="voice-tile-status-icon" />}
                    {user.isDeafened && <HeadphoneOff size={14} className="voice-tile-status-icon" />}
                  </span>
                )}
              </span>
              {user.userId !== localIdentity && (
                <div className="voice-tile-volume">
                  <input
                    type="range"
                    min="0"
                    max="200"
                    value={Math.round(volume * 100)}
                    onChange={(e) => setParticipantVolume(user.userId, parseInt(e.target.value) / 100)}
                    className="volume-slider"
                    title={`Volume: ${Math.round(volume * 100)}%`}
                  />
                </div>
              )}
            </ParticipantTile>
          );
        })}
      </div>

      <LobbyMusicBar />
      <NowPlayingBar />
    </>
  );
}
