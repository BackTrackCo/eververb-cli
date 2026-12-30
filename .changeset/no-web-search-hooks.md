---
'eververb': minor
---

In Claude Code, EverVerb no longer watches your agent's own web searches and page fetches. They run straight away, with no routing call, no offer and no search terms or URLs sent. Offers on your prompt, on delegated tasks and on questions stay, and so does asking for a tool yourself. Running EverVerb's picks automatically (`eververb config replacement on`) still works; a pick over your limits now leaves the search or fetch to run as usual. Codex is unchanged.
