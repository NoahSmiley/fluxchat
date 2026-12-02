import { useShallow } from "zustand/react/shallow";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { SettingsCard, SettingsRow } from "./SettingsCard.js";

export function SpotifyTab() {
  const { account, startOAuthFlow, unlinkAccount, polling, oauthError } = useSpotifyStore(useShallow((s) => ({
    account: s.account, startOAuthFlow: s.startOAuthFlow, unlinkAccount: s.unlinkAccount,
    polling: s.polling, oauthError: s.oauthError,
  })));

  return (
    <SettingsCard title="Spotify Integration" description="Link your account for group listening sessions in voice channels.">
      {account?.linked ? (
        <SettingsRow label={account.displayName || "Spotify Account"} description="Your Spotify account is linked">
          <button className="btn-small btn-danger" onClick={unlinkAccount}>Unlink</button>
        </SettingsRow>
      ) : (
        <SettingsRow label="Connect Spotify" description="Required for music playback (Premium needed)">
          <button className="btn-spotify" onClick={startOAuthFlow} disabled={polling}>
            {polling ? "Waiting..." : "Link Spotify"}
          </button>
          {oauthError && <span className="settings-row-error">{oauthError}</span>}
        </SettingsRow>
      )}
    </SettingsCard>
  );
}
