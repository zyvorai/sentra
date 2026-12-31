// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

use futures_util::StreamExt;
use sentra_sdk::{Client, ClientConfig};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, State};
use tokio::task::JoinHandle;

#[derive(Serialize)]
struct VmSummary {
    name: String,
    state: String,
    cpus: u32,
    memory: u64,
}

#[derive(Deserialize)]
struct CopilotRequest {
    endpoint: String,
    token: Option<String>,
    question: String,
}

/// The single live event stream. Every start or stop bumps the generation, so
/// a connection that finishes late can tell it has been replaced.
#[derive(Default)]
struct StreamSlot {
    generation: u64,
    task: Option<JoinHandle<()>>,
}

impl StreamSlot {
    fn reset(&mut self) -> u64 {
        if let Some(task) = self.task.take() {
            task.abort();
        }
        self.generation += 1;
        self.generation
    }
}

#[derive(Default)]
pub struct FabricRuntime {
    stream: Mutex<StreamSlot>,
}

fn check_endpoint(endpoint: &str) -> Result<String, String> {
    let url = url::Url::parse(endpoint.trim()).map_err(|e| format!("Invalid endpoint: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Endpoint must start with http:// or https://".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Endpoint must not contain a user name or password".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("Endpoint must not contain a query or fragment".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

fn client(endpoint: &str, token: Option<String>) -> Result<Client, String> {
    Client::new(ClientConfig {
        endpoint: check_endpoint(endpoint)?,
        token: token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty()),
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fabric_health(endpoint: String, token: Option<String>) -> Result<String, String> {
    let client = client(&endpoint, token)?;
    client.health().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn fabric_list_vms(
    endpoint: String,
    token: Option<String>,
) -> Result<Vec<VmSummary>, String> {
    let client = client(&endpoint, token)?;
    let vms = client.list_vms().await.map_err(|e| e.to_string())?;
    Ok(vms
        .into_iter()
        .map(|vm| VmSummary {
            name: vm.name,
            state: format!("{:?}", vm.state),
            cpus: vm.cpus,
            memory: vm.memory,
        })
        .collect())
}

/// Returns `false` when a later start or stop replaced this request.
#[tauri::command]
async fn fabric_start_events(
    app: AppHandle,
    runtime: State<'_, FabricRuntime>,
    endpoint: String,
    token: Option<String>,
) -> Result<bool, String> {
    let generation = runtime.stream.lock().map_err(|e| e.to_string())?.reset();
    let client = client(&endpoint, token)?;
    let mut stream = client.stream_events().await.map_err(|e| e.to_string())?;
    let mut slot = runtime.stream.lock().map_err(|e| e.to_string())?;
    if slot.generation != generation {
        return Ok(false);
    }
    slot.task = Some(tokio::spawn(async move {
        while let Some(item) = stream.next().await {
            match item {
                Ok(ev) => {
                    let _ = app.emit("fabric-event", &ev);
                }
                Err(e) => {
                    let _ = app.emit("fabric-stream-error", e.to_string());
                    break;
                }
            }
        }
        let _ = app.emit("fabric-stream-stopped", ());
    }));
    Ok(true)
}

#[tauri::command]
fn fabric_stop_events(runtime: State<'_, FabricRuntime>) -> Result<(), String> {
    runtime.stream.lock().map_err(|e| e.to_string())?.reset();
    Ok(())
}

/// The longest VM name that appears in the question as a whole word.
fn vm_name_in_question(question: &str, names: &[String]) -> Option<String> {
    let q = question.to_lowercase();
    let part_of_name = |c: char| c.is_alphanumeric() || c == '-' || c == '_';
    names
        .iter()
        .filter(|name| {
            let name = name.to_lowercase();
            q.match_indices(&name).any(|(start, found)| {
                !q[..start].ends_with(part_of_name)
                    && !q[start + found.len()..].starts_with(part_of_name)
            })
        })
        .max_by_key(|name| name.len())
        .cloned()
}

#[derive(Debug, PartialEq)]
enum Intent {
    Unhealthy,
    Health,
    Performance,
    Events,
    List,
    Overview,
}

fn intent(question: &str) -> Intent {
    let q = question.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| q.contains(w));
    // "unhealthy" contains "health", so it has to be checked first.
    if has(&["unhealthy", "failed", "error"]) {
        Intent::Unhealthy
    } else if has(&["health", "status"]) {
        Intent::Health
    } else if has(&["slow", "cpu", "performance", "memory"]) {
        Intent::Performance
    } else if has(&["event", "what changed", "outage"]) {
        Intent::Events
    } else if has(&["list", "how many", "vm"]) {
        Intent::List
    } else {
        Intent::Overview
    }
}

#[tauri::command]
async fn fabric_copilot(req: CopilotRequest) -> Result<String, String> {
    let client = client(&req.endpoint, req.token)?;
    let question = req.question.trim();
    if question.is_empty() {
        return Ok("Ask about VMs, events, or cluster health.".into());
    }
    let intent = intent(question);
    let health = client.health().await.unwrap_or_else(|_| "unknown".into());
    let vms = client.list_vms().await.map_err(|e| e.to_string())?;
    let events = client.list_events().await;
    let events_note = match &events {
        Ok(_) => String::new(),
        Err(e) => format!("\n\nThe event log could not be read: {e}"),
    };
    let events = events.unwrap_or_default();

    if intent == Intent::Health {
        return Ok(format!(
            "Cluster health is `{health}`. {count} VM(s) registered.",
            health = health,
            count = vms.len()
        ));
    }

    if intent == Intent::Unhealthy {
        let stopped: Vec<_> = vms
            .iter()
            .filter(|v| !format!("{:?}", v.state).to_lowercase().contains("running"))
            .map(|v| v.name.as_str())
            .collect();
        let recent_errors: Vec<_> = events
            .iter()
            .filter(|e| e.event_type.to_lowercase().contains("error"))
            .take(5)
            .map(|e| format!("{} ({})", e.vm_name, e.event_type))
            .collect();
        if stopped.is_empty() && recent_errors.is_empty() {
            if !events_note.is_empty() {
                return Ok(format!("All VMs are running.{events_note}"));
            }
            return Ok("No unhealthy VMs or recent error events detected.".into());
        }
        return Ok(format!(
            "Potential issues:\n- Non-running VMs: {}\n- Recent error events: {}{events_note}",
            if stopped.is_empty() {
                "none".into()
            } else {
                stopped.join(", ")
            },
            if recent_errors.is_empty() {
                "none".into()
            } else {
                recent_errors.join("; ")
            }
        ));
    }

    if intent == Intent::Performance {
        let names: Vec<String> = vms.iter().map(|v| v.name.clone()).collect();
        let target = vm_name_in_question(question, &names).or_else(|| {
            vms.iter()
                .find(|v| format!("{:?}", v.state).to_lowercase().contains("running"))
                .map(|v| v.name.clone())
        });
        if let Some(name) = target {
            match client.vm_metrics(&name).await {
                Ok(metrics) => {
                    return Ok(format!(
                        "Metrics for `{name}`:\n{}",
                        serde_json::to_string_pretty(&metrics.raw).unwrap_or_else(|_| "{}".into())
                    ));
                }
                Err(e) => {
                    return Ok(format!(
                        "Could not load metrics for `{name}`: {e}. \
                         Ensure the VM is running and metrics are enabled on the Fabric host."
                    ));
                }
            }
        }
        return Ok(
            "Name a VM in your question (e.g. \"why is web-01 slow?\") or ensure at least one VM is running. \
             You can also run `machina-fabric vms metrics <name>`."
                .into(),
        );
    }

    if intent == Intent::Events {
        let lines: Vec<String> = events
            .iter()
            .take(8)
            .map(|e| {
                format!(
                    "- {} {} {} {}",
                    e.timestamp,
                    e.event_type,
                    e.vm_name,
                    e.detail.as_deref().unwrap_or("")
                )
            })
            .collect();
        if lines.is_empty() {
            if !events_note.is_empty() {
                return Ok(events_note.trim().to_string());
            }
            return Ok("No recent events in the event log.".into());
        }
        return Ok(format!(
            "Recent infrastructure events:\n{}",
            lines.join("\n")
        ));
    }

    if intent == Intent::List {
        if vms.is_empty() {
            return Ok("No VMs found on this cluster.".into());
        }
        let lines: Vec<String> = vms
            .iter()
            .map(|v| {
                format!(
                    "- {} ({:?}, {} CPU, {} MB)",
                    v.name, v.state, v.cpus, v.memory
                )
            })
            .collect();
        return Ok(format!(
            "{count} VM(s):\n{body}",
            count = vms.len(),
            body = lines.join("\n")
        ));
    }

    Ok(format!(
        "Sentra copilot (v0.1)\n- Health: {health}\n- VMs: {vm_count}\n- Recent events: {event_count}\n\n\
         Try: \"list VMs\", \"any unhealthy VMs?\", \"what changed recently?\"",
        health = health,
        vm_count = vms.len(),
        event_count = events.len()
    ))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(FabricRuntime::default())
        .invoke_handler(tauri::generate_handler![
            fabric_health,
            fabric_list_vms,
            fabric_start_events,
            fabric_stop_events,
            fabric_copilot,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Machina desktop");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unhealthy_is_not_read_as_health() {
        assert_eq!(intent("Any unhealthy VMs?"), Intent::Unhealthy);
        assert_eq!(intent("cluster health?"), Intent::Health);
        assert_eq!(intent("List VMs"), Intent::List);
        assert_eq!(intent("What changed recently?"), Intent::Events);
        assert_eq!(intent("Why is my VM slow?"), Intent::Performance);
    }

    #[test]
    fn vm_names_match_whole_words_only() {
        let names: Vec<String> = ["db", "web", "web-01"].map(String::from).to_vec();
        let find = |q| vm_name_in_question(q, &names);
        assert_eq!(find("why is web-01 slow?").as_deref(), Some("web-01"));
        assert_eq!(find("is WEB slow").as_deref(), Some("web"));
        assert_eq!(find("feedback on web-02 memory"), None);
    }

    #[test]
    fn endpoints_are_plain_http_urls() {
        assert_eq!(
            check_endpoint(" http://127.0.0.1:9095/ ").unwrap(),
            "http://127.0.0.1:9095"
        );
        for bad in [
            "file:///etc/hosts",
            "localhost:9095",
            "http://user:pw@host",
            "https://host/?a=1",
        ] {
            assert!(check_endpoint(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn reset_invalidates_earlier_requests() {
        let mut slot = StreamSlot::default();
        let first = slot.reset();
        let second = slot.reset();
        assert_ne!(first, second);
        assert_eq!(slot.generation, second);
    }
}
