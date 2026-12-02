import { useState, useEffect, useMemo } from "react";
import { Heart, Volume2, VolumeX, Music } from "lucide-react";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import type { SoundboardSound } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { renderEmoji } from "@/lib/emoji.js";
import { getSoundboardVolume, playSoundboardClip, setSoundboardVolume, soundboardAudioUrl } from "@/lib/soundboard.js";

interface SoundGroups {
  favorites: SoundboardSound[];
  ownSounds: SoundboardSound[];
  otherGroups: { username: string; sounds: SoundboardSound[] }[];
}

function groupSounds(sounds: SoundboardSound[], myUsername: string | undefined): SoundGroups {
  const sorted = [...sounds].sort((a, b) => a.name.localeCompare(b.name));
  const byCreator = new Map<string, SoundboardSound[]>();
  for (const sound of sorted) {
    if (sound.creatorUsername === myUsername) continue;
    const group = byCreator.get(sound.creatorUsername) ?? [];
    group.push(sound);
    byCreator.set(sound.creatorUsername, group);
  }
  return {
    favorites: sorted.filter((s) => s.favorited),
    ownSounds: myUsername ? sorted.filter((s) => s.creatorUsername === myUsername) : [],
    otherGroups: [...byCreator.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([username, group]) => ({ username, sounds: group })),
  };
}

export function SoundboardPanel({ serverId, channelId }: { serverId: string; channelId: string }) {
  const customEmojis = useChatStore((s) => s.customEmojis);
  const myUsername = useAuthStore((s) => s.user?.username);
  const [sounds, setSounds] = useState<SoundboardSound[]>([]);
  const [loading, setLoading] = useState(true);
  const [masterVolume, setMasterVolume] = useState(getSoundboardVolume);
  const { favorites, ownSounds, otherGroups } = useMemo(() => groupSounds(sounds, myUsername), [sounds, myUsername]);

  useEffect(() => {
    api.getSoundboardSounds(serverId)
      .then(setSounds)
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [serverId]);

  function handleMasterVolume(volume: number) {
    setMasterVolume(volume);
    setSoundboardVolume(volume);
  }

  function setFavorited(soundId: string, favorited: boolean) {
    setSounds((prev) => prev.map((s) => (s.id === soundId ? { ...s, favorited } : s)));
  }

  function handleToggleFavorite(e: React.MouseEvent, sound: SoundboardSound) {
    e.stopPropagation();
    const favorited = !sound.favorited;
    setFavorited(sound.id, favorited);
    const request = favorited ? api.favoriteSoundboardSound : api.unfavoriteSoundboardSound;
    request(serverId, sound.id).catch(() => setFavorited(sound.id, !favorited));
  }

  function handlePreview(e: React.MouseEvent, sound: SoundboardSound) {
    e.stopPropagation();
    playSoundboardClip(soundboardAudioUrl(sound), sound.volume * masterVolume);
  }

  if (loading) {
    return <div className="soundboard-panel"><p className="soundboard-empty">Loading…</p></div>;
  }

  if (sounds.length === 0) {
    return (
      <div className="soundboard-panel">
        <div className="streams-empty">
          <div className="streams-empty-icon">
            <Music size={48} />
          </div>
          <h3>No Sounds Yet</h3>
          <p>Admins can add sounds in Server Settings → Soundboard.</p>
        </div>
      </div>
    );
  }

  function renderSound(sound: SoundboardSound, keyPrefix = "") {
    return (
      <button
        key={`${keyPrefix}${sound.id}`}
        className="soundboard-btn"
        onClick={() => gateway.send({ type: "play_sound", channelId, soundId: sound.id })}
        title={sound.name}
      >
        <div className="soundboard-btn-spacer" />
        <div className="soundboard-btn-row">
          <div className="soundboard-mini-btn" onClick={(e) => handlePreview(e, sound)}>
            <Volume2 size={15} />
          </div>
          <div className="soundboard-btn-icon">
            {sound.emoji && (
              <span className="soundboard-btn-emoji" dangerouslySetInnerHTML={{ __html: renderEmoji(sound.emoji, customEmojis, API_BASE) }} />
            )}
          </div>
          <div
            className={`soundboard-mini-btn${sound.favorited ? " favorited" : ""}`}
            onClick={(e) => handleToggleFavorite(e, sound)}
          >
            <Heart size={15} fill={sound.favorited ? "currentColor" : "none"} />
          </div>
        </div>
        <span className="soundboard-btn-name">{sound.name}</span>
      </button>
    );
  }

  const hasTopSection = favorites.length > 0 || ownSounds.length > 0;

  return (
    <div className="soundboard-panel">
      <div className="soundboard-volume-row">
        <span className="soundboard-volume-title">Soundboard Volume</span>
        <div className="soundboard-volume-control">
          {masterVolume === 0 ? <VolumeX size={12} /> : <Volume2 size={12} />}
          <input
            type="range"
            min={0} max={1} step={0.01}
            value={masterVolume}
            onChange={(e) => handleMasterVolume(parseFloat(e.target.value))}
            className="soundboard-volume-slider"
          />
          <span className="soundboard-volume-label">{Math.round(masterVolume * 100)}%</span>
        </div>
      </div>
      {hasTopSection && (
        <div className="soundboard-top-section">
          {favorites.length > 0 && (
            <div className="soundboard-group">
              <span className="soundboard-group-label">Favorites</span>
              <div className="soundboard-grid">
                {favorites.map((sound) => renderSound(sound, "fav-"))}
              </div>
            </div>
          )}
          {ownSounds.length > 0 && (
            <div className="soundboard-group">
              <span className="soundboard-group-label">{myUsername}</span>
              <div className="soundboard-grid">
                {ownSounds.map((sound) => renderSound(sound))}
              </div>
            </div>
          )}
        </div>
      )}
      {hasTopSection && otherGroups.length > 0 && <div className="soundboard-divider" />}
      {otherGroups.map(({ username, sounds: group }) => (
        <div key={username} className="soundboard-group">
          <span className="soundboard-group-label">{username}</span>
          <div className="soundboard-grid">
            {group.map((sound) => renderSound(sound))}
          </div>
        </div>
      ))}
    </div>
  );
}
