---
name: family-quota-setup
description: >-
  Check connection status (/v1/ping) or configure the endpoint URL and token for Family Quota Tracker. Use when the user asks to test or update their Family Quota Tracker connection.
disable-model-invocation: true
---

# Family Quota Tracker Setup & Diagnostics

1. Run `node ../../scripts/core-runner.mjs --ping` from this skill directory to verify connectivity to `/v1/ping` using the saved `~/.config/agy-family-tracker/config.json`.
2. Report whether `/v1/ping` succeeded and which `member_id` the server recognized (never print the raw Bearer token).
3. If not configured yet:
   - Tell the user they can configure **Dashboard Endpoint URL** and **Member Bearer Token** in Antigravity's plugin settings (**Customizations > Installed > Family Quota Tracker**, or `/plugin` in the CLI), OR ask them for the URL and token and run:
     `node ../../scripts/core-runner.mjs --configure --endpoint "<URL>" --token "<TOKEN>"`
