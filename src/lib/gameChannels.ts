import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import minecraftLogo from "@/assets/games/minecraft-logo.png";

/** A built-in channel with its own UI, listed in every server's Games section. */
export interface GameChannelDef {
  /** "game:<slug>"; used as the channel id when it's selected. */
  id: string;
  name: string;
  iconImage: string;
  component: LazyExoticComponent<ComponentType>;
}

export const GAME_CHANNELS: GameChannelDef[] = [
  {
    id: "game:minecraft",
    name: "Minecraft",
    iconImage: minecraftLogo,
    component: lazy(() => import("@/components/games/minecraft/MinecraftChannel.js")),
  },
];

export const GAME_CHANNEL_MAP = new Map(GAME_CHANNELS.map((g) => [g.id, g]));

export function isGameChannel(channelId: string): boolean {
  return GAME_CHANNEL_MAP.has(channelId);
}
