import { useEffect } from "react";
import { Routes, Route, Navigate } from "react-router-dom";
import { useAuthStore } from "./stores/auth.js";
import { useUIStore } from "./stores/ui.js";
import { prefetchEmojiFavorites } from "./lib/emojiCache.js";
import { isTauri } from "./lib/tauri.js";
import { LoginPage } from "./pages/LoginPage.js";
import { SpotifyCallback } from "./pages/SpotifyCallback.js";
import { MainLayout } from "./layouts/MainLayout.js";
import { Titlebar } from "./components/Titlebar.js";
import { UpdateToast } from "./components/UpdateToast.js";

export function App() {
  const signedIn = useAuthStore((s) => !!s.user);
  const userId = useAuthStore((s) => s.user?.id);
  const loading = useAuthStore((s) => s.loading);
  const appBorderStyle = useUIStore((s) => s.appBorderStyle);

  // The app supplies its own context menus; never show the webview's.
  useEffect(() => {
    const suppress = (e: MouseEvent) => e.preventDefault();
    document.addEventListener("contextmenu", suppress);
    return () => document.removeEventListener("contextmenu", suppress);
  }, []);

  useEffect(() => {
    if (userId) prefetchEmojiFavorites();
  }, [userId]);

  if (loading) {
    return (
      <div className="loading-screen">
        <div className="loading-spinner" />
      </div>
    );
  }

  return (
    <div className={`app-shell ${appBorderStyle !== "none" ? `app-border-${appBorderStyle}` : ""}`}>
      <Titlebar />
      <div className="app-body">
        <Routes>
          <Route path="/login" element={signedIn ? <Navigate to="/" /> : <LoginPage />} />
          <Route path="/spotify-callback" element={<SpotifyCallback />} />
          <Route path="/*" element={signedIn ? <MainLayout /> : <Navigate to="/login" />} />
        </Routes>
        {isTauri && <UpdateToast />}
      </div>
    </div>
  );
}
