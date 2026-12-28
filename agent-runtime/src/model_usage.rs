// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Which brokered requests are model calls, and what a provider says they used.
//!
//! A coding CLI talks to its provider's own API (Anthropic Messages, OpenAI Responses or chat completions, Gemini), not
//! only to the agent's `model_socket`. These are recognised by host and path, which the sandbox cannot relabel: the
//! request goes where its URL says. Hosts are the three providers', the operator's `ZYVOR_AGENT_MODEL_HOSTS`, the agent's
//! `model_socket` host and the host of a credential of kind `fabric`.

use serde_json::Value;

const PROVIDER_HOSTS: [&str; 3] = [
    "api.anthropic.com",
    "api.openai.com",
    "generativelanguage.googleapis.com",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Produces output and usage: metered, budgeted and checked.
    Generate,
    /// Carries the prompt but is not billed (token counting): checked only.
    Input,
    /// Bills later, with no usage in the answer (batches).
    Batch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Call {
    pub kind: Kind,
    pub host: String,
    /// The model named in the path (Gemini). Others name it in the body.
    pub model: Option<String>,
    /// An OpenAI-style chat completion, which reports usage on a stream only when asked to.
    pub chat_completions: bool,
    /// An embeddings call, which has no completion tokens to report.
    pub embeddings: bool,
}

fn host_name(host: &str) -> String {
    host.trim_end_matches('.').to_ascii_lowercase()
}

/// The path as a provider would route it: percent-escapes of plain characters decoded, empty segments dropped. So a
/// request cannot step around the meter by spelling the path differently.
fn plain_path(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let escaped = (bytes[i] == b'%')
            .then(|| path.get(i + 1..i + 3))
            .flatten()
            .and_then(|h| u8::from_str_radix(h, 16).ok())
            .filter(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':' | b'/'));
        match escaped {
            Some(b) => {
                out.push(b);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    let decoded = String::from_utf8_lossy(&out);
    decoded
        .split('/')
        .filter(|s| !s.is_empty())
        .flat_map(|s| ["/", s])
        .collect()
}

/// The model call this request is, if it is one. `extra_hosts` are the operator's and the agent's model hosts.
pub fn classify(method: &str, url: &url::Url, extra_hosts: &[String]) -> Option<Call> {
    if !method.eq_ignore_ascii_case("POST") {
        return None;
    }
    let host = host_name(url.host_str()?);
    if !PROVIDER_HOSTS.contains(&host.as_str()) && !extra_hosts.iter().any(|h| host_name(h) == host)
    {
        return None;
    }
    let path = plain_path(url.path());
    let (path_only, verb) = match path.rsplit_once(':') {
        Some((p, v)) if !v.contains('/') => (p, Some(v)),
        _ => (path.as_str(), None),
    };
    let ends = |s: &str| path.ends_with(s);
    let kind = match verb {
        Some(
            "generateContent" | "streamGenerateContent" | "embedContent" | "batchEmbedContents",
        ) => Kind::Generate,
        Some("countTokens") => Kind::Input,
        Some("batchGenerateContent") => Kind::Batch,
        _ if ends("/messages/count_tokens") || ends("/responses/input_tokens") => Kind::Input,
        _ if ends("/messages/batches") || ends("/batches") => Kind::Batch,
        _ if ends("/messages")
            || ends("/complete")
            || ends("/responses")
            || ends("/responses/compact")
            || ends("/completions")
            || ends("/embeddings") =>
        {
            Kind::Generate
        }
        _ => return None,
    };
    let model = verb.and_then(|_| {
        path_only
            .rsplit_once("/models/")
            .map(|(_, m)| m.to_string())
    });
    let embeddings = ends("/embeddings") || verb.is_some_and(|v| v.contains("mbed"));
    Some(Call {
        kind,
        host,
        model,
        chat_completions: ends("/chat/completions"),
        embeddings,
    })
}

/// What a reply says the call used. `None` is unknown, never zero.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Usage {
    /// All input tokens, cached ones included.
    pub prompt: Option<u64>,
    pub completion: Option<u64>,
    /// Of `prompt`, those read from and written to the provider's prompt cache.
    pub cache_read: Option<u64>,
    pub cache_write: Option<u64>,
    /// The model the reply names.
    pub model: Option<String>,
}

#[derive(Default)]
struct Seen {
    input: Option<u64>,
    output: Option<u64>,
    /// Anthropic counts these beside `input_tokens`; OpenAI and Gemini count theirs inside the input.
    added_read: Option<u64>,
    added_write: Option<u64>,
    inside_read: Option<u64>,
    model: Option<String>,
}

/// Stream events repeat running totals, so the largest figure seen is the total.
fn most(into: &mut Option<u64>, value: Option<u64>) {
    *into = (*into).max(value);
}

impl Seen {
    fn event(&mut self, v: &Value) {
        if let Some(items) = v.as_array() {
            items.iter().for_each(|i| self.event(i));
            return;
        }
        let n = |v: &Value, k: &str| v.get(k).and_then(Value::as_u64);
        // Plain replies, Anthropic `message_start` and OpenAI `response.completed`.
        for holder in [Some(v), v.get("message"), v.get("response")]
            .into_iter()
            .flatten()
        {
            if self.model.is_none() {
                self.model = ["model", "modelVersion"]
                    .iter()
                    .find_map(|k| holder.get(*k).and_then(Value::as_str))
                    .map(str::to_string);
            }
            if let Some(u) = holder.get("usage").filter(|u| u.is_object()) {
                most(
                    &mut self.input,
                    n(u, "input_tokens").or(n(u, "prompt_tokens")),
                );
                most(
                    &mut self.output,
                    n(u, "output_tokens").or(n(u, "completion_tokens")),
                );
                most(&mut self.added_read, n(u, "cache_read_input_tokens"));
                most(&mut self.added_write, n(u, "cache_creation_input_tokens"));
                for details in ["input_tokens_details", "prompt_tokens_details"] {
                    if let Some(d) = u.get(details) {
                        most(&mut self.inside_read, n(d, "cached_tokens"));
                    }
                }
            }
        }
        if let Some(u) = v.get("usageMetadata") {
            let prompt = n(u, "promptTokenCount");
            most(
                &mut self.input,
                prompt.map(|p| p + n(u, "toolUsePromptTokenCount").unwrap_or(0)),
            );
            let (shown, thought) = (n(u, "candidatesTokenCount"), n(u, "thoughtsTokenCount"));
            if shown.is_some() || thought.is_some() {
                most(
                    &mut self.output,
                    Some(shown.unwrap_or(0) + thought.unwrap_or(0)),
                );
            }
            most(&mut self.inside_read, n(u, "cachedContentTokenCount"));
        }
    }
}

/// Usage from a whole reply body: one JSON value (or array), or a server-sent event stream.
pub fn usage(body: &[u8]) -> Usage {
    let mut seen = Seen::default();
    match serde_json::from_slice::<Value>(body) {
        Ok(v) => seen.event(&v),
        Err(_) => {
            for line in body.split(|b| *b == b'\n') {
                let Some(data) = line.strip_prefix(&b"data:"[..]) else {
                    continue;
                };
                if let Ok(v) = serde_json::from_slice::<Value>(data.trim_ascii()) {
                    seen.event(&v);
                }
            }
        }
    }
    let added = seen.added_read.unwrap_or(0) + seen.added_write.unwrap_or(0);
    Usage {
        prompt: seen.input.map(|i| i + added),
        completion: seen.output,
        cache_read: seen.added_read.or(seen.inside_read),
        cache_write: seen.added_write,
        model: seen.model,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(url: &str) -> Option<Call> {
        classify("POST", &url::Url::parse(url).unwrap(), &[])
    }

    #[test]
    fn the_three_providers_generation_calls_are_recognised() {
        for url in [
            "https://api.anthropic.com/v1/messages?beta=true",
            "https://API.anthropic.com./v1//messages/",
            "https://api.anthropic.com/v1/%6Dessages",
            "https://api.openai.com/v1/responses",
            "https://api.openai.com/v1/chat/completions",
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-x:streamGenerateContent?alt=sse",
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        ] {
            assert_eq!(call(url).map(|c| c.kind), Some(Kind::Generate), "{url}");
        }
        assert_eq!(
            call(
                "https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent"
            )
            .unwrap()
            .model
            .as_deref(),
            Some("gemini-x")
        );
        assert_eq!(
            call("https://api.anthropic.com/v1/messages/count_tokens").map(|c| c.kind),
            Some(Kind::Input)
        );
        assert_eq!(
            call("https://api.anthropic.com/v1/messages/batches").map(|c| c.kind),
            Some(Kind::Batch)
        );
    }

    #[test]
    fn other_requests_are_not_model_calls() {
        for url in [
            "https://api.anthropic.com/v1/models",
            "https://api.openai.com/v1/files",
            "https://api.example.com/v1/messages",
        ] {
            assert_eq!(call(url), None, "{url}");
        }
        let url = url::Url::parse("https://api.anthropic.com/v1/messages").unwrap();
        assert_eq!(classify("GET", &url, &[]), None);
        let url = url::Url::parse("https://gw.internal/v1/messages").unwrap();
        assert!(classify("POST", &url, &["GW.internal".into()]).is_some());
    }

    fn got(body: &str) -> (Option<u64>, Option<u64>, Option<u64>, Option<u64>) {
        let u = usage(body.as_bytes());
        (u.prompt, u.completion, u.cache_read, u.cache_write)
    }

    #[test]
    fn anthropic_usage_adds_cached_input_and_takes_the_last_output_total() {
        let stream = "event: message_start\r\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-x\",\"usage\":{\"input_tokens\":10,\"cache_creation_input_tokens\":20,\"cache_read_input_tokens\":30,\"output_tokens\":1}}}\r\n\r\ndata: {\"type\":\"content_block_delta\"}\n\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":42}}\n\n";
        assert_eq!(got(stream), (Some(60), Some(42), Some(30), Some(20)));
        assert_eq!(usage(stream.as_bytes()).model.as_deref(), Some("claude-x"));
        assert_eq!(
            got(r#"{"usage":{"input_tokens":3,"output_tokens":4}}"#),
            (Some(3), Some(4), None, None)
        );
    }

    #[test]
    fn openai_usage_from_responses_and_chat_streams() {
        let responses = "data: {\"type\":\"response.created\",\"response\":{\"usage\":null}}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"model\":\"gpt-x\",\"usage\":{\"input_tokens\":100,\"output_tokens\":7,\"input_tokens_details\":{\"cached_tokens\":64}}}}\n\n";
        assert_eq!(got(responses), (Some(100), Some(7), Some(64), None));
        let chat = "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":9,\"completion_tokens\":2}}\n\ndata: [DONE]\n\n";
        assert_eq!(got(chat), (Some(9), Some(2), None, None));
    }

    #[test]
    fn gemini_usage_takes_running_totals_and_counts_thinking_as_output() {
        let stream = "data: {\"usageMetadata\":{\"promptTokenCount\":8,\"candidatesTokenCount\":1}}\n\ndata: {\"usageMetadata\":{\"promptTokenCount\":8,\"candidatesTokenCount\":5,\"thoughtsTokenCount\":6}}\n\n";
        assert_eq!(got(stream), (Some(8), Some(11), None, None));
        let array = r#"[{"usageMetadata":{"promptTokenCount":8}},{"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":5}}]"#;
        assert_eq!(got(array), (Some(8), Some(5), None, None));
    }

    #[test]
    fn no_report_is_unknown_not_zero() {
        assert_eq!(got("{}"), (None, None, None, None));
        assert_eq!(got("not json"), (None, None, None, None));
    }
}
