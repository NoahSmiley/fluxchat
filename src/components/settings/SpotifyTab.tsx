import { useShallow } from "zustand/react/shallow";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { Button } from "@/components/ui/index.js";
import { SettingsError, SettingsRow, SettingsSection } from "./SettingsSection.js";

export function SpotifyTab() {
  const { account, startOAuthFlow, unlinkAccount, polling, oauthError } = useSpotifyStore(useShallow((s) => ({
    account: s.account, startOAuthFlow: s.startOAuthFlow, unlinkAccount: s.unlinkAccount,
    polling: s.polling, oauthError: s.oauthError,
  })));

  return (
    <SettingsSection label="Account">
      {account?.linked ? (
        <SettingsRow
          label={account.displayName || "Spotify account"}
          description="Linked. You can start group listening in any room."
        >
          <Button onClick={unlinkAccount}>Unlink</Button>
        </SettingsRow>
      ) : (
        <SettingsRow
          label="Not linked"
          description={polling
            ? "Finish signing in to Spotify in your browser. This page updates when you are done."
            : "Link a Spotify Premium account to listen together in rooms."}
          below={oauthError && <SettingsError>{oauthError}</SettingsError>}
        >
          <Button variant="primary" onClick={startOAuthFlow} loading={polling}>
            {polling ? "Waiting for Spotify" : "Link Spotify"}
          </Button>
        </SettingsRow>
      )}
    </SettingsSection>
  );
}
