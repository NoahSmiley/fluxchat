import { useEffect, useRef } from "react";
import { VoiceChannelView } from "@/components/voice/VoiceChannelView.js";
import { SoundboardTab } from "@/components/music/SoundboardTab.js";
import { PopoutScreenShareView, ScreenShareViewer } from "@/components/popout/PopoutScreenShareView.js";
import { SERVER_ID, screenStream } from "./fixtureData.js";
import type { Scene } from "./scenes.js";

/** The pop-out viewer showing the fake screen share. */
function LivePopout() {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = true;
    video.srcObject = screenStream();
    void video.play().catch(() => {});
  }, []);
  return <ScreenShareViewer videoRef={videoRef} sharerName="Tim Smiley" phase="live" />;
}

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
  if (scene.name === "popout" || scene.name === "popout-waiting") {
    return (
      <div className="popout-container vfx-popout">
        <div className="titlebar" />
        {scene.name === "popout" ? <LivePopout /> : <PopoutScreenShareView />}
      </div>
    );
  }
  return (
    <div className="vfx-main">
      <VoiceChannelView />
    </div>
  );
}
