# Chat approvals (Slack and Teams)

Built (tested against fakes; not yet run against a real Slack workspace or Teams tenant). Code: `agent-runtime/src/chatops.rs`.

## Why

Teams that gate agent actions on a person want the request where they already work. The risk is that a chat click is a weaker proof
than a phone signature, so chat must never become the way around the phone.

## What it does

- A new approval is posted to `ZYVOR_AGENT_SLACK_WEBHOOK` and/or `ZYVOR_AGENT_TEAMS_WEBHOOK` (https, or http on loopback).
- The message holds the approval kind, subject, agent name and a console link (`ZYVOR_AGENT_CONSOLE_URL`). It never holds the
  agent's `prompt`, a request body or the host-rendered preview. Fields are stripped of control characters, cut to 200 characters,
  and escaped for Slack.
- **No buttons when a phone must sign:** `merion_mode`, `ZYVOR_AGENT_REQUIRE_DEVICE_SIGNATURE=1`, or a credential with
  `require_device_signature`. The message carries a link only.
- **Buttons otherwise,** only if `ZYVOR_AGENT_SLACK_SIGNING_SECRET` and `ZYVOR_AGENT_SLACK_USERS` (JSON, Slack user id to Merion
  user id) are set. A click is verified (`X-Slack-Signature`, `v0` HMAC-SHA256, five-minute window), the Slack user mapped, the
  mapped user checked to own the session, and the decision made through `decide_approval` as a user token with only the `approve`
  scope. That path re-checks the signature rule, so a misconfigured message still cannot approve a phone-only approval.
- Teams gets an Adaptive Card with an open-link action. A Teams button needs a bot registration, so it is not offered.
- A failed post is retried twice and then journaled as `approval.chatops`.

## What it will not do

- Decide an approval that needs a phone signature.
- Show agent-written text in the message.
- Let a Slack user who is not in the operator's table, or who does not own the session, decide anything.

## Not verified

A real Slack app (interactivity URL, signing secret), a real Teams workflow webhook, and a click through the console link.

## Telegram and WhatsApp

Both follow the Slack rules: a message with Allow and Deny buttons only when the channel's webhook secret and user map are set and the
approval does not need a phone signature; otherwise text and a link. A click goes through `decide_approval` as the linked owner of the
session, so a required signature is enforced there. Neither chat can start or steer an agent, and messages that are not one of our
buttons are acknowledged and ignored.

| | Telegram | WhatsApp (Cloud API) |
|---|---|---|
| Send | `ZYVOR_AGENT_TELEGRAM_BOT_TOKEN`, `ZYVOR_AGENT_TELEGRAM_CHAT_ID` (`ZYVOR_AGENT_TELEGRAM_API` for a mirror) | `ZYVOR_AGENT_WHATSAPP_TOKEN`, `_PHONE_ID`, `_TO` (`ZYVOR_AGENT_WHATSAPP_API` for a mirror) |
| Webhook | `POST /v1/chatops/telegram/webhook`, secret token from `setWebhook` in `ZYVOR_AGENT_TELEGRAM_WEBHOOK_SECRET` | `POST /v1/chatops/whatsapp/webhook`, Meta's `X-Hub-Signature-256` HMAC with `ZYVOR_AGENT_WHATSAPP_APP_SECRET`; `GET` handshake with `ZYVOR_AGENT_WHATSAPP_VERIFY_TOKEN` |
| Users | `ZYVOR_AGENT_TELEGRAM_USERS` (JSON, Telegram user id to Merion user) | `ZYVOR_AGENT_WHATSAPP_USERS` (JSON, number in digits to Merion user) |

A Telegram click from a chat other than the configured one is ignored. A failed send is journaled without the URL (Telegram's holds the
bot token). WhatsApp delivers a button message only within 24 hours of the person's last message to the business number.
Unit-tested with signed and forged requests; never run against the real Telegram or WhatsApp services.
