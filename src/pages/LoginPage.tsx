import { useState } from "react";
import { useAuthStore } from "@/stores/auth.js";

/** Dev builds only: sign in without Athion against a server started with a `test-` secret. */
function LocalSignIn() {
  const localSignIn = useAuthStore((s) => s.localSignIn);
  const [username, setUsername] = useState("");
  const name = username.trim();
  return (
    <form
      className="auth-local"
      onSubmit={(e) => {
        e.preventDefault();
        if (name) void localSignIn(name);
      }}
    >
      <input type="text" placeholder="Username" value={username} onChange={(e) => setUsername(e.target.value)} />
      <button type="submit" className="auth-btn-cancel" disabled={!name}>Sign in locally (dev)</button>
    </form>
  );
}

export function LoginPage() {
  const { error, ssoPolling, startSSO, cancelSSO } = useAuthStore();

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-logo">
          <img src="/flux-icon.svg" alt="" width={56} height={56} />
        </div>
        <h1>Welcome to Flux</h1>
        <p className="auth-subtitle">Sign in to continue</p>

        {error && <div className="auth-error">{error}</div>}

        {ssoPolling ? (
          <div className="auth-polling">
            <div className="loading-spinner" />
            <p className="auth-polling-text">Complete sign-in in your browser, then return here.</p>
            <button className="auth-btn-cancel" onClick={cancelSSO}>Cancel</button>
          </div>
        ) : (
          <button className="auth-btn-sign-in" onClick={startSSO}>Sign in with Athion</button>
        )}
        {import.meta.env.DEV && !ssoPolling && <LocalSignIn />}
      </div>
    </div>
  );
}
