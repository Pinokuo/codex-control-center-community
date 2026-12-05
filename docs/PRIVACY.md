# Privacy and data handling

The dashboard server binds only to IPv4 loopback. It checks Host and Origin, uses same-origin JSON for mutations, and serves local assets with restrictive browser headers. It has no telemetry, advertising, remote asset loads, or dashboard accounts. Anyone with sufficient access to the same Windows account or local machine is outside the localhost trust boundary. Keep the listener local and avoid exposing it through a proxy or port forward.

The app reads Codex account and quota metadata and turn summaries via its installed app-server. It reads bounded Codex lifecycle logs and mapped VS Code Copilot records to derive status. It does not write those files or expose raw transcripts through the dashboard. The dashboard displays titles, paths, account metadata and usage records. Treat screenshots and browser captures as private unless created from fixtures.

Your `data` folder can contain project paths, conversation identifiers, saved ChatGPT URLs, account fingerprints, and recovery preferences. Files inherit the permissions of the containing directory. Back up or share this folder only as you would other personal configuration.

The optional Copilot SDK uses the existing GitHub CLI sign-in for read-only identity and quota requests. The helper does not request, store, or return a raw token. The optional browser companion uses ChatGPT tab URLs to find or open a link that you explicitly selected. It never uses page contents or cookies. The companion relies on the default dashboard origin and refuses messages from other origins, subframes, and incognito tabs.

Codex, GitHub Copilot, VS Code, and your browser follow their respective service settings and policies. Optional links to GitHub, ChatGPT, and Buy Me a Coffee contact those websites when you choose to open them. The support link sends no referrer.
