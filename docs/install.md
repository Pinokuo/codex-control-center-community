# Installation and updates

## Quick start

1. Install Node.js 24 LTS, VS Code, and the Codex CLI on Windows. Sign in through Codex. The CLI must provide the stdio app-server with account, rate-limit, and thread list methods. Use a standard Windows account.
2. Download the source ZIP from [GitHub Releases](../../releases) and extract it to a writable folder. Git users can clone this repository. Compare the archive's SHA-256 with the value listed in the release using `Get-FileHash`.
3. Double-click [Launch.cmd](../Launch.cmd) and keep its console open. The browser opens `http://127.0.0.1:4178`. No npm install is needed for Codex monitoring. You can run `node src/server.mjs` and open the same address manually.

The candidate was tested on Windows with Node.js 24 and Microsoft Edge. Connector behavior on other OSes, VS Code remote workspaces, and managed corporate installations varies. The workspace companion targets Chromium browsers. Its graphical integration was tested in Edge.

### Optional Copilot monthly allowance

Saved local Copilot chat and agent events are discovered independently of Codex. To add monthly usage, install the pinned optional Microsoft Copilot SDK with `npm ci --omit=dev --ignore-scripts`. With an existing GitHub CLI sign-in, run `node src/copilot-quota-client.mjs --bind`. Enter the GitHub.com login selected for Copilot in VS Code and compare the SDK reading with the Copilot status panel before saving. An unverified account or failed read leaves the metric unavailable. Monthly percentage and reset date are separate from recorded session usage. Rebind after switching accounts.

### Optional browser companion

1. In the Edge or Chrome profile where you use ChatGPT, open **Extensions**, turn on **Developer mode**, and choose **Load unpacked**. Select the [browser-companion](../src/browser-companion/) folder. No administrator rights are needed. The companion accepts dashboard requests from `http://127.0.0.1:4178` only.
2. Paste a ChatGPT conversation link into a project card’s **Add ChatGPT link** dialog. Use **Open workspace** to reuse the existing ChatGPT tab and request the VS Code folder.
3. For optional side-by-side positioning, set VS Code’s `window.title` to `[CCC:${rootPath}] ${appName}`. The dashboard uses that marker to identify the exact local folder window. **Workspace layout** controls the ratio, side, and monitor. You can disable positioning independently. Reload the companion after upgrades.

## Updates and uninstall

Close the launcher and keep a local backup of your `data` folder. Extract the next release to a new directory and copy the saved `data` folder into it if you want to carry over settings. Reload the unpacked companion from the new directory. Roll back by launching the earlier folder with its own backup. Uninstall by closing the launcher, removing the unpacked extension, and removing the extracted app and its `data` folder once you no longer need them. Codex and VS Code keep their own data.
