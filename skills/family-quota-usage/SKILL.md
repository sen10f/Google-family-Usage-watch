---
name: family-quota-usage
description: >-
  Check the current member's own quota consumption and shared pool remaining percentages via Family Quota Tracker. Use when the user asks how much quota they have used or how much is left.
---

# Family Quota Usage

1. Call the `get_my_quota_usage` MCP tool provided by the Family Quota Tracker plugin (do not read `~/.config/agy-family-tracker/config.json` or print the endpoint URL / Bearer token).
2. Present each bucket's personal usage (`my_used_pct`), total pool usage (`total_used_pct`), remaining percentage (`remaining_pct`), reset countdown (`reset_in`), and any active warnings concisely.
