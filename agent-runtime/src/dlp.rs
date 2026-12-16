// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Data-sensitivity / DLP for agents.
//!
//! Classify paths and enforce what a session is allowed to read or write.
//! Evidence is recorded in the audit trail.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Sensitivity {
    Public,
    Internal,
    Confidential,
    Restricted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataPolicy {
    pub path_prefix: String,
    pub sensitivity: Sensitivity,
    /// Agents may read this path.
    pub allow_read: bool,
    /// Agents may write this path.
    pub allow_write: bool,
}

/// Check whether a session may access a path.
pub fn check_access(policies: &[DataPolicy], path: &str, write: bool) -> bool {
    for p in policies {
        if path.starts_with(&p.path_prefix) {
            return if write { p.allow_write } else { p.allow_read };
        }
    }
    // Default deny for unknown paths when any policy exists.
    policies.is_empty()
}
