---
name: stats
description: View local agy-bar token usage dashboard, 52-week heatmap & estimated API cost inline (zero tokens with PreInvocation hook).
---
<!-- agy-bar: managed skill -->

# /stats — Local Token Usage Dashboard

When the `agy-bar` `PreInvocation` hook is active in `~/.gemini/config/hooks.json`, bare invocations such as `/stats`, `/stats today`, `/stats 30d`, `/stats all`, or `/stats --palette green` are intercepted locally before calling the model (0 tokens, ~60ms).

If this skill reaches the model (for example, because you asked a follow-up question like `/stats why did cost spike today?` or disabled the hook with `agy-bar hook off`), run `agy-bar stats` with any requested period or filter flags (`today|7d|30d|all`, `--source`, `--model`, `--palette`) and answer concisely.
