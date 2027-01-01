// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

use anyhow::{Context, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::pin::Pin;

/// Live VM lifecycle event from `GET /api/events/stream` (SSE).
pub type EventStream = Pin<Box<dyn futures_util::Stream<Item = Result<VMEvent>> + Send>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VMEvent {
    pub id: String,
    pub event_type: String,
    pub vm_name: String,
    pub detail: Option<String>,
    pub timestamp: String,
}

impl super::Client {
    /// Recent VM lifecycle events (`GET /api/events`).
    pub async fn list_events(&self) -> Result<Vec<VMEvent>> {
        self.get("/api/events").await
    }

    /// Open SSE stream (`GET /api/events/stream`). Requires auth when enabled.
    pub async fn stream_events(&self) -> Result<EventStream> {
        let resp = self
            .request_with(
                &self.stream_http,
                reqwest::Method::GET,
                "/api/events/stream",
            )
            .header(reqwest::header::ACCEPT, "text/event-stream")
            .send()
            .await?
            .error_for_status()
            .context("failed to open /api/events/stream")?;

        let events = resp
            .bytes_stream()
            .scan(SseParser::default(), |parser, chunk| {
                let out: Vec<Result<VMEvent>> = match chunk {
                    Ok(bytes) => parser.push(&bytes).into_iter().map(decode).collect(),
                    Err(e) => vec![Err(e.into())],
                };
                std::future::ready(Some(futures_util::stream::iter(out)))
            })
            .flatten();

        Ok(Box::pin(events))
    }
}

fn decode(data: Result<String>) -> Result<VMEvent> {
    Ok(serde_json::from_str(&data?)?)
}

/// Incremental server-sent events reader. Only the `data` field is used by this API.
#[derive(Default)]
struct SseParser {
    line: Vec<u8>,
    data: String,
    after_cr: bool,
    past_first_line: bool,
}

impl SseParser {
    /// Feed a chunk and return the data of every event it completes. Lines and characters
    /// may be split across chunks.
    fn push(&mut self, chunk: &[u8]) -> Vec<Result<String>> {
        let mut out = Vec::new();
        for &byte in chunk {
            let after_cr = std::mem::replace(&mut self.after_cr, byte == b'\r');
            match byte {
                b'\n' if after_cr => {}
                b'\r' | b'\n' => self.end_line(&mut out),
                _ => self.line.push(byte),
            }
        }
        out
    }

    fn end_line(&mut self, out: &mut Vec<Result<String>>) {
        let bytes = std::mem::take(&mut self.line);
        let line = match std::str::from_utf8(&bytes) {
            Ok(line) => line,
            Err(e) => {
                out.push(Err(e.into()));
                return;
            }
        };
        let line = if std::mem::replace(&mut self.past_first_line, true) {
            line
        } else {
            line.strip_prefix('\u{feff}').unwrap_or(line)
        };
        if line.is_empty() {
            let mut data = std::mem::take(&mut self.data);
            // Every data line added a newline; the last one is not part of the event.
            data.pop();
            if !data.is_empty() {
                out.push(Ok(data));
            }
            return;
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        if field == "data" {
            self.data.push_str(value.strip_prefix(' ').unwrap_or(value));
            self.data.push('\n');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::SseParser;

    fn read(chunks: &[&[u8]]) -> Vec<String> {
        let mut parser = SseParser::default();
        chunks
            .iter()
            .flat_map(|chunk| parser.push(chunk))
            .map(|data| data.expect("valid utf-8"))
            .collect()
    }

    #[test]
    fn reads_events_with_any_line_ending() {
        assert_eq!(
            read(&[b"data: a\n\ndata:b\r\n\r\ndata: c\r\r"]),
            ["a", "b", "c"]
        );
    }

    #[test]
    fn joins_data_lines_and_skips_other_fields_and_empty_events() {
        let stream: &[u8] = b": keep-alive\n\nevent: x\ndata: one\ndata: two\nid: 7\n\ndata:\n\n";
        assert_eq!(read(&[stream]), ["one\ntwo"]);
    }

    #[test]
    fn accepts_a_byte_order_mark_and_split_chunks() {
        assert_eq!(
            read(&[b"\xef", b"\xbb\xbfdata: \xc3", b"\xa9\r", b"\n\r", b"\n"]),
            ["\u{e9}"]
        );
    }

    #[test]
    fn an_unfinished_event_is_not_returned() {
        assert!(read(&[b"data: a\n"]).is_empty());
    }
}
