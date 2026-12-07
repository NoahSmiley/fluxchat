import { useEffect, useState } from "react";
import type { Sticker } from "@/types/shared.js";
import { isSetLoaded, loadWholeSet } from "@/lib/stickers.js";
import { stickerUrl, useStickerServerId, useStickerStore } from "@/stores/stickers.js";
import { Tooltip } from "@/components/ui/index.js";
import "./stickers.css";

/** A sticker message's box: 160px on its long side (sharp on 2x screens), 64 in search results. */
const SIZE = 160;
const COMPACT = 64;

function boxOf(sticker: Sticker | undefined, side: number) {
  if (!sticker || sticker.width <= 0 || sticker.height <= 0) return { width: side, height: side };
  const scale = side / Math.max(sticker.width, sticker.height);
  return { width: Math.round(sticker.width * scale), height: Math.round(sticker.height * scale) };
}

/**
 * In a DM, true once every image of the set has been asked for and has settled, so the server never
 * sees one sticker's image asked for alone (lib/stickers.ts). Elsewhere, true at once.
 */
function useShowable(dm: boolean, serverId: string | null, set: Sticker[] | undefined): boolean {
  const [loaded, setLoaded] = useState(() => !!set && isSetLoaded(set));
  useEffect(() => {
    if (!dm || !serverId || !set) return;
    let live = true;
    loadWholeSet(serverId, set).then(() => {
      if (live) setLoaded(true);
    });
    return () => {
      live = false;
    };
  }, [dm, serverId, set]);
  return !dm || loaded;
}

/**
 * A message that is a sticker: the image alone, no card, its name on hover. A sticker no longer in
 * the set says "Sticker", muted.
 */
export function StickerMessage({ id, compact = false, dm = false }: { id: string; compact?: boolean; dm?: boolean }) {
  const serverId = useStickerServerId();
  const set = useStickerStore((s) => (serverId ? s.sets[serverId] : undefined));
  useEffect(() => {
    if (serverId && !set) useStickerStore.getState().load(serverId).catch(() => {});
  }, [serverId, set]);
  const sticker = set?.find((s) => s.id === id);
  const showable = useShowable(dm, serverId, set);

  if (set && !sticker) return <span className="msg-sticker-gone">Sticker</span>;
  const box = boxOf(sticker, compact ? COMPACT : SIZE);
  const frame = (
    <span className="msg-sticker" style={box} data-state={sticker && showable ? "shown" : "loading"}>
      {sticker && showable && (
        <img src={stickerUrl(sticker)} alt={`Sticker: ${sticker.name}`} width={box.width} height={box.height} draggable={false} />
      )}
    </span>
  );
  return sticker ? <Tooltip content={sticker.name} delay={300}>{frame}</Tooltip> : frame;
}
