// First: the fetch guard must be in place before any store module runs.
import "./fetchGuard.js";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { applyTheme } from "@/lib/applyTheme.js";
// The app's stylesheets, in the app's order (src/main.tsx), so the fixture cascades like the app.
import "@fontsource-variable/inter/opsz.css";
import "@/styles/base.css";
import "@/styles/layout-main.css";
import "@/styles/layout-grid.css";
import "@/components/sidebar/styles/sidebar-server.css";
import "@/components/sidebar/styles/sidebar-channels.css";
import "@/components/sidebar/styles/sidebar-items.css";
import "@/components/chat/styles/chat-messages.css";
import "@/components/chat/styles/chat-context.css";
import "@/components/chat/styles/chat-editing.css";
import "@/components/chat/styles/search-bar.css";
import "@/components/chat/styles/search-results.css";
import "@/components/chat/styles/dm-members.css";
import "@/components/chat/styles/dm-usercard.css";
import "@/components/modals/styles/modals-base.css";
import "@/components/modals/styles/modals-specific.css";
import "@/components/voice/styles/voice-channel.css";
import "@/components/voice/styles/voice-controls.css";
import "@/components/voice/styles/voice-sidebar.css";
import "@/components/voice/styles/voice-rooms.css";
import "@/components/voice/styles/screen-share-viewer.css";
import "@/components/voice/styles/screen-share-controls.css";
import "@/components/voice/styles/go-live.css";
import "@/components/settings/styles/settings-layout.css";
import "@/components/settings/styles/settings-controls.css";
import "@/components/settings/styles/settings-appearance.css";
import "@/components/styles/emoji-picker.css";
import "@/components/styles/emoji-grid.css";
import "@/components/music/styles/music-player.css";
import "@/components/music/styles/music-controls.css";
import "@/components/music/styles/music-search.css";
import "@/components/music/styles/music-queue.css";
import "@/components/music/styles/soundboard-panel.css";
import "@/components/music/styles/soundboard-tab.css";
import "./fixture.css";
import { animateLevels, setFixedLevels } from "./levelDriver.js";
import { applyScene, readScene } from "./scenes.js";
import { VoiceFixture } from "./VoiceFixture.js";

/**
 * Dev-only fixture for the voice screens: the real components on fixture data, at
 * /src/dev/voice/index.html?scene=... (never part of a production build: vite builds index.html only).
 *
 * Nothing leaves this page: fetchGuard answers every /api request, and the store actions that would
 * join, leave or publish are local stand-ins (scenes.ts).
 */

const scene = readScene();
applyScene(scene);

const q = new URLSearchParams(location.search);
// ?theme=minimal previews a preset without saving it (the user's theme store is never written).
applyTheme({ activeTheme: { type: "preset", id: q.get("theme") === "minimal" ? "minimal" : "liminal" }, customThemes: [] });
const levels = q.get("levels");
if (levels === "animate") {
  animateLevels(["noah", "ada", "priya"]);
} else {
  // ?levels=noah:0.3,ada:0.8 holds levels; the default is two people speaking.
  const pairs = (levels ?? "noah:0.35,ada:0.85").split(",").filter(Boolean).map((p) => p.split(":"));
  setFixedLevels(Object.fromEntries(pairs.map(([id, v]) => [id, Number(v)])));
}

declare global {
  interface Window {
    __voiceFixture?: { setLevels: typeof setFixedLevels; animate: typeof animateLevels };
  }
}
window.__voiceFixture = { setLevels: setFixedLevels, animate: animateLevels };

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VoiceFixture scene={scene} />
  </StrictMode>,
);
