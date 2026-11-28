---
name: swap
description: Switch Antigravity account inline with zero tokens and stage exact-session handoff on /exit.
---
<!-- agy-bar: managed skill -->

# /swap — Zero-Token Inline Account Switch

When the `agy-bar` `PreInvocation` hook is active in `~/.gemini/config/hooks.json`, invocations such as `/swap`, `/swap next`, `/swap ls`, `/swap refresh`, `/swap weight <#|alias> <0-100>`, `/swap <alias|#|prefix>`, or `/swap --family claude` are intercepted locally before calling the model (0 tokens):

- `/swap ls` (or `/swap ?`) prints the numbered local account table inline with 0 tokens.
- `/swap refresh [aliases|#...]` fetches fresh live 5h/7d quotas & tiers via local proxy and prints the updated table inline with 0 tokens.
- `/swap weight <alias|#|prefix> <0-100> [...]` updates account priority weights inline (`0` = manual only) with 0 tokens.
- `/swap <alias|#|prefix>` switches to a specific account by exact alias, list number (e.g. `/swap 2`), or unique prefix (e.g. `/swap cl`).
- Switches the active Antigravity account in the OS keyring without opening a browser.
- Stages a one-shot exact-session handoff marker tied to the current `conversationId`, so typing `/exit` (when launched via `agy` shell hook / `agy-bar run`) immediately resumes this exact task on the new account.

If this skill reaches the model (for example, because you asked a natural-language question like `/swap which account has the most Claude quota?` or disabled the hook), run `agy-bar account ls` or `agy-bar switch <alias|next>` as requested and advise the user to open a new `agy` session or run `agy-bar handoff`.
