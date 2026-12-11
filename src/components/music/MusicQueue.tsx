import { useShallow } from "zustand/react/shallow";
import { X } from "lucide-react";
import { useDisplayName } from "@/stores/chat/index.js";
import { useMusicStore } from "@/stores/music/index.js";
import { useAuthStore } from "@/stores/auth.js";
import type { MusicEntry } from "@/types/shared.js";
import { Badge, IconButton, RollingCount } from "@/components/ui/index.js";
import { glideFlow } from "@/lib/glideFlow.js";
import { YouTubeIcon } from "./SourceIcons.js";
import { artAt } from "./format.js";

/** A track added drops into place, one played or taken off slides back up out of it (glideFlow). */
const glideQueue = (list: HTMLElement | null) => (list ? glideFlow(list, { motion: "drop" }) : undefined);

const NOTHING: MusicEntry[] = [];

/** Who added a track, by the name the server shows (their nickname there). */
function AddedBy({ entry }: { entry: MusicEntry }) {
  return <>{useDisplayName(entry.addedBy, entry.addedByName)}</>;
}

/** Up next: everyone's additions in order, each with where it plays from and who added it. */
export function MusicQueue({ hasTrack }: { hasTrack: boolean }) {
  const { queue, remove } = useMusicStore(useShallow((s) => ({ queue: s.room?.queue ?? NOTHING, remove: s.remove })));
  const me = useAuthStore((s) => s.user?.id);

  return (
    <section className="music-queue" aria-labelledby="music-queue-title">
      <h3 id="music-queue-title" className="music-section-label type-2xs">
        Up next <RollingCount className="music-queue-count" value={queue.length} />
      </h3>
      {queue.length === 0 ? (
        <p className="music-queue-empty">
          {hasTrack ? "Nothing queued. Search to add tracks." : "Tracks you add appear here."}
        </p>
      ) : (
        <ol ref={glideQueue} className="music-list">
          {queue.map((entry) => (
            <li key={entry.id} className="music-row" data-glide="">
              {entry.art ? <img src={artAt(entry.art, 40)} alt="" className="music-row-art" /> : <span className="music-row-art" />}
              <div className="music-row-info">
                <span className="music-row-name">{entry.title}</span>
                <span className="music-row-detail">{entry.artist} · added by {entry.addedBy === me ? "you" : <AddedBy entry={entry} />}</span>
              </div>
              {entry.source === "youtube" ? (
                <span className="music-row-mark music-row-source" title="YouTube"><YouTubeIcon size={14} /></span>
              ) : entry.quality?.lossless && (
                <Badge className="music-row-mark">Lossless</Badge>
              )}
              <div className="music-row-actions">
                <IconButton size="sm" label={`Remove ${entry.title}`} icon={<X />} onClick={() => void remove(entry.id)} />
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
