import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./App.js";
import { PopoutApp } from "./PopoutApp.js";
import { isPopout } from "./lib/broadcast.js";
import { initThemeApplicator } from "./lib/themes.js";
import { platform } from "./components/ui/index.js";
import { prefetchServers } from "./stores/chat/index.js";
import { prepareAudioContext } from "./lib/audioContext.js";
import { routeDocumentMedia } from "./lib/audioOutput.js";
// Inter, bundled (never fetched): weight and optical-size axes, so display sizes get the tighter cut.
import "@fontsource-variable/inter/opsz.css";
import "./styles/base.css";
import "./styles/layout-main.css";
import "./styles/layout-grid.css";
import "./styles/layout-auth.css";
import "./styles/layout-toasts.css";
import "./components/sidebar/styles/sidebar-server.css";
import "./components/sidebar/styles/sidebar-channels.css";
import "./components/sidebar/styles/sidebar-items.css";
import "./components/chat/styles/chat-messages.css";
import "./components/chat/styles/chat-context.css";
import "./components/chat/styles/chat-editing.css";
import "./components/chat/styles/search-bar.css";
import "./components/chat/styles/search-results.css";
import "./components/chat/styles/dm-usercard.css";
import "./components/modals/styles/modals-specific.css";
import "./components/voice/styles/voice-channel.css";
import "./components/voice/styles/voice-controls.css";
import "./components/voice/styles/voice-sidebar.css";
import "./components/voice/styles/voice-rooms.css";
import "./components/voice/styles/screen-share-viewer.css";
import "./components/voice/styles/screen-share-controls.css";
import "./components/voice/styles/go-live.css";
import "./components/settings/styles/settings-layout.css";
import "./components/settings/styles/settings-controls.css";
import "./components/settings/styles/settings-appearance.css";
import "./components/styles/emoji-picker.css";
import "./components/styles/emoji-grid.css";
import "./components/music/styles/music-player.css";
import "./components/music/styles/music-controls.css";
import "./components/music/styles/music-search.css";
import "./components/music/styles/music-queue.css";
import "./components/music/styles/soundboard-panel.css";
import "./components/music/styles/soundboard-tab.css";
// Platform chrome keys off this: native scrollbars on macOS, the app's own on Windows (base.css).
document.documentElement.dataset.platform = platform;
initThemeApplicator();
// The main window's first screen needs the server list; ask for it alongside the session check.
// Its one AudioContext is made once the first screen is up (lib/audioContext.ts).
// Its sound plays on the output device chosen for voice (lib/audioOutput.ts).
if (!isPopout()) {
  prefetchServers();
  prepareAudioContext();
  routeDocumentMedia();
}

// Prevent mouse back/forward buttons from navigating in the webview
window.addEventListener("mouseup", (e) => {
  if (e.button === 3 || e.button === 4) e.preventDefault();
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {isPopout() ? (
      <PopoutApp />
    ) : (
      <BrowserRouter>
        <App />
      </BrowserRouter>
    )}
  </StrictMode>
);
