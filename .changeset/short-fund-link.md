---
'eververb': patch
---

`eververb fund` shows a short link with no `#` part. Some chat apps cut a link at its `#`, so the fund page opened without its pass. The output gives the link's real lifetime, now an hour. A second `eververb fund` waits for a payment that is on its way until the link has expired, not only for 15 minutes.
