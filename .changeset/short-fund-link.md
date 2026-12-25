---
'eververb': patch
---

`eververb fund` shows a short link with no `#` part. Some chat apps cut a link at its `#`, so the fund page opened without its pass. The output gives the link's real lifetime, now an hour, and its JSON has the time as `expiresAt`. A second `eververb fund` waits for a payment that the page reported in the last 15 minutes, also when it started late in the link's life.
