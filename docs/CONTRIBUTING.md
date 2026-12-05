# Contributing

Use a focused issue or pull request and explain the expected outcome, the observed behavior, and how you tested the change. Use fictional paths, accounts, and conversation data in tests and screenshots. Keep provider access, loopback restrictions, and supervised recovery boundaries intact.

From a clean checkout on Windows with Node.js 24 and Edge installed:

```powershell
npm ci --omit=optional --ignore-scripts
npm test
npm run test:browser
npm run test:companion
```

The browser tests use an isolated layout, synthetic sessions, and a disposable browser profile. The workspace companion test intercepts ChatGPT requests and checks local tab reuse and the VS Code navigation handoff. Neither test sends model prompts. See [SECURITY.md](../SECURITY.md) for private vulnerability reporting.
