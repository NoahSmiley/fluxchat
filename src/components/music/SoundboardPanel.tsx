import { useState, useEffect, useMemo } from "react";
import { AudioLines, Headphones, Star, Volume2, VolumeX } from "lucide-react";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";
import type { SoundboardSound } from "@/types/shared.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { renderEmoji } from "@/lib/emoji.js";
import { namesById } from "@/lib/names.js";
import { getSoundboardVolume, playSoundboardClip, setSoundboardVolume, soundboardAudioUrl } from "@/lib/soundboard.js";
import { IconButton, Slider, Spinner } from "@/components/ui/index.js";

/**
 * Favorites, then our own sounds, then everyone else's by who added them; each by name. `by` is
 * who added a group: shown as the server shows them (their nickname there), or as their username is
 * spelled, since usernames are case-sensitive.
 */
function groupSounds(sounds: SoundboardSound[], myUsername: string | undefined, names: Map<string, string>) {
  const sorted = [...sounds].sort((a, b) => a.name.localeCompare(b.name));
  const byCreator = new Map<string, SoundboardSound[]>();
  for (const sound of sorted) {
    if (sound.creatorUsername === myUsername) continue;
    const group = byCreator.get(sound.creatorUsername) ?? [];
    group.push(sound);
    byCreator.set(sound.creatorUsername, group);
  }
  const favorites = sorted.filter((s) => s.favorited);
  const own = myUsername ? sorted.filter((s) => s.creatorUsername === myUsername) : [];
  return [
    ...(favorites.length > 0 ? [{ key: "favorites", label: "Favorites", by: null, sounds: favorites, prefix: "fav-" }] : []),
    ...(own.length > 0 && myUsername ? [{ key: "own", label: "Added by you", by: null, sounds: own, prefix: "" }] : []),
    ...[...byCreator.entries()]
      .map(([username, group]) => ({ username, group, name: names.get(group[0].createdBy) ?? username }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ username, group, name }) => ({ key: `by-${username}`, label: `Added by ${name}`, by: name, sounds: group, prefix: "" })),
  ];
}

/** The sounds in a room: a press plays one for everyone; preview and favorite on hover. */
export function SoundboardPanel({ serverId, channelId }: { serverId: string; channelId: string }) {
  const customEmojis = useChatStore((s) => s.customEmojis);
  const members = useChatStore((s) => s.members);
  const myUsername = useAuthStore((s) => s.user?.username);
  const [sounds, setSounds] = useState<SoundboardSound[]>([]);
  const [loading, setLoading] = useState(true);
  const [masterVolume, setMasterVolume] = useState(getSoundboardVolume);
  const groups = useMemo(() => groupSounds(sounds, myUsername, namesById(members)), [sounds, myUsername, members]);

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

  function toggleFavorite(sound: SoundboardSound) {
    const favorited = !sound.favorited;
    setFavorited(sound.id, favorited);
    const request = favorited ? api.favoriteSoundboardSound : api.unfavoriteSoundboardSound;
    request(serverId, sound.id).catch(() => setFavorited(sound.id, !favorited));
  }

  if (loading) {
    return (
      <div className="soundboard-panel">
        <div className="call-empty" role="status"><Spinner size={20} /></div>
      </div>
    );
  }

  if (sounds.length === 0) {
    return (
      <div className="soundboard-panel">
        <div className="call-empty">
          <h2 className="call-empty-title">No sounds yet</h2>
          <p className="call-empty-text">Admins add sounds in Server settings, under Soundboard.</p>
        </div>
      </div>
    );
  }

  function renderSound(sound: SoundboardSound, keyPrefix = "") {
    return (
      <li key={`${keyPrefix}${sound.id}`} className="soundboard-sound">
        <button
          type="button"
          className="soundboard-btn"
          onClick={() => gateway.send({ type: "play_sound", channelId, soundId: sound.id })}
          aria-label={`Play ${sound.name} for everyone`}
        >
          <span className="soundboard-btn-icon" aria-hidden="true">
            {sound.emoji
              ? <span className="soundboard-btn-emoji" dangerouslySetInnerHTML={{ __html: renderEmoji(sound.emoji, customEmojis, API_BASE) }} />
              : <AudioLines />}
          </span>
          <span className="soundboard-btn-name">{sound.name}</span>
        </button>
        <div className="soundboard-sound-actions">
          <IconButton
            size="sm"
            label="Preview for you"
            icon={<Headphones />}
            onClick={() => playSoundboardClip(soundboardAudioUrl(sound), sound.volume * masterVolume)}
          />
          <IconButton
            size="sm"
            className="soundboard-fav"
            label={sound.favorited ? "Remove from favorites" : "Add to favorites"}
            icon={<Star fill={sound.favorited ? "currentColor" : "none"} />}
            pressed={sound.favorited}
            onClick={() => toggleFavorite(sound)}
          />
        </div>
      </li>
    );
  }

  return (
    <div className="soundboard-panel">
      <div className="soundboard-inner">
        <div className="soundboard-toolbar">
          <span className="soundboard-hint">Plays for everyone in the room</span>
          <div className="soundboard-volume">
            <IconButton
              size="sm"
              label={masterVolume === 0 ? "Unmute sounds" : "Mute sounds"}
              icon={masterVolume === 0 ? <VolumeX /> : <Volume2 />}
              onClick={() => handleMasterVolume(masterVolume === 0 ? 1 : 0)}
            />
            <Slider
              className="soundboard-volume-slider"
              aria-label="Soundboard volume"
              min={0}
              max={100}
              value={Math.round(masterVolume * 100)}
              onChange={(v) => handleMasterVolume(v / 100)}
              showValue
              formatValue={(v) => `${v}%`}
            />
          </div>
        </div>
        {groups.map((group) => (
          <section key={group.key} className="soundboard-group" aria-label={group.label}>
            <h3 className="soundboard-group-label type-2xs">
              {group.by === null ? group.label : <>Added by <span className="type-as-typed">{group.by}</span></>}
            </h3>
            <ul className="soundboard-grid">
              {group.sounds.map((sound) => renderSound(sound, group.prefix))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
