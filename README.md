# Codex Control Center

**See project activity and AI quota in one local dashboard.**

[![Buy Pino a Coffee](docs/assets/support.svg)](https://buymeacoffee.com/researchannotator)

**1.0.0-rc.2 · Windows · Node.js 24 and Microsoft Edge verified**

[![Download ZIP](docs/assets/download.svg)](https://github.com/Pinokuo/codex-control-center-community/releases/download/v1.0.0-rc.2/Codex-Control-Center-1.0.0-rc.2.zip) [![Installation](docs/assets/install.svg)](docs/install.md) [![Visual guide](docs/assets/guide.svg)](docs/user-guide.md) [![Release notes](docs/assets/notes.svg)](CHANGELOG.md) [![SHA-256](docs/assets/checksum.svg)](https://github.com/Pinokuo/codex-control-center-community/releases/download/v1.0.0-rc.2/Codex-Control-Center-1.0.0-rc.2.zip.sha256)

An independent Windows app by **Pino** ([Pinokuo](https://github.com/Pinokuo)). OpenAI, Microsoft, and GitHub do not operate or endorse this project.

![Demo dashboard with quota bars and fictional Codex and Copilot projects](docs/demo-dashboard.png)

The screenshot uses fictional project names, account information, and quota readings.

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

## Troubleshooting and limitations

- **The dashboard will not start.** Run `node --version` in a fresh terminal. Double-click `Launch.cmd` from the extracted directory. If `4178` is in use, close the previous launcher or set `CONTROL_CENTER_PORT` and open that exact loopback address. The companion works only on the default port.
- **Codex or VS Code isn't found.** Make sure the app is installed for your Windows account. Set `CONTROL_CENTER_CODEX` or `CONTROL_CENTER_VSCODE` to the full executable path if discovery fails. For an alternate Codex home use Codex’s `CODEX_HOME`. For an alternate VS Code `User` folder set `CONTROL_CENTER_COPILOT_USER_ROOT`.
- **A task is stale or unavailable.** The app cannot read live ownership from every Codex client, and a local session must have enough lifecycle evidence. An open window or missing terminal event does not establish that work is running. Standalone Copilot CLI, remote, and cloud activity can fall outside the scanned VS Code records.
- **Open workspace reports a positioning error.** Check the exact folder marker, companion profile, and monitor. Use the independent VS Code and ChatGPT actions if only one application needs attention.
- **Why is unattended recovery unavailable?** There is no verified owner-authoritative conditional start and included-only spending enforcement for this workflow. The app preserves supervised review. The roadmap prioritizes protocol compatibility, clearer diagnostics, and reevaluating unattended continuation when those upstream safeguards exist.

## Privacy, feedback, and support

See [privacy and data handling](docs/PRIVACY.md), [security reporting](SECURITY.md), [contributing](docs/CONTRIBUTING.md), and the [changelog](CHANGELOG.md). Report bugs and suggest features in [GitHub Issues](../../issues). Share synthetic examples or redacted steps.

Codex Control Center is free. If it helps, you can optionally [support Pino on Buy Me a Coffee](https://buymeacoffee.com/researchannotator).

Released under the [MIT license](LICENSE). See [third-party acknowledgments](docs/THIRD_PARTY_NOTICES.md).
