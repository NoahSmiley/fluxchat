// Review 4 (R4-8): does a flood of anonymous Flux sign-ins use up the Athion budget that a key
// change's approval needs? Runs Athion's own functions (athion 2eb079a with the reauth-r3b patch,
// in a clone) and picks the budget the way its src/app/api/auth/ide/initiate/route.ts does.
// Run: node scripts/review4-athion-budget.mts <path to that athion clone>
// Observed 2026-12-07: {"anonymousSignInsTaken":300,"removalApprovalStarts":false,"realSignInStarts":false}
// (Flux's side: crates/server/src/routes/auth/sso.rs sso_initiate takes anyone, has no limit, and
// since 8b071e8 asks with ATHION_APP_SECRET; sso_reauth_start asks the same endpoint with it.)
const clone = process.argv[2];
const { appShowingSecret, APP_INITIATE_PER_MINUTE, INITIATE_PER_ADDRESS_PER_MINUTE } = await import(`${clone}/src/lib/ide-auth.ts`);
const { checkRateLimit, clientIp } = await import(`${clone}/src/lib/rate-limit.ts`);

const secret = "f".repeat(64);
process.env.IDE_APP_SECRET_FLUX = secret;

/** initiate/route.ts: an app's own server is counted against the app, anyone else against its address. */
function budget(request: Request): boolean {
  const app = appShowingSecret(request);
  const limit = app
    ? checkRateLimit(`ide-initiate:app:${app}`, APP_INITIATE_PER_MINUTE, 60_000)
    : checkRateLimit(`ide-initiate:ip:${clientIp(request)}`, INITIATE_PER_ADDRESS_PER_MINUTE, 60_000);
  return limit.ok;
}

/** What the Flux server sends Athion: since 8b071e8 every sign-in carries the app secret, like re-auth codes. */
const fromFluxServer = () =>
  new Request("https://www.athion.me/api/auth/ide/initiate", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "x-forwarded-for": "198.51.100.10" },
  });

// Anyone on the internet: POST https://flux.athion.me/api/auth/sso/initiate, no sign-in, 300 times
// in a minute (Flux's sso_initiate has no limit of its own and forwards each one).
let signIns = 0;
for (let i = 0; i < 300; i++) if (budget(fromFluxServer())) signIns++;
// Then Alice, removing her stolen laptop: Flux's sso_reauth_start asks Athion for a re-auth code.
const removalApproval = budget(fromFluxServer());
// And a real sign-in in the same minute.
const realSignIn = budget(fromFluxServer());
console.log(JSON.stringify({ anonymousSignInsTaken: signIns, removalApprovalStarts: removalApproval, realSignInStarts: realSignIn }));
