# A2A server and client

An agent can be called by other agents and tools over the [A2A](https://a2a-protocol.org) protocol. This page describes the server side first; the client side (a session calling an external A2A agent through the egress broker) is the last section.

**Off by default.** Set `ZYVOR_AGENT_A2A_URL` to this runtime's public base URL (no trailing slash needed). Without it, the card is 404 and the endpoint answers a JSON-RPC error.

## Routes

- `GET /v1/agents/{name}/.well-known/agent-card.json`: the agent card (protocol 0.3.0). `url` is `<A2A URL>/v1/a2a/{name}`, `version` is the live agent version, `skills` come from the manifest's skill packs (or one generic "run" skill), `provider` from the owner. It states `streaming: false` and `pushNotifications: false`, because neither is built, and asks for bearer auth.
- `POST /v1/a2a/{name}`: one JSON-RPC 2.0 request, always HTTP 200.

Through the gateway, the card is a read route and the JSON-RPC endpoint is **admin only**: it starts and cancels runs, and the gateway cannot check task ownership from inside a JSON-RPC body.

## Methods

| Method | What it does |
|---|---|
| `message/send` | Starts a session. Input is `{"task": <text>, "data": <object>, "a2a": {"message_id", "context_id"}}`; `data` is present only when the message has a `data` part (one JSON object, at most 16 KB; text parts are joined into `task`, and a message may be data only). Returns a task at once (`submitted`); it does not wait. The `messageId` makes a retry the same session (request id `a2a-<messageId>`). |
| `tasks/get` | The task: state, and on completion the final result as one text artifact. |
| `tasks/cancel` | Cancels a running task (`-32002` if it already ended). |

Task id is the session id. `contextId` is the message's `contextId`, or the session id. States: `Creating` is `submitted`; `Running`, `Hibernating`, `Hibernated` are `working`; `Completed` is `completed`; `Failed`, `Expired` are `failed` (the error is the status message); `Cancelled` is `canceled`.

While a running task has an approval nobody has decided, `tasks/get` reports `input-required` with the message "waiting for a person to approve a step in Sentra; there is nothing to send here". It says nothing about what is being approved, and the caller cannot answer it: a person decides on their own device, never through A2A. When the approval is decided, the task is `working` again. Only `tasks/get` shows this; `message/send` and `tasks/cancel` answer with the plain state.

A task is visible only through the agent it was started on, and only if it was started over A2A, so `tasks/get` cannot read other sessions. A halted agent refuses `message/send` like any session start.

## Not built

- Streaming (`message/stream`), push notifications, `tasks/resubscribe`, `message/send` carrying an answer to an `input-required` task (the wait is for a person in Sentra), file parts and more than one data part (a file part is refused with `-32005`).
- Per-user ownership of tasks: all callers share the admin gate.
- Fetching or checking a remote's agent card, streaming and push from a remote (see the client section).
- The only end-to-end check so far is unit tests: no real FluxVM session was started over A2A.

## Client: calling an external A2A agent

An admin registers a remote: `PUT /v1/a2a-remotes/{name}` with `{"url": "https://agent.example/a2a", "timeout_seconds": 60}` (name `a-z0-9-`; `url` is the JSON-RPC endpoint from the remote's card, `https`, or `http` to a loopback address; `timeout_seconds` 1 to 600, default 120). There is no credential field. `GET /v1/a2a-remotes[/{name}]` and `DELETE` complete the registry; the gateway allows all of it to admins only.

A session calls it on the broker port, with its usual `x-zyvor-session-id` and `x-zyvor-egress-capability` headers: `POST /v1/a2a-remote/{name}` with `{"message": "...", "context_id": "..."}` (sends `message/send`) or `{"task_id": "..."}` (sends `tasks/get`). The reply is `{remote, status, text, result, error}`: `result` and `error` are the remote's JSON-RPC members, `text` the text of its artifacts, status message or message parts. An HTTP error, a redirect, a reply over 1 MiB, a non-JSON-RPC body or a timeout is an error here (502 or 504), not a result.

The request is handed to the ordinary egress broker, so a registry entry is necessary, not sufficient: the remote's host must be in the agent's `egress_allow_hosts` (or approved, per its egress mode), and DLP, the guard, guardrails, taint, `sequence.max_tool_calls` and the loop breaker apply as for any brokered request. The broker never follows redirects, refuses private and loopback addresses unless the agent has `allow_private_networks`, and sends nothing of the session or the vault. If the remote's host is in `identity_hosts`, the broker adds the agent's identity token as for any brokered request.

Each call is journaled as `a2a.call` (subject: the remote) with `host`, `method`, `status`, `request_bytes` and `response_bytes`; never the message or the reply. Registry changes are `a2a.remote.set` and `a2a.remote.removed`.

Not built: fetching or validating the remote's card, streaming, push notifications, answering a remote's `input-required`, file parts, a console page. Checked only by unit tests against an in-process A2A server.
