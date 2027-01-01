---
'eververb': patch
---

The CLI can now sign for a signed-in balance, a wallet that belongs to you and is the same on every computer you sign in on. Nothing sets one up yet, so nothing changes for you today: `eververb login` comes in a later release. For that kind of wallet, this computer signs each payment itself with its own key, and no server signs. A wallet saved on this computer works as before. An older CLI that meets a signed-in record refuses it and asks you to update; it never asks you to recreate the wallet.
