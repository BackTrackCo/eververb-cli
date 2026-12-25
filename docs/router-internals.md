# Router internals

This page is for contributors and host integrators. It holds the wire formats and mechanics behind the [CLI and MCP reference](./router-reference.md). Users do not need it to use EverVerb.

## Settings on the wire

Every routing form (hooks, `{query}`, `{tool}`, `{tool, query}` and `{browse}`) sends `settings` in `accepts`, and a `settings` field: the normalized rules, automatic use when on, the sources (always `tenjin` alone, EverVerb's own tools) and their `sha256:` hash. An answer the router decided under them echoes the hash as `settingsHash`, which is kept with every saved spec and quote.

Before any call runs (ordinary, choice set, count, approved quote, server-built or automatic), the CLI compares that hash with the hash of the rules saved now. A mismatch, or no hash while any rule is saved, refuses before provider HTTP, signing or credentials, with `reasonCode` `settings_changed` or `settings_unconfirmed`. Rules this build cannot read refuse with `settings_unreadable`.

An older version could save connected accounts in `router.sources` and rules that named them. Neither is sent: the key is ignored, and those targets are dropped wherever the rules are read, so the next saved change leaves them out of the file.

Each write merges under the config lock. `--json` output carries the typed ids and the explanation in full sentences.

## Names

`eververb config names` reads the router's free identities, then the copy the last read kept, and fails only when there is neither. `--json` carries `groups` (each a `kind`, its `flag` and its `names`, with `id`, `label`, and a task's `category`), the `total`, and `live: false` with the `reason` when the saved copy answered.

An operation resolves each name against a fresh identities read before anything is written: the exact id, then an id or label equal to it ignoring case, then one equal once spaces, hyphens and punctuation are set aside. An unknown name's fix names the same name under another kind the operation takes, or else the closest names of its own kind, and always ends with `See every name: eververb config names <word>`. `--json` carries these in `error.details` as `candidates`, `elsewhere` and `names`. Unblock and reset resolve saved rules through the labels last read.

## Automatic use

With automatic use on, Claude Code's plugin asks the request tool's plugin-only `decide` form before a main-agent WebSearch or WebFetch. Only an answer carrying `bound` (the offer id and the complete input the router built from that search or URL) runs, unchanged, through the ordinary executor with the same settings check and limits. Anything else, a price over the limits included, hands the call back to the ordinary hooks, which offer from the same answer. A call run in place is reported and recorded with `via: "swap"`.

## Routing deposits

A routing call first asks without a payment, so a free answer can return while a top-up is in flight; a paid retry waits for that top-up within the call's deadline. Background top-ups use a `warm` call that settles at $0. A router without the `warm` form gets inline deposits. A deposit writes nothing to the spend ledger. A run's fee is counted under `routing-fee:<run>` as it is sent, and `eververb refund` asks the router for what no fee used with the SDK's cooperative refund. It reads the channel on chain before it signs or says that nothing is left, so a deposit whose answer was lost is returned too. A refunded record keeps `refundedAt`, the amount charged then; while it equals the charged amount, no session start tops the channel up.

The balance lookup that sizes a deposit takes at most two seconds, inside the call's own deadline. With the built-in default RPC, it can fall back to PublicNode, then dRPC, within the same two seconds; an RPC you configured is the only one asked. Each is asked once. A fee that the routing balance already covers is paid without a balance read, except a run's, which reads it once so that a wallet unable to pay the service pays no fee.

The once-only notice of the routing terms is shared between the hook message and the request tool's result. Browsing, inspection and selected-tool calls neither show nor consume it.

## Spend records and approval

`spend.json` separates automatic exposure, pending reservations and manual exposure. Older records without that distinction count as automatic until their window expires. After a crash, a reservation expires 10 minutes after its last renewal.

The over-limit `approve` tool carries `anthropic/requiresUserInteraction`, which makes Claude Code show its own prompt.

## Routing context

- A host known to lack the request tool is not redirected into it.
- In Claude Code, the suggestion for a delegated task reaches the subagent as start-up context (`SubagentStart`), not as a line added to the Agent call's prompt, so auto mode does not refuse the call as changed after its review. A call that starts a teammate or a remote agent still carries it in its prompt.
- `accepts` advertises supported contract features, including `catalog`, `spec`, `label`, `fields`, `jobs`, `headers`, `note`, `tolerant` and `settings`. Required unknown features are refused without paying. Unknown optional fields do not turn off validation of known fields.
