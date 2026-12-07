import type { WSServerEventOf } from "@/types/shared.js";
import { gateway } from "@/lib/ws.js";
import { keepSetLoaded } from "@/lib/stickers.js";
import { useStickerStore } from "@/stores/stickers.js";

function reload(serverId: string) {
  useStickerStore.getState().load(serverId).then((stickers) => keepSetLoaded(serverId, stickers), () => {});
}

/**
 * The server's sticker set changed (an upload, a rename, a delete): a set this app has loaded is
 * loaded again, so open pickers and messages show the change at once.
 */
export function handleStickersChanged({ serverId }: WSServerEventOf<"stickers_changed">) {
  if (serverId in useStickerStore.getState().sets) reload(serverId);
}

// Changes made while the gateway was down weren't heard: load the sets again on reconnect.
gateway.onConnect(() => {
  for (const serverId of Object.keys(useStickerStore.getState().sets)) reload(serverId);
});
