---
'eververb': minor
---

`eververb connect`, `eververb disconnect` and `eververb config fallback` are gone, and EverVerb no longer runs calls on your own Apify, fal, Firecrawl, Exa or other provider account. Add your provider's MCP server in your assistant. Its calls use your provider plan. Your assistant now knows to use a server you added for its jobs, and to ask before it runs a paid EverVerb tool in its place.

Before you update, if you connected an account:

1. Let every job still running on that account finish, and collect its result.
2. Run `eververb disconnect <name>` for each account. The new version can't do this.
3. Add the MCP servers you want to keep in your assistant.

EverVerb doesn't move sign-ins and doesn't edit your assistant's servers. After the update, saved rules that named an account no longer apply and every other rule stays, `block --source tenjin` included. A preference is now for one task or category: `config prefer` has no `--source` or `--global`. `eververb usage` and `eververb payments` still show calls already made on your accounts. If you updated first, [remove the old sign-in by hand](https://github.com/BackTrackCo/eververb-cli/blob/main/docs/troubleshooting.md#sign-ins-saved-by-an-older-version).
