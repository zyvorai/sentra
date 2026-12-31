// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! A person's terminal in a running session's sandbox. Who may open it is decided by the caller (sentrad);
//! this end refuses sessions that are not running or that the host must not reach into, and records each open
//! and close in the session's audit trail.

use crate::app::{ApiError, ApiResult};
use crate::{audit::AuditPhase, model::SessionStatus, AppState};
use axum::extract::{
    ws::{Message, WebSocket, WebSocketUpgrade},
    Path, Query, State,
};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio_tungstenite::tungstenite::Message as Upstream;
use uuid::Uuid;

/// A terminal nobody types in or reads from is closed.
const IDLE: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Deserialize)]
pub(crate) struct TerminalQuery {
    #[serde(default)]
    actor: String,
    cols: Option<u16>,
    rows: Option<u16>,
}

/// Everything a person sends is terminal input. It always goes up as a binary frame, because FluxVM reads a
/// text frame as a control message.
fn input_frame(message: Message) -> Option<Upstream> {
    match message {
        Message::Binary(bytes) => Some(Upstream::Binary(bytes)),
        Message::Text(text) => Some(Upstream::Binary(text.as_bytes().to_vec().into())),
        _ => None,
    }
}

async fn audit(state: &AppState, session: Uuid, action: &str, actor: &str) {
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(session),
            AuditPhase::Performed,
            action,
            None,
            json!({ "actor": actor }),
        )
        .await
    {
        tracing::error!(%session, %error, "failed to write terminal audit entry");
    }
}

pub(crate) async fn session_terminal(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Query(query): Query<TerminalQuery>,
) -> ApiResult<axum::response::Response> {
    let session = state
        .store
        .get_session(id)
        .await
        .ok_or_else(|| ApiError::not_found("session not found"))?;
    if session.status != SessionStatus::Running {
        return Err(ApiError::conflict("session is not running"));
    }
    if let Some(message) = crate::attestation::host_channel_forbidden(session.confidential.as_ref())
    {
        return Err(ApiError::forbidden(message));
    }
    let (cols, rows) = (query.cols.unwrap_or(120), query.rows.unwrap_or(32));
    let actor: String = query.actor.chars().take(64).collect();
    let sandbox = session.sandbox_id;
    Ok(ws.on_upgrade(move |mut client| async move {
        let console = match state.fluxvm.console_ws(sandbox, cols, rows).await {
            Ok(console) => console,
            Err(error) => {
                tracing::warn!(session = %id, %error, "terminal could not be opened");
                let _ = client
                    .send(Message::Text(
                        "\r\n[The terminal could not be opened; see the server log.]\r\n".into(),
                    ))
                    .await;
                return;
            }
        };
        audit(&state, id, "session.terminal_opened", &actor).await;
        relay(client, console).await;
        audit(&state, id, "session.terminal_closed", &actor).await;
    }))
}

async fn relay(
    client: WebSocket,
    console: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) {
    let (mut to_client, mut from_client) = client.split();
    let (mut to_console, mut from_console) = console.split();
    loop {
        tokio::select! {
            message = from_client.next() => match message {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(message)) => {
                    if let Some(frame) = input_frame(message) {
                        if to_console.send(frame).await.is_err() {
                            break;
                        }
                    }
                }
            },
            message = from_console.next() => {
                let bytes = match message {
                    Some(Ok(Upstream::Binary(bytes))) => bytes,
                    Some(Ok(Upstream::Text(text))) => text.as_bytes().to_vec().into(),
                    Some(Ok(Upstream::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => continue,
                };
                if to_client.send(Message::Binary(bytes)).await.is_err() {
                    break;
                }
            },
            () = tokio::time::sleep(IDLE) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_text_is_never_sent_as_a_control_message() {
        let typed = r#"{"cols":1,"rows":1}"#;
        match input_frame(Message::Text(typed.into())) {
            Some(Upstream::Binary(bytes)) => assert_eq!(&bytes[..], typed.as_bytes()),
            other => panic!("{other:?}"),
        }
        assert!(input_frame(Message::Ping(Default::default())).is_none());
    }
}
