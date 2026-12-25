---
'eververb': patch
---

The build now also writes a self-contained Claude Code plugin that holds the CLI (`dist-plugin/eververb`). It is not in the npm package and is not published yet. That copy needs Node.js 22 or newer, creates the wallet the first time it starts, says once what it sends, takes its updates from Claude Code, and stays off when the installer's EverVerb is already on the machine. Setups made by the installer do not change, except that `eververb install --no-wallet` and a "no" to the wallet question now record that choice, so the plugin never creates a wallet against it.
