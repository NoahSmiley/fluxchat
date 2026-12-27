import { PASSWORD_RISKS } from "@/lib/password/rules.js";
import "./dm-keys.css";

/** What someone accepts with a password, said wherever one is chosen or changed (docs/E2EE.md). */
export function PasswordRisks() {
  return (
    <ul className="dm-keys-risks" aria-label="Good to know">
      {PASSWORD_RISKS.map((risk) => <li key={risk}>{risk}</li>)}
    </ul>
  );
}
