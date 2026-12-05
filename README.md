# Codex Control Center

**See project activity and AI quota in one local dashboard.**

An independent Windows app by **Pino** ([Pinokuo](https://github.com/Pinokuo)). OpenAI, Microsoft, and GitHub do not operate or endorse this project.

![Demo dashboard with quota bars and fictional Codex and Copilot projects](docs/demo-dashboard.png)

The screenshot uses fictional project names, account information, and quota readings.

## Quick start

1. Install Node.js 24 LTS, VS Code, and the Codex CLI on Windows. Sign in through Codex. The CLI must provide the stdio app-server with account, rate-limit, and thread list methods. Use a standard Windows account.
2. Download the source ZIP from [GitHub Releases](../../releases) and extract it to a writable folder. Git users can clone this repository. Compare the archive's SHA-256 with the value listed in the release using `Get-FileHash`.
3. Double-click [Launch.cmd](Launch.cmd) and keep its console open. The browser opens `http://127.0.0.1:4178`. No npm install is needed for Codex monitoring. You can run `node server.mjs` and open the same address manually.

The candidate was tested on Windows with Node.js 24 and Microsoft Edge. Connector behavior on other OSes, VS Code remote workspaces, and managed corporate installations varies. The workspace companion targets Chromium browsers. Its graphical integration was tested in Edge.

## What you can do

- See five-hour, weekly, and available Copilot monthly usage. The compact strip keeps graphical bars and reset times visible while you scroll. A failed quota refresh marks the previous Codex reading stale.
- Find projects by title, status, account, provider, or unread updates. Rename, group, hide, reorder, and change card density locally. **Conversations** shows the recorded task outcome and evidence. Expand the details to see IDs and grouping options.
- Click a project to use the registered VS Code folder handler. The card menu offers **Open in VS Code via executable** as a fallback. Link an ordinary ChatGPT conversation or project conversation to use **Open workspace**.
- Review eligible quota interruptions for supervised continuation. The dashboard can record your confirmation and show follow-up text. Send that text yourself in the original conversation. It can observe a subsequent turn in that conversation. A saved **Auto-resume** preference and **Show eligibility preview** do not submit turns.

### Status and quota

| Card color | Meaning |
| --- | --- |
| Blue | Running, with recent evidence |
| Green | Latest recorded task completed |
| Yellow | Waiting for input or approval when verified |
| Orange | Quota reached or task interrupted |
| Red | Recorded error or billing restriction |
| Purple | On hold |
| Gray | Status unavailable |

**Other account** is a separate badge. Matching local lifecycle records can establish a recorded outcome, but native turn-history queries and supervised recovery are scoped to the current account. An amber frame marks stale monitoring and includes the last verified time. A red outline with **New update** marks an actionable unreviewed transition. A historical billing outcome and the account’s current spending status appear separately. A completed turn does not mean the whole project is finished.

![Compact scrolling strip with all three fictional quota progress bars](docs/demo-sticky.png)

### Optional Copilot monthly allowance

Saved local Copilot chat and agent events are discovered independently of Codex. To add monthly usage, install the pinned optional Microsoft Copilot SDK with `npm ci --omit=dev --ignore-scripts`. With an existing GitHub CLI sign-in, run `node copilot-quota-client.mjs --bind`. Enter the GitHub.com login selected for Copilot in VS Code and compare the SDK reading with the Copilot status panel before saving. An unverified account or failed read leaves the metric unavailable. Monthly percentage and reset date are separate from recorded session usage. Rebind after switching accounts.

### Optional browser companion

1. In the Edge or Chrome profile where you use ChatGPT, open **Extensions**, turn on **Developer mode**, and choose **Load unpacked**. Select the [browser-companion](browser-companion/) folder. No administrator rights are needed. The companion accepts dashboard requests from `http://127.0.0.1:4178` only.
2. Paste a ChatGPT conversation link into a project card’s **Add ChatGPT link** dialog. Use **Open workspace** to reuse the existing ChatGPT tab and request the VS Code folder.
3. For optional side-by-side positioning, set VS Code’s `window.title` to `[CCC:${rootPath}] ${appName}`. The dashboard uses that marker to identify the exact local folder window. **Workspace layout** controls the ratio, side, and monitor. You can disable positioning independently. Reload the companion after upgrades.

## Updates and uninstall

Close the launcher and keep a local backup of your `data` folder. Extract the next release to a new directory and copy the saved `data` folder into it if you want to carry over settings. Reload the unpacked companion from the new directory. Roll back by launching the earlier folder with its own backup. Uninstall by closing the launcher, removing the unpacked extension, and removing the extracted app and its `data` folder once you no longer need them. Codex and VS Code keep their own data.

## Troubleshooting and limitations

- **The dashboard will not start.** Run `node --version` in a fresh terminal. Double-click `Launch.cmd` from the extracted directory. If `4178` is in use, close the previous launcher or set `CONTROL_CENTER_PORT` and open that exact loopback address. The companion works only on the default port.
- **Codex or VS Code isn't found.** Make sure the app is installed for your Windows account. Set `CONTROL_CENTER_CODEX` or `CONTROL_CENTER_VSCODE` to the full executable path if discovery fails. For an alternate Codex home use Codex’s `CODEX_HOME`. For an alternate VS Code `User` folder set `CONTROL_CENTER_COPILOT_USER_ROOT`.
- **A task is stale or unavailable.** The app cannot read live ownership from every Codex client, and a local session must have enough lifecycle evidence. An open window or missing terminal event does not establish that work is running. Standalone Copilot CLI, remote, and cloud activity can fall outside the scanned VS Code records.
- **Open workspace reports a positioning error.** Check the exact folder marker, companion profile, and monitor. Use the independent VS Code and ChatGPT actions if only one application needs attention.
- **Why is unattended recovery unavailable?** There is no verified owner-authoritative conditional start and included-only spending enforcement for this workflow. The app preserves supervised review. The roadmap prioritizes protocol compatibility, clearer diagnostics, and reevaluating unattended continuation when those upstream safeguards exist.

## Privacy, feedback, and support

See [privacy and data handling](PRIVACY.md), [security reporting](SECURITY.md), [contributing](CONTRIBUTING.md), and the [changelog](CHANGELOG.md). Report bugs and suggest features in [GitHub Issues](../../issues). Share synthetic examples or redacted steps.

Codex Control Center is free. If it helps, you can optionally [support Pino on Buy Me a Coffee](https://buymeacoffee.com/researchannotator).

Released under the [MIT license](LICENSE). See [third-party acknowledgments](THIRD_PARTY_NOTICES.md).
