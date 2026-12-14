# Deliver files to agent webhooks

An administrator can open **Triggers → Manage webhooks** to create a signed file endpoint. Choose a use case and review its file limits, model destination and existing endpoints. Activation enables a new endpoint immediately. It leaves other webhooks active.

Save the secret in your secret manager before leaving the page. The runtime returns the secret only at creation. Revealing it on screen lasts up to 30 seconds. Copying it can leave it in clipboard history. The setup page does not persist it in browser storage.

## Check a sender locally

Download the Python sender and the JSON configuration for your endpoint. Review both, including the trigger ID in the configuration. The configuration contains the relative runtime path and file limits. It contains neither a host nor a signing secret.

Use Python 3.9 or later with the standard library. Substitute your configuration filename and a local sample.

```sh
python3 sentra_webhook.py webhook-TRIGGER_ID.json sample.pdf
```

This checks the file name, size and extension locally. A successful dry run cannot confirm file contents, authentication or network connectivity.

## Send once

Set `SENTRA_RUNTIME_ORIGIN` to your trusted HTTPS agent runtime origin, for example `https://runtime.example.org`. Supply `SENTRA_WEBHOOK_SECRET` through your secret manager. The runtime must accept the configured path at that origin. Use a non-sensitive sample approved for the selected use case.

```sh
python3 sentra_webhook.py webhook-TRIGGER_ID.json sample.pdf --send
```

This starts a real agent run. The sender signs the raw file bytes with the secret text, sends one HTTPS POST, and reports the HTTP status without printing the response body. It allows a 120-second socket timeout and never follows redirects or retries automatically.

## Troubleshooting

- On a timeout, inspect webhook activity and run history before sending again. The runtime may have processed the file already.
- A request rejected before execution does not update the last run field. The successful run count excludes failed executions.
- If activation was interrupted, refresh the webhook list first. If the secret was lost, create a replacement, update the sender and retire the old trigger through Triggers after confirming the replacement works.
- If use case extensions or size limits change, download a fresh configuration. Runtime validation still applies.
