// Review 4 (R4-8): does a flood of anonymous Flux sign-ins use up the Athion budget that a key
// change's approval needs? Runs Athion's own takeInitiateBudget (src/lib/ide-auth.ts), the
// function its src/app/api/auth/ide/initiate/route.ts counts every request with (athion 2eb079a
// with the reauth-r4 patch, in a clone).
// Run: node scripts/review4-athion-budget.mts <path to that athion clone>
// Observed 2026-12-07 with reauth-r3b (one app budget for sign-ins and re-auth codes, the choice
// re-implemented here): {"anonymousSignInsTaken":300,"removalApprovalStarts":false,"realSignInStarts":false}
// With reauth-r4 (re-auth codes counted apart): {"anonymousSignInsTaken":300,"removalApprovalStarts":true,"realSignInStarts":false}
// (Flux's side: crates/server/src/routes/auth/sso.rs sso_initiate takes anyone, has no limit, and
// since 8b071e8 asks with ATHION_APP_SECRET; sso_reauth_start asks the same endpoint with it.)
import { registerHooks } from "node:module";

// Athion's sources import each other without a file extension, as Next and tsx allow; plain node
// needs one, so a relative import that isn't found is tried again as .ts.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      if (!specifier.startsWith(".")) throw e;
      return nextResolve(`${specifier}.ts`, context);
    }
  },
});

const clone = process.argv[2];
const { takeInitiateBudget } = await import(`${clone}/src/lib/ide-auth.ts`);

const secret = "f".repeat(64);
process.env.IDE_APP_SECRET_FLUX = secret;

/** initiate/route.ts: counts the request against its budget, by whether it asks for a re-auth code. */
const budget = (request: Request, reauth: boolean): boolean => takeInitiateBudget(request, reauth).ok;

/** What the Flux server sends Athion: since 8b071e8 every sign-in carries the app secret, like re-auth codes. */
const fromFluxServer = () =>
  new Request("https://www.athion.me/api/auth/ide/initiate", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "x-forwarded-for": "198.51.100.10" },
  });

// Anyone on the internet: POST https://flux.athion.me/api/auth/sso/initiate, no sign-in, 300 times
// in a minute (Flux's sso_initiate has no limit of its own and forwards each one).
let signIns = 0;
for (let i = 0; i < 300; i++) if (budget(fromFluxServer(), false)) signIns++;
// Then Alice, removing her stolen laptop: Flux's sso_reauth_start asks Athion for a re-auth code.
const removalApproval = budget(fromFluxServer(), true);
// And a real sign-in in the same minute.
const realSignIn = budget(fromFluxServer(), false);
console.log(JSON.stringify({ anonymousSignInsTaken: signIns, removalApprovalStarts: removalApproval, realSignInStarts: realSignIn }));
