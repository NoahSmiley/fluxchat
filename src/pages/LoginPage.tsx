import { useEffect, useRef, useState } from "react";
import { CircleAlert } from "lucide-react";
import { useAuthStore } from "@/stores/auth.js";
import type { CodePurpose } from "@/lib/api/index.js";
import { codeDigits, groupCode } from "@/lib/account-code.js";
import { MIN_PASSWORD_LENGTH, newPasswordError } from "@/lib/password/rules.js";
import { Appear, Button, Input, SlideSwap, sideInOrder } from "@/components/ui/index.js";
import { PasswordRisks } from "@/components/dm-keys/PasswordRisks.js";
import { FluxLogo } from "@/components/FluxLogo.js";

/** The steps, in the order they go: the password, or a code and then what it is for. */
const STEPS = ["password", "code", "choose"];

/** Dev builds only: sign in with only a name, against a server started with a `test-` secret. */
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
 * The username and password. The password stays on this computer: its keys are worked out here (a
 * moment's work, on purpose), and only what proves it goes to the server. The same keys then open
 * the DM keys (src/stores/crypto.ts), so it isn't asked for twice.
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
        aria-label="Username"
        placeholder="Username"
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
 * The code someone was given (src/lib/account-code.ts): 12 digits, grouped as they are typed,
 * looked up by themselves once the twelfth is in. What it is for decides the next step.
 */
function CodeStep({ onCode }: { onCode: (code: string, purpose: CodePurpose) => void }) {
  const { checkingCode, checkCode } = useAuthStore();
  const [digits, setDigits] = useState("");
  const [failed, setFailed] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  // The field is off while the code is looked up, which takes the cursor out of it.
  useEffect(() => {
    if (failed && !checkingCode) field.current?.focus();
  }, [failed, checkingCode]);

  const send = async (code: string) => {
    const purpose = await checkCode(code);
    setFailed(!purpose);
    if (purpose) onCode(code, purpose);
  };

  return (
    <form
      className="auth-code-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (digits.length === 12) void send(digits);
      }}
    >
      <Input
        ref={field}
        className="auth-code"
        aria-label="Your code"
        placeholder="Enter your code"
        inputMode="numeric"
        autoComplete="one-time-code"
        spellCheck={false}
        autoFocus
        value={groupCode(digits)}
        invalid={failed}
        disabled={checkingCode}
        onChange={(e) => {
          const next = codeDigits(e.target.value);
          setDigits(next);
          setFailed(false);
          if (next.length === 12 && digits.length < 12) void send(next);
        }}
      />
      <Button type="submit" variant="primary" size="lg" fullWidth loading={checkingCode} disabled={digits.length < 12}>
        Continue
      </Button>
    </form>
  );
}

/**
 * What a code leads to: a username and password for an invite, or the new password of the account
 * a password code names. The code is used only when this goes through.
 */
function ChooseStep({ code, purpose }: { code: string; purpose: CodePurpose }) {
  const signingIn = useAuthStore((s) => s.signingIn);
  const joining = purpose.kind === "invite";
  const [name, setName] = useState(joining ? "" : purpose.username);
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const ready = !!name.trim() && !!password && !!repeat;
  return (
    <form
      className="auth-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || signingIn) return;
        const wrong = newPasswordError(password, repeat, name);
        if (wrong) useAuthStore.setState({ error: wrong });
        else void useAuthStore.getState().redeemCode(code, purpose, name, password);
      }}
    >
      <Input
        className="auth-field"
        aria-label="Username"
        placeholder="Username"
        autoComplete="username"
        spellCheck={false}
        autoFocus={joining}
        value={name}
        readOnly={!joining}
        disabled={signingIn}
        onChange={(e) => setName(e.target.value)}
      />
      <Input
        className="auth-field"
        type="password"
        aria-label="New password"
        placeholder={`Password, at least ${MIN_PASSWORD_LENGTH} characters`}
        autoComplete="new-password"
        autoFocus={!joining}
        value={password}
        disabled={signingIn}
        onChange={(e) => setPassword(e.target.value)}
      />
      <Input
        className="auth-field"
        type="password"
        aria-label="Repeat the password"
        placeholder="Repeat the password"
        autoComplete="new-password"
        value={repeat}
        disabled={signingIn}
        onChange={(e) => setRepeat(e.target.value)}
      />
      <PasswordRisks />
      <Button type="submit" variant="primary" size="lg" fullWidth loading={signingIn} disabled={!ready}>
        {joining ? "Create account" : "Set password"}
      </Button>
      <p className="auth-progress" aria-live="polite">{signingIn ? "Working out your password's keys. This takes a moment." : ""}</p>
    </form>
  );
}

type Step = { at: "password" } | { at: "code" } | { at: "choose"; code: string; purpose: CodePurpose };

function title(step: Step): string {
  if (step.at !== "choose") return "Sign in to Flux";
  return step.purpose.kind === "invite" ? "Create your account" : "Choose a new password";
}

export function LoginPage() {
  const error = useAuthStore((s) => s.error);
  const busy = useAuthStore((s) => s.signingIn || s.checkingCode);
  const [step, setStep] = useState<Step>({ at: "password" });
  const go = (next: Step) => {
    useAuthStore.getState().clearError();
    setStep(next);
  };

  return (
    <div className="auth-page">
      <main className="auth-panel" aria-labelledby="auth-title">
        <FluxLogo size={44} className="auth-mark" />
        <h1 id="auth-title" className="auth-title type-3xl">{title(step)}</h1>

        {/* It drops in under the title, and slides back up once it's dealt with. */}
        <Appear show={!!error}>
          {!!error && (
            <p className="auth-alert ui-drop" role="alert">
              <CircleAlert aria-hidden="true" />
              <span>{error}</span>
            </p>
          )}
        </Appear>

        {/* Each step comes in from the right, and going back from the left. */}
        <SlideSwap swapKey={step.at} from={sideInOrder(STEPS, "x")} className="auth-swap">
          {step.at === "password" && <PasswordSignIn />}
          {step.at === "code" && <CodeStep onCode={(code, purpose) => go({ at: "choose", code, purpose })} />}
          {step.at === "choose" && <ChooseStep code={step.code} purpose={step.purpose} />}
        </SlideSwap>
        <Button
          className="auth-switch"
          variant="ghost"
          fullWidth
          disabled={busy}
          onClick={() => go({ at: step.at === "password" ? "code" : "password" })}
        >
          {step.at === "password" ? "I have a code" : "Sign in with your password"}
        </Button>

        {import.meta.env.DEV && <LocalSignIn />}
      </main>
    </div>
  );
}
