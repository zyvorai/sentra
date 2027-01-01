// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Sentra SDK — Rust client for the sentrad REST API.

use anyhow::Result;
use serde::Serialize;

pub mod audit;
pub mod auth;
pub mod auth_client;
pub mod config_snapshot;
pub mod events;
pub mod health;
pub mod logs;
pub mod metrics;
pub mod network;
pub mod storage;
pub mod vms;

pub use audit::AuditLogEntry;
pub use auth_client::MeResponse;
pub use config_snapshot::{ConfigSnapshot, EventRetentionConfig};
pub use events::{EventStream, VMEvent};
pub use logs::{LogEntry, LogQuery, LogResponse};
pub use metrics::VMMetrics;
pub use network::NetworkPolicySummary;
pub use storage::StoragePool;

/// Client configuration.
pub struct ClientConfig {
    pub endpoint: String,
    pub token: Option<String>,
}

/// Sentra (`sentrad`) API client.
pub struct Client {
    http: reqwest::Client,
    /// Used for long-lived event streams, which must not have a total deadline.
    stream_http: reqwest::Client,
    base_url: String,
    token: Option<String>,
}

impl Client {
    /// Create a new client.
    pub fn new(config: ClientConfig) -> Result<Self> {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()?;
        let stream_http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(30))
            // The server sends keep-alives, so silence means a dead connection.
            .read_timeout(std::time::Duration::from_secs(90))
            .build()?;
        Ok(Self {
            http,
            stream_http,
            base_url: config.endpoint.trim_end_matches('/').to_string(),
            token: config.token,
        })
    }

    /// Authenticate and set the token.
    pub async fn login(&mut self, username: &str, password: &str) -> Result<String> {
        let resp: serde_json::Value = self
            .http
            .post(format!("{}/api/auth/login", self.base_url))
            .json(&serde_json::json!({"username": username, "password": password}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let token = resp["token"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("No token in response"))?
            .to_string();
        self.token = Some(token.clone());
        Ok(token)
    }

    /// Build an authenticated request.
    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.request_with(&self.http, method, path)
    }

    fn request_with(
        &self,
        http: &reqwest::Client,
        method: reqwest::Method,
        path: &str,
    ) -> reqwest::RequestBuilder {
        let mut req = http.request(method, format!("{}{}", self.base_url, path));
        if let Some(ref token) = self.token {
            req = req.bearer_auth(token);
        }
        req
    }

    /// GET request returning JSON.
    pub async fn get<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T> {
        let resp = self
            .request(reqwest::Method::GET, path)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(resp)
    }

    /// POST request with JSON body.
    pub async fn post<T: serde::de::DeserializeOwned, B: Serialize>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T> {
        let resp = self
            .request(reqwest::Method::POST, path)
            .json(body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(resp)
    }

    /// PUT request with JSON body.
    pub async fn put<T: serde::de::DeserializeOwned, B: Serialize>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T> {
        let resp = self
            .request(reqwest::Method::PUT, path)
            .json(body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(resp)
    }

    /// GET request returning plain text (e.g. /health).
    pub async fn get_text(&self, path: &str) -> Result<String> {
        let resp = self
            .request(reqwest::Method::GET, path)
            .send()
            .await?
            .error_for_status()?
            .text()
            .await?;
        Ok(resp)
    }

    /// DELETE request.
    pub async fn delete(&self, path: &str) -> Result<()> {
        self.request(reqwest::Method::DELETE, path)
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }
}

/// Check that a resource name is usable as a single URL path segment.
fn path_segment(name: &str) -> Result<&str> {
    let invalid = matches!(name, "" | "." | "..")
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | '?' | '#' | '%'));
    if invalid {
        anyhow::bail!("invalid resource name: {name:?}");
    }
    Ok(name)
}

/// Percent-encode a query string value.
fn query_value(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests;
