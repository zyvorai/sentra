// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

use serde::{Deserialize, Deserializer};
use serde_json::Value;

use super::path_segment;

#[derive(Debug, Clone)]
pub struct VMMetrics {
    pub cpu_usage: Option<f64>,
    pub memory_usage: Option<u64>,
    pub disk_usage: Option<u64>,
    pub network_rx: Option<u64>,
    pub network_tx: Option<u64>,
    /// The whole response, including the fields above.
    pub raw: Value,
}

impl<'de> Deserialize<'de> for VMMetrics {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = Value::deserialize(deserializer)?;
        Ok(Self {
            cpu_usage: raw["cpu_usage"].as_f64(),
            memory_usage: raw["memory_usage"].as_u64(),
            disk_usage: raw["disk_usage"].as_u64(),
            network_rx: raw["network_rx"].as_u64(),
            network_tx: raw["network_tx"].as_u64(),
            raw,
        })
    }
}

impl super::Client {
    /// VM resource metrics (`GET /api/vms/{name}/metrics`).
    pub async fn vm_metrics(&self, name: &str) -> anyhow::Result<VMMetrics> {
        let name = path_segment(name)?;
        self.get(&format!("/api/vms/{name}/metrics")).await
    }
}
