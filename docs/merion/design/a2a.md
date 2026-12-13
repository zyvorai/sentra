# A2A server

An agent can be called by other agents and tools over the [A2A](https://a2a-protocol.org) protocol. This is the server side; the client side (an agent calling another through the egress broker, carrying its [identity token](agent-identity.md)) is not built yet.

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
- A client helper: an agent calls another over A2A with ordinary brokered HTTP to `/v1/a2a/{name}` (egress allowlist, approvals and audit apply as for any request). List the peer's host in `identity_hosts` and the broker adds the caller's identity token ([agent-identity.md](agent-identity.md)). The runtime does not run the call or parse the card for the agent.
- The only end-to-end check so far is unit tests: no real FluxVM session was started over A2A.
