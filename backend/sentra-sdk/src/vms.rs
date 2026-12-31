// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

use anyhow::Result;
use vm_model::{CreateVMRequest, VM};

use super::path_segment;

impl super::Client {
    /// List all VMs.
    pub async fn list_vms(&self) -> Result<Vec<VM>> {
        // The server pages this list (200 by default), so read every page.
        const LIMIT: u64 = 1000;
        let mut vms: Vec<VM> = Vec::new();
        let mut offset = 0;
        loop {
            let mut resp: serde_json::Value = self
                .get(&format!("/api/vms?offset={offset}&limit={LIMIT}"))
                .await?;
            let items = resp
                .get_mut("items")
                .map(serde_json::Value::take)
                .unwrap_or(serde_json::Value::Array(vec![]));
            let page: Vec<VM> = serde_json::from_value(items)?;
            let empty = page.is_empty();
            vms.extend(page);
            offset += LIMIT;
            let total = resp["total"].as_u64().unwrap_or(0);
            if empty || offset >= total {
                return Ok(vms);
            }
        }
    }

    /// Get a VM by name.
    pub async fn get_vm(&self, name: &str) -> Result<VM> {
        self.get(&format!("/api/vms/{}", path_segment(name)?)).await
    }

    /// Create a new VM.
    pub async fn create_vm(&self, req: &CreateVMRequest) -> Result<VM> {
        self.post("/api/vms", req).await
    }

    /// Start a VM.
    pub async fn start_vm(&self, name: &str) -> Result<serde_json::Value> {
        let name = path_segment(name)?;
        self.post(&format!("/api/vms/{}/start", name), &serde_json::json!({}))
            .await
    }

    /// Stop a VM.
    pub async fn stop_vm(&self, name: &str) -> Result<serde_json::Value> {
        let name = path_segment(name)?;
        self.post(&format!("/api/vms/{}/stop", name), &serde_json::json!({}))
            .await
    }

    /// Delete a VM.
    pub async fn delete_vm(&self, name: &str) -> Result<()> {
        self.delete(&format!("/api/vms/{}", path_segment(name)?))
            .await
    }

    /// Clone a VM.
    pub async fn clone_vm(&self, name: &str, target: &str, linked: bool) -> Result<VM> {
        self.post(
            &format!("/api/vms/{}/clone", path_segment(name)?),
            &serde_json::json!({
                "target_name": target,
                "linked_clone": linked,
            }),
        )
        .await
    }
}
