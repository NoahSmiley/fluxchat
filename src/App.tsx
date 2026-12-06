import { useEffect } from "react";
import { Routes, Route, Navigate } from "react-router-dom";
import { useAuthStore } from "./stores/auth.js";
import { prefetchEmojiFavorites } from "./lib/emojiCache.js";
import { LoginPage } from "./pages/LoginPage.js";
import { MainLayout } from "./layouts/MainLayout.js";
import { Titlebar } from "./components/Titlebar.js";
import { UpdateToast } from "./components/UpdateToast.js";
import { Spinner } from "./components/ui/index.js";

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

  // The titlebar shows from the first frame, so the window can be moved and closed while the
  // session check runs (it gives up after 10 seconds: stores/auth.ts).
  return (
    <div className="app-shell">
      <Titlebar />
      <div className="app-body">
        {loading ? (
          <div className="layout-empty"><Spinner size={20} label="Loading Flux" /></div>
        ) : (
          <>
            <Routes>
              <Route path="/login" element={signedIn ? <Navigate to="/" /> : <LoginPage />} />
              <Route path="/*" element={signedIn ? <MainLayout /> : <Navigate to="/login" />} />
            </Routes>
            <UpdateToast />
          </>
        )}
      </div>
    </div>
  );
}
