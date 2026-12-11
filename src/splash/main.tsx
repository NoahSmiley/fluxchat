import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { platform } from "@/components/ui/shortcut.js";
import { initThemeApplicator } from "@/lib/themes.js";
import { Splash, type SplashStep } from "./Splash.js";
import "@fontsource-variable/inter/opsz.css";
import "../styles/base.css";
import "./splash.css";

declare global {
  interface Window {
    /** How the shell hands the splash each step (src-tauri/src/updater/splash.rs). */
    __fluxSplash?: (step: SplashStep) => void;
  }
}

// The same tokens as the app, and the theme picked in it (its settings are this origin's too).
document.documentElement.dataset.platform = platform;
initThemeApplicator();

const root = createRoot(document.getElementById("splash")!);
const draw = (step: SplashStep) =>
  root.render(
    <StrictMode>
      <Splash step={step} current={__APP_VERSION__} />
    </StrictMode>,
  );
window.__fluxSplash = draw;
draw({ phase: "checking" });
