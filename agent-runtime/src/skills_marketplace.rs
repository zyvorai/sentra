// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Skills / MCP marketplace with policy and eval gates.
//!
//! Builds on the existing SkillStore. Adds signing metadata, reach policy,
//! and a simple catalog view.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarketplaceSkill {
    pub id: Uuid,
    pub name: String,
    pub version: String,
    pub description: String,
    /// "sealed" | "scoped" | "wide"
    pub reach: String,
    pub signed: bool,
    pub eval_passed: bool,
    pub published_at: DateTime<Utc>,
}

/// List skills that are allowed for a given reach level.
pub async fn list_allowed_skills(reach: &str) -> anyhow::Result<Vec<MarketplaceSkill>> {
    // TODO: query the real SkillStore + policy + eval results.
    let _ = reach;
    Ok(vec![])
}

/// Publish a skill into the marketplace (stub).
pub async fn publish_skill(
    name: String,
    version: String,
    description: String,
    reach: String,
) -> anyhow::Result<MarketplaceSkill> {
    Ok(MarketplaceSkill {
        id: Uuid::new_v4(),
        name,
        version,
        description,
        reach,
        signed: false,
        eval_passed: false,
        published_at: Utc::now(),
    })
}
