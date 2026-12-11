import { useState } from "react";
import { CircleAlert } from "lucide-react";
import { useAuthStore } from "@/stores/auth.js";
import { UPGRADE_TEXT } from "@/stores/password.js";
import { athionSignInUrl } from "@/lib/athion.js";
import { codeDigits, groupCode } from "@/lib/setup-code.js";
import { openExternal } from "@/lib/tauri.js";
import { Appear, Button, Input, SlideSwap, sideInOrder } from "@/components/ui/index.js";
import { FluxLogo } from "@/components/FluxLogo.js";

/** The two ways in, in the order the switch between them goes: the password, then a code. */
const SIGN_IN_ORDER = ["password", "code"];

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

/**
 * The Athion password, with an email or a username. The password stays on this computer: its
 * keys are worked out here (a moment's work, on purpose), and only what proves it goes to Athion.
 * The same keys then open the DM keys (src/stores/crypto.ts), so it isn't asked for twice.
 */
function PasswordSignIn() {
  const signingIn = useAuthStore((s) => s.signingIn);
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const ready = !!login.trim() && !!password;
  return (
    <form
      className="auth-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void useAuthStore.getState().passwordSignIn(login, password);
      }}
    >
      <Input
        className="auth-field"
        aria-label="Email or username"
        placeholder="Email or username"
        autoComplete="username"
        spellCheck={false}
        autoFocus
        value={login}
        disabled={signingIn}
        onChange={(e) => setLogin(e.target.value)}
      />
      <Input
        className="auth-field"
        type="password"
        aria-label="Password"
        placeholder="Password"
        autoComplete="current-password"
        value={password}
        disabled={signingIn}
        onChange={(e) => setPassword(e.target.value)}
      />
      <Button type="submit" variant="primary" size="lg" fullWidth loading={signingIn} disabled={!ready}>Sign in</Button>
      <p className="auth-progress" aria-live="polite">{signingIn ? "Checking your password. This takes a moment." : ""}</p>
    </form>
  );
}

/**
 * The code someone was given when they were added (src/lib/setup-code.ts): 12 digits, grouped as
 * they are typed, sent by themselves once the twelfth is in. It signs in with no browser.
 */
function CodeSignIn() {
  const { redeeming, redeemCode } = useAuthStore();
  const [digits, setDigits] = useState("");
  const [failed, setFailed] = useState(false);

  const send = async (code: string) => setFailed(!(await redeemCode(code)));

  return (
    <form
      className="auth-code-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (digits.length === 12) void send(digits);
      }}
    >
      <Input
        className="auth-code"
        aria-label="Your code"
        placeholder="Enter your code"
        inputMode="numeric"
        autoComplete="one-time-code"
        spellCheck={false}
        autoFocus
        value={groupCode(digits)}
        invalid={failed}
        disabled={redeeming}
        onChange={(e) => {
          const next = codeDigits(e.target.value);
          setDigits(next);
          setFailed(false);
          if (next.length === 12 && digits.length < 12) void send(next);
        }}
      />
      <Button type="submit" variant="primary" size="lg" fullWidth loading={redeeming} disabled={digits.length < 12}>
        Continue
      </Button>
    </form>
  );
}

export function LoginPage() {
  const error = useAuthStore((s) => s.error);
  const upgrade = useAuthStore((s) => s.upgrade);
  const busy = useAuthStore((s) => s.signingIn || s.redeeming);
  const [withCode, setWithCode] = useState(false);

  return (
    <div className="auth-page">
      <main className="auth-panel" aria-labelledby="auth-title">
        <FluxLogo size={44} className="auth-mark" />
        <h1 id="auth-title" className="auth-title type-3xl">Sign in to Flux</h1>

        {/* It drops in under the title, and slides back up once it's dealt with. */}
        <Appear show={!!upgrade || !!error}>
          {upgrade ? (
            <div className="auth-alert ui-drop" role="alert">
              <CircleAlert aria-hidden="true" />
              <div className="auth-alert-body">
                <span>{UPGRADE_TEXT}</span>
                <Button size="sm" variant="secondary" onClick={() => void openExternal(athionSignInUrl())}>Open athion.me</Button>
              </div>
            </div>
          ) : !!error && (
            <p className="auth-alert ui-drop" role="alert">
              <CircleAlert aria-hidden="true" />
              <span>{error}</span>
            </p>
          )}
        </Appear>

        {/* The code is the way forward from the password (it comes in from the right), and back. */}
        <SlideSwap swapKey={withCode ? "code" : "password"} from={sideInOrder(SIGN_IN_ORDER, "x")} className="auth-swap">
          {withCode ? <CodeSignIn /> : <PasswordSignIn />}
        </SlideSwap>
        <Button
          className="auth-switch"
          variant="ghost"
          fullWidth
          disabled={busy}
          onClick={() => {
            useAuthStore.getState().clearError();
            setWithCode(!withCode);
          }}
        >
          {withCode ? "Sign in with your password" : "Sign in with a code"}
        </Button>

        {import.meta.env.DEV && <LocalSignIn />}
      </main>
    </div>
  );
}
