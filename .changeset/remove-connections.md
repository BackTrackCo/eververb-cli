---
'eververb': minor
---

`eververb connect`, `eververb disconnect` and `eververb config fallback` are gone, `config prefer` has no `--source` or `--global`, and EverVerb no longer runs calls on your own provider accounts or lists them in `usage` and `payments`. Add your provider's MCP server in your assistant; its calls use your provider plan.

If you connected an account, let its jobs finish and run `eververb disconnect <name>` before you update. If EverVerb then says your rules can't be read, run `eververb config reset --all`, which removes all your rules.
