import { VoiceChannelView } from "@/components/voice/VoiceChannelView.js";
import { SoundboardTab } from "@/components/music/SoundboardTab.js";
import { PopoutScreenShareView } from "@/components/popout/PopoutScreenShareView.js";
import { SERVER_ID } from "./fixtureData.js";
import type { Scene } from "./scenes.js";

/**
 * The real call components on fixture data (dev only, /src/dev/voice/index.html). The frame is
 * the main content area the call view gets in the app.
 */
export function VoiceFixture({ scene }: { scene: Scene }) {
  if (scene.name === "soundboard-settings") {
    return (
      <div className="vfx-settings">
        <div className="vfx-settings-nav" />
        <div className="vfx-settings-content">
          <h1 className="type-2xl vfx-settings-title">Soundboard</h1>
          <SoundboardTab serverId={SERVER_ID} />
        </div>
      </div>
    );
  }
  if (scene.name === "popout") {
    return (
      <div className="popout-container vfx-popout">
        <div className="titlebar" />
        <PopoutScreenShareView />
      </div>
    );
  }
  return (
    <div className="vfx-main">
      <VoiceChannelView />
    </div>
  );
}
