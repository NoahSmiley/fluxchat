import { useAuthStore } from "@/stores/auth.js";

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
      </div>
    </div>
  );
}
