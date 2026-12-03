import { useState } from "react";
import { CircleAlert } from "lucide-react";
import { useAuthStore } from "@/stores/auth.js";
import { Button, Input, Spinner } from "@/components/ui/index.js";
import { FluxLogo } from "@/components/FluxLogo.js";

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
      <div className="auth-local-label type-2xs">Development</div>
      <div className="auth-local-row">
        <Input
          className="auth-local-input"
          aria-label="Username"
          placeholder="Username"
          autoComplete="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
        <Button type="submit" variant="ghost" disabled={!name}>Sign in locally (dev)</Button>
      </div>
    </form>
  );
}

export function LoginPage() {
  const { error, ssoPolling, startSSO, cancelSSO } = useAuthStore();

  return (
    <div className="auth-page">
      <main className="auth-panel" aria-labelledby="auth-title">
        <FluxLogo size={44} className="auth-mark" />
        <h1 id="auth-title" className="auth-title type-3xl">Sign in to Flux</h1>
        <p className="auth-subtitle">Use your Athion account to continue.</p>

        {error && (
          <p className="auth-alert" role="alert">
            <CircleAlert aria-hidden="true" />
            <span>{error}</span>
          </p>
        )}

        {ssoPolling ? (
          <div className="auth-waiting" aria-live="polite">
            <div className="auth-waiting-line">
              <Spinner size={16} label="Waiting for sign-in" />
              <span>Finish signing in in your browser, then come back here.</span>
            </div>
            <Button variant="secondary" size="lg" fullWidth onClick={cancelSSO}>Cancel</Button>
          </div>
        ) : (
          <Button variant="primary" size="lg" fullWidth onClick={startSSO}>Sign in with Athion</Button>
        )}

        {import.meta.env.DEV && !ssoPolling && <LocalSignIn />}
      </main>
    </div>
  );
}
