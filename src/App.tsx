import { lazy, Suspense, useEffect } from "react";
import { Routes, Route, Navigate } from "react-router-dom";
import { useAuthStore } from "./stores/auth.js";
import { prefetchEmojiFavorites } from "./lib/emojiCache.js";
import { isTauri } from "./lib/tauri.js";
import { LoginPage } from "./pages/LoginPage.js";
import { SpotifyCallback } from "./pages/SpotifyCallback.js";
import { MainLayout } from "./layouts/MainLayout.js";
import { Titlebar } from "./components/Titlebar.js";
import { UpdateToast } from "./components/UpdateToast.js";
import { Spinner } from "./components/ui/index.js";

/** Every UI primitive in every state, for checking visuals. Dev builds only; tree-shaken from production. */
const UIShowcase = import.meta.env.DEV ? lazy(() => import("./dev/UIShowcase.js")) : null;
/** The shell (rail, sidebar, rooms, voice panel, toasts) from fixture data. Dev builds only. */
const ShellFixture = import.meta.env.DEV ? lazy(() => import("./layouts/ShellFixture.js")) : null;
/** The real chat components on local fixture data, every chat state. Dev builds only. */
const ChatFixture = import.meta.env.DEV ? lazy(() => import("./dev/ChatFixture.js")) : null;

export function App() {
  const signedIn = useAuthStore((s) => !!s.user);
  const userId = useAuthStore((s) => s.user?.id);
  const loading = useAuthStore((s) => s.loading);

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
      <div className="app-shell">
        <div className="layout-empty"><Spinner size={20} label="Loading Flux" /></div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <Titlebar />
      <div className="app-body">
        <Routes>
          <Route path="/login" element={signedIn ? <Navigate to="/" /> : <LoginPage />} />
          <Route path="/spotify-callback" element={<SpotifyCallback />} />
          {UIShowcase && <Route path="/__ui" element={<Suspense><UIShowcase /></Suspense>} />}
          {ShellFixture && <Route path="/__shell" element={<Suspense><ShellFixture /></Suspense>} />}
          {ChatFixture && <Route path="/__chat" element={<Suspense><ChatFixture /></Suspense>} />}
          <Route path="/*" element={signedIn ? <MainLayout /> : <Navigate to="/login" />} />
        </Routes>
        {isTauri && <UpdateToast />}
      </div>
    </div>
  );
}
