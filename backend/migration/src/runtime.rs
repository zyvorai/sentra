// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Native migration orchestration over FluxVM's node-local runtime contract.
//! ZYVOR_RUNTIME_BOUNDARY_V1
//!
//! Sentra selects the destination, confirms storage, creates and activates the
//! target receiver, optionally quiesces/exports VM-edge network state, starts
//! source VMM transport, then finishes the source, adopts the receiver and
//! restores network state.

use crate::journal::{CutoverJournal, CutoverRecord, CutoverStage, ReceiverRecord};
use anyhow::{bail, Context, Result};
use sentra_fluxvm_client::{
    BackendKind, FluxVmClient, MigrationMode, MigrationPhase, MigrationReceiverRequest,
    MigrationStartRequest, MigrationStateStatus, MigrationStatus, MigrationStreamCapabilities,
    RuntimeCapabilities, VmNetworkStateSnapshot, VmRecord, VmStatus,
};
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use uuid::Uuid;

/// Label FluxVM keeps on a receiver's VM record until it is adopted.
const MIGRATING_FROM_LABEL: &str = "fluxvm.dev/migrating-from";
/// Label FluxVM puts on an adopted VM.
const MIGRATED_FROM_LABEL: &str = "fluxvm.dev/migrated-from";

/// Consecutive status errors tolerated while a transfer is being followed.
const MAX_FAILED_POLLS: u32 = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeMigrationOptions {
    #[serde(default)]
    pub mode: MigrationMode,
    #[serde(default)]
    pub bandwidth_mbps: Option<u64>,
    #[serde(default)]
    pub max_downtime_ms: Option<u64>,
    #[serde(default)]
    pub multifd_channels: Option<u8>,
    /// Sentra must set this only after checking the VM's storage policy and
    /// confirming the destination can see the exact same disk state.
    #[serde(default)]
    pub shared_storage_confirmed: bool,
    /// When true, quiesce + export source dataplane conntrack before VMM
    /// migration and restore/resume on the target after activate.
    #[serde(default)]
    pub transfer_network_state: bool,
}

impl Default for NativeMigrationOptions {
    fn default() -> Self {
        Self {
            mode: MigrationMode::PreCopy,
            bandwidth_mbps: None,
            max_downtime_ms: Some(300),
            multifd_channels: Some(4),
            shared_storage_confirmed: false,
            transfer_network_state: false,
        }
    }
}

/// The receiver's stream settings must match the ones the source starts with.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PrepareReceiverOptions {
    #[serde(default)]
    pub receiver_ttl_seconds: Option<u64>,
    #[serde(default)]
    pub mode: MigrationMode,
    #[serde(default)]
    pub multifd_channels: Option<u8>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct PreparedTarget {
    pub source_vm_id: Uuid,
    /// Also the id of the VM once adopted.
    pub receiver_id: Uuid,
    /// Where the source migrates to.
    pub target_uri: String,
    /// Required to commit the cut-over.
    pub token: String,
    pub expires_at_unix: u64,
}

impl std::fmt::Debug for PreparedTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PreparedTarget")
            .field("source_vm_id", &self.source_vm_id)
            .field("receiver_id", &self.receiver_id)
            .field("target_uri", &self.target_uri)
            .finish_non_exhaustive()
    }
}

/// How [`RuntimeMigrationManager::recover`] left the VM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryOutcome {
    /// The VM stays on the source.
    RolledBack,
    /// The VM is on the target under the receiver's id.
    Committed { vm_id: Uuid },
}

#[derive(Clone)]
pub struct RuntimeMigrationManager {
    source: FluxVmClient,
    target: Option<FluxVmClient>,
}

impl RuntimeMigrationManager {
    pub fn new(source_fluxvm_url: impl AsRef<str>, token: Option<&str>) -> Result<Self> {
        Ok(Self {
            source: client_with_token(source_fluxvm_url, token)?,
            target: None,
        })
    }

    /// Dual-node prepared-target orchestration (source + target FluxVM URLs).
    pub fn with_target(
        source_fluxvm_url: impl AsRef<str>,
        target_fluxvm_url: impl AsRef<str>,
        token: Option<&str>,
    ) -> Result<Self> {
        Ok(Self {
            source: client_with_token(source_fluxvm_url, token)?,
            target: Some(client_with_token(target_fluxvm_url, token)?),
        })
    }

    fn target_client(&self) -> Result<&FluxVmClient> {
        self.target
            .as_ref()
            .context("target FluxVM URL is required for receiver operations")
    }

    pub async fn capabilities(&self) -> Result<RuntimeCapabilities> {
        self.source.runtime_capabilities().await
    }

    /// Create an incoming QEMU receiver on the target from the source VM's
    /// record and activate it, so the source can start the transfer.
    pub async fn prepare_receiver(
        &self,
        source_vm_name: &str,
        listen_host: &str,
        options: &PrepareReceiverOptions,
    ) -> Result<PreparedTarget> {
        let source_vm = self
            .source
            .find_by_name(source_vm_name)
            .await?
            .with_context(|| format!("FluxVM source has no VM named '{source_vm_name}'"))?;
        let prepared = self
            .create_receiver(source_vm.id, listen_host, options)
            .await?;
        if let Err(err) = self.activate_receiver(&prepared).await {
            let _ = self.abort_receiver(prepared.receiver_id).await;
            return Err(err);
        }
        Ok(prepared)
    }

    async fn create_receiver(
        &self,
        source_vm_id: Uuid,
        listen_host: &str,
        options: &PrepareReceiverOptions,
    ) -> Result<PreparedTarget> {
        let target = self.target_client()?;
        let host = listen_host.trim();
        if host.is_empty() {
            bail!("listen_host is required: the address the source dials");
        }
        let record = self
            .source
            .get_vm_value(source_vm_id)
            .await?
            .with_context(|| format!("FluxVM source no longer has VM {source_vm_id}"))?;
        // Bind the migration address itself when it is one; a name or a
        // translated address can only be advertised.
        let bind = match host.parse::<IpAddr>() {
            Ok(_) => host,
            Err(_) => "0.0.0.0",
        };
        let receiver = target
            .create_migration_receiver(&MigrationReceiverRequest {
                record,
                listen_host: bind.to_string(),
                advertise_host: host.to_string(),
                expires_in_seconds: options.receiver_ttl_seconds,
                capabilities: MigrationStreamCapabilities {
                    multifd_channels: options.multifd_channels,
                    post_copy: options.mode == MigrationMode::PostCopy,
                },
            })
            .await?;
        Ok(PreparedTarget {
            source_vm_id,
            receiver_id: receiver.id,
            target_uri: receiver.uri,
            token: receiver.token,
            expires_at_unix: receiver.expires_at_unix,
        })
    }

    async fn activate_receiver(&self, prepared: &PreparedTarget) -> Result<()> {
        let id = prepared.receiver_id;
        self.target_client()?
            .activate_migration_receiver(id, &prepared.token)
            .await
            .with_context(|| format!("receiver {id} activation unconfirmed"))?;
        Ok(())
    }

    pub async fn abort_receiver(&self, id: Uuid) -> Result<()> {
        self.target_client()?.abort_migration_receiver(id).await
    }

    /// Commit a completed transfer: finish the source, then adopt the receiver.
    /// Safe to repeat after a lost answer.
    ///
    /// The caller must know the source guest has stayed paused. A cancel after
    /// completion resumes it while FluxVM still reports the transfer completed.
    pub async fn commit(
        &self,
        source_vm_id: Uuid,
        receiver_id: Uuid,
        token: &str,
    ) -> Result<VmRecord> {
        self.finish_source(source_vm_id, receiver_id).await?;
        self.adopt_receiver(source_vm_id, receiver_id, token).await
    }

    /// Check that `receiver_id` was made from `source_vm_id`, so that a wrong
    /// id cannot finish or adopt around the wrong VM. Returns the adopted VM
    /// if that already happened.
    async fn check_receiver(&self, source: Uuid, receiver: Uuid) -> Result<Option<VmRecord>> {
        let value = self
            .target_client()?
            .get_vm_value(receiver)
            .await?
            .with_context(|| format!("target has no receiver {receiver}"))?;
        let from = source.to_string();
        if value["labels"][MIGRATING_FROM_LABEL] == from.as_str() {
            return Ok(None);
        }
        if value["labels"][MIGRATED_FROM_LABEL] == from.as_str() {
            return Ok(Some(serde_json::from_value(value)?));
        }
        bail!("receiver {receiver} was not made from source VM {source}");
    }

    /// Remove the source copy of a completed transfer, so nothing can resume it.
    async fn finish_source(&self, source: Uuid, receiver: Uuid) -> Result<()> {
        self.check_receiver(source, receiver).await?;
        if self.source.get_vm_value(source).await?.is_none() {
            return Ok(());
        }
        let status = self.source.migration_status(source).await?;
        if status.phase != MigrationPhase::Completed {
            bail!(
                "migration of {source} has not completed (phase {:?}); nothing was changed",
                status.phase
            );
        }
        self.source.finish_migration(source).await.with_context(|| {
            format!("finishing source {source} unconfirmed; receiver {receiver} is retained")
        })
    }

    async fn adopt_receiver(&self, source: Uuid, receiver: Uuid, token: &str) -> Result<VmRecord> {
        if let Some(vm) = self.check_receiver(source, receiver).await? {
            return Ok(vm);
        }
        self.target_client()?
            .adopt_migration_receiver(receiver, token)
            .await
            .with_context(|| format!("adoption of receiver {receiver} unconfirmed"))
    }

    pub async fn network_migration_state(&self, vm_name: &str) -> Result<MigrationStateStatus> {
        let vm = self
            .source
            .find_by_name(vm_name)
            .await?
            .with_context(|| format!("FluxVM source has no VM named '{vm_name}'"))?;
        self.source.network_migration_state(vm.id).await
    }

    pub async fn network_migration_quiesce(&self, vm_name: &str) -> Result<MigrationStateStatus> {
        let vm = self
            .source
            .find_by_name(vm_name)
            .await?
            .with_context(|| format!("FluxVM source has no VM named '{vm_name}'"))?;
        self.source.network_migration_quiesce(vm.id).await
    }

    pub async fn network_migration_export(&self, vm_name: &str) -> Result<VmNetworkStateSnapshot> {
        let vm = self
            .source
            .find_by_name(vm_name)
            .await?
            .with_context(|| format!("FluxVM source has no VM named '{vm_name}'"))?;
        self.source.network_migration_export(vm.id).await
    }

    pub async fn network_migration_restore(
        &self,
        receiver_id: Uuid,
        snapshot: &VmNetworkStateSnapshot,
    ) -> Result<MigrationStateStatus> {
        self.target_client()?
            .network_migration_restore(receiver_id, snapshot)
            .await
    }

    pub async fn network_migration_resume(
        &self,
        receiver_id: Uuid,
    ) -> Result<MigrationStateStatus> {
        self.target_client()?
            .network_migration_resume(receiver_id)
            .await
    }

    /// Full prepared-target flow when a target client is configured:
    /// receiver → optional network quiesce/export → source VMM migrate →
    /// finish source → adopt → optional network restore/resume.
    ///
    /// Each step is journaled first. After an error or a controller restart,
    /// [`Self::recover`] resolves whatever is left in the journal.
    pub async fn migrate_prepared_target(
        &self,
        vm_name: &str,
        listen_host: &str,
        prepare: &PrepareReceiverOptions,
        options: &NativeMigrationOptions,
        journal: &CutoverJournal,
    ) -> Result<(PreparedTarget, MigrationStatus)> {
        let vm = self.preflight(vm_name, "tcp", options).await?;
        // Never re-resolve the source by name past this point.
        let mut record = CutoverRecord {
            source_vm_id: vm.id,
            stage: CutoverStage::Preparing,
            mode: options.mode,
            receiver: None,
            network_quiesced: false,
            snapshot: None,
        };
        let _running = journal.lock(vm.id)?;
        journal.claim(&record)?;
        let stream = PrepareReceiverOptions {
            receiver_ttl_seconds: prepare.receiver_ttl_seconds,
            mode: options.mode,
            multifd_channels: options.multifd_channels,
        };
        let prepared = match self.create_receiver(vm.id, listen_host, &stream).await {
            Ok(prepared) => prepared,
            Err(err) => {
                journal.remove(vm.id)?;
                return Err(err);
            }
        };
        let id = prepared.receiver_id;
        record.receiver = Some(ReceiverRecord {
            id,
            token: prepared.token.clone(),
            expires_at_unix: prepared.expires_at_unix,
        });
        journal.save(&record)?;
        if let Err(err) = self.activate_receiver(&prepared).await {
            self.roll_back(&record, journal).await?;
            return Err(err);
        }
        if options.transfer_network_state {
            record.network_quiesced = true;
            journal.save(&record)?;
            if let Err(err) = self.source.network_migration_quiesce(vm.id).await {
                let _ = self.abort_receiver(id).await;
                return Err(err.context("quiesce unconfirmed; inspect the source network"));
            }
            match self.source.network_migration_export(vm.id).await {
                Ok(snapshot) => record.snapshot = Some(snapshot),
                Err(err) => {
                    self.roll_back(&record, journal).await?;
                    return Err(err);
                }
            }
        }
        record.stage = CutoverStage::TransferRequested;
        journal.save(&record)?;

        // An unsuccessful response may still mean that transport started.
        // Never tear down an uncertain receiver or restart a possible second writer.
        let initial = self
            .begin_transport(vm.id, &prepared.target_uri, options)
            .await
            .with_context(|| {
                format!(
                    "start unconfirmed; inspect source {} and receiver {id}",
                    vm.id
                )
            })?;
        let status = self
            .wait_for_transport(vm.id, initial)
            .await
            .with_context(|| format!("inspect source {} and receiver {id} before retry", vm.id))?;
        match status.phase {
            MigrationPhase::Completed => {
                self.complete_cutover(&mut record, journal).await?;
            }
            MigrationPhase::Failed | MigrationPhase::Cancelled => {
                if options.mode == MigrationMode::PostCopy {
                    bail!("post-copy interrupted; retain receiver {id} for recovery");
                }
                self.roll_back(&record, journal).await?;
            }
            _ => bail!("unexpected nonterminal transport for receiver {id}"),
        }
        Ok((prepared, status))
    }

    /// Finish or undo the journaled cut-over of `source_vm_id`.
    ///
    /// `source_paused_confirmed` is needed when the transfer completed but the
    /// source copy still exists: a cancel since then would have resumed it,
    /// which FluxVM's migration status does not show.
    pub async fn recover(
        &self,
        source_vm_id: Uuid,
        journal: &CutoverJournal,
        source_paused_confirmed: bool,
    ) -> Result<RecoveryOutcome> {
        let _running = journal.lock(source_vm_id)?;
        let mut record = journal
            .load(source_vm_id)?
            .with_context(|| format!("no unresolved cut-over for VM {source_vm_id}"))?;
        if record.source_vm_id != source_vm_id {
            bail!("cut-over record does not belong to VM {source_vm_id}");
        }
        match record.stage {
            CutoverStage::Preparing => {
                self.roll_back(&record, journal).await?;
                return Ok(RecoveryOutcome::RolledBack);
            }
            CutoverStage::TransferRequested => {
                let initial = self.source.migration_status(source_vm_id).await?;
                let status = self.wait_for_transport(source_vm_id, initial).await?;
                match status.phase {
                    MigrationPhase::Completed => {}
                    MigrationPhase::Failed | MigrationPhase::Cancelled
                        if record.mode == MigrationMode::PreCopy =>
                    {
                        self.roll_back(&record, journal).await?;
                        return Ok(RecoveryOutcome::RolledBack);
                    }
                    _ => bail!("post-copy interrupted; retain the receiver for recovery"),
                }
                self.require_paused_source(source_vm_id, source_paused_confirmed)?;
            }
            CutoverStage::FinishRequested => {
                if self.source.get_vm_value(source_vm_id).await?.is_some() {
                    self.require_paused_source(source_vm_id, source_paused_confirmed)?;
                }
            }
            CutoverStage::SourceFinished | CutoverStage::Adopted => {}
        }
        let vm_id = self.complete_cutover(&mut record, journal).await?;
        Ok(RecoveryOutcome::Committed { vm_id })
    }

    fn require_paused_source(&self, source: Uuid, confirmed: bool) -> Result<()> {
        if !confirmed {
            bail!(
                "transfer of {source} completed; confirm the source guest is still paused before it is removed"
            );
        }
        Ok(())
    }

    /// Run the steps after a completed transfer, from the recorded stage.
    async fn complete_cutover(
        &self,
        record: &mut CutoverRecord,
        journal: &CutoverJournal,
    ) -> Result<Uuid> {
        let source = record.source_vm_id;
        let receiver = record
            .receiver
            .clone()
            .context("cut-over record has no receiver")?;
        if matches!(
            record.stage,
            CutoverStage::TransferRequested | CutoverStage::FinishRequested
        ) {
            record.stage = CutoverStage::FinishRequested;
            journal.save(record)?;
            self.finish_source(source, receiver.id).await?;
            record.stage = CutoverStage::SourceFinished;
            journal.save(record)?;
        }
        if record.stage == CutoverStage::SourceFinished {
            self.adopt_receiver(source, receiver.id, &receiver.token)
                .await?;
            record.stage = CutoverStage::Adopted;
            journal.save(record)?;
        }
        if let Some(snapshot) = record.snapshot.as_ref() {
            let id = receiver.id;
            self.target_client()?
                .network_migration_restore(id, snapshot)
                .await
                .with_context(|| format!("VM {id} active; network restore failed"))?;
            self.target_client()?
                .network_migration_resume(id)
                .await
                .with_context(|| format!("VM {id} active; network resume failed"))?;
        }
        journal.remove(source)?;
        Ok(receiver.id)
    }

    /// Undo a cut-over whose source is still the only writer.
    async fn roll_back(&self, record: &CutoverRecord, journal: &CutoverJournal) -> Result<()> {
        let source = record.source_vm_id;
        // Give the source its network back even when the unused receiver
        // cannot be removed.
        let aborted = match &record.receiver {
            Some(receiver) => self
                .abort_receiver(receiver.id)
                .await
                .with_context(|| format!("receiver {} cleanup unconfirmed", receiver.id)),
            None => Ok(()),
        };
        if record.network_quiesced {
            self.source
                .network_migration_resume(source)
                .await
                .context("transport ended but source resume was not confirmed")?;
        }
        aborted?;
        journal.remove(source)
    }

    async fn wait_for_transport(
        &self,
        source: Uuid,
        mut status: MigrationStatus,
    ) -> Result<MigrationStatus> {
        use tokio::time::{sleep, timeout, Duration};
        timeout(Duration::from_secs(900), async {
            let mut failed_polls = 0;
            loop {
                match status.phase {
                    // FluxVM reports QEMU's `cancelling` as cancelled, but the
                    // transfer has not stopped yet.
                    MigrationPhase::Cancelled if status.status == "cancelling" => {}
                    MigrationPhase::Completed
                    | MigrationPhase::Failed
                    | MigrationPhase::Cancelled => {
                        return Ok(status);
                    }
                    MigrationPhase::Unknown if status.status == "postcopy-paused" => {
                        bail!("post-copy is paused for {source} and needs recovery");
                    }
                    // Unknown covers QEMU's in-flight states that FluxVM does
                    // not name, such as `device` and `pre-switchover`.
                    MigrationPhase::Setup
                    | MigrationPhase::Active
                    | MigrationPhase::PostcopyActive
                    | MigrationPhase::Unknown => {}
                    MigrationPhase::None => {
                        bail!("indeterminate migration state for {source}");
                    }
                }
                sleep(Duration::from_millis(250)).await;
                match self.source.migration_status(source).await {
                    Ok(next) => {
                        status = next;
                        failed_polls = 0;
                    }
                    Err(err) => {
                        failed_polls += 1;
                        if failed_polls >= MAX_FAILED_POLLS {
                            return Err(err.context("migration status is unreachable"));
                        }
                    }
                }
            }
        })
        .await
        .context("migration observation timed out; transport may still be running")?
    }

    /// Start source-side VMM transport to an already-prepared target receiver.
    ///
    /// `target_uri` is normally `tcp:<migration-address>:<port>`. This method
    /// refuses to proceed when FluxVM says shared storage is required and the
    /// Sentra caller has not explicitly confirmed it. With
    /// `transfer_network_state`, the source network is quiesced only after
    /// those checks pass.
    pub async fn start_prepared_target(
        &self,
        vm_name: &str,
        target_uri: &str,
        options: &NativeMigrationOptions,
    ) -> Result<MigrationStatus> {
        let transport = target_uri.split(':').next().unwrap_or_default();
        let vm = self.preflight(vm_name, transport, options).await?;
        if options.transfer_network_state {
            self.source
                .network_migration_quiesce(vm.id)
                .await
                .context("quiesce unconfirmed; inspect the source network")?;
        }
        self.begin_transport(vm.id, target_uri, options).await
    }

    async fn preflight(
        &self,
        vm_name: &str,
        transport: &str,
        options: &NativeMigrationOptions,
    ) -> Result<sentra_fluxvm_client::VmRecord> {
        let caps = self.capabilities().await?;
        if caps.api_version != "runtime.fluxvm.zyvor.io/v1" {
            bail!("unsupported FluxVM runtime contract {}", caps.api_version);
        }

        let vm = self
            .source
            .find_by_name(vm_name)
            .await?
            .with_context(|| format!("FluxVM source has no VM named '{vm_name}'"))?;
        if vm.backend != BackendKind::Qemu {
            bail!(
                "native migration contract v1 supports qemu only (VM backend={:?})",
                vm.backend
            );
        }
        if vm.status != VmStatus::Running {
            bail!("VM '{vm_name}' must be running before live migration");
        }

        let capability = caps
            .migration
            .iter()
            .find(|c| c.backend == vm.backend && c.live)
            .context("source FluxVM does not advertise live migration for this backend")?;
        if capability.requires_shared_storage && !options.shared_storage_confirmed {
            bail!(
                "source runtime requires shared storage for migration contract v1; Sentra must confirm storage reachability before cutover"
            );
        }
        if !capability.transports.iter().any(|t| t == transport) {
            bail!(
                "target migration transport '{transport}' not advertised by source FluxVM ({:?})",
                capability.transports
            );
        }
        if options.mode == MigrationMode::PostCopy && !capability.post_copy {
            bail!("source FluxVM does not advertise post-copy migration");
        }
        if options.multifd_channels.unwrap_or(1) > 1 && !capability.multifd {
            bail!("source FluxVM does not advertise multifd migration");
        }

        Ok(vm)
    }

    async fn begin_transport(
        &self,
        source: Uuid,
        target_uri: &str,
        options: &NativeMigrationOptions,
    ) -> Result<MigrationStatus> {
        self.source
            .start_migration(
                source,
                &MigrationStartRequest {
                    destination: target_uri.to_string(),
                    mode: options.mode,
                    bandwidth_mbps: options.bandwidth_mbps,
                    max_downtime_ms: options.max_downtime_ms,
                    multifd_channels: options.multifd_channels,
                },
            )
            .await
    }

    pub async fn status(&self, vm_name: &str) -> Result<MigrationStatus> {
        let vm = self
            .source
            .find_by_name(vm_name)
            .await?
            .with_context(|| format!("FluxVM source has no VM named '{vm_name}'"))?;
        self.source.migration_status(vm.id).await
    }

    pub async fn cancel(&self, vm_name: &str) -> Result<MigrationStatus> {
        let vm = self
            .source
            .find_by_name(vm_name)
            .await?
            .with_context(|| format!("FluxVM source has no VM named '{vm_name}'"))?;
        self.source.cancel_migration(vm.id).await
    }
}

fn client_with_token(url: impl AsRef<str>, token: Option<&str>) -> Result<FluxVmClient> {
    let client = FluxVmClient::new(url)?;
    Ok(match token {
        Some(token) if !token.is_empty() => client.with_token(token.to_owned()),
        _ => client,
    })
}

/// Deterministic UI/API progress estimate from QEMU's RAM counters.
pub fn progress_percent(status: &MigrationStatus) -> u8 {
    match status.phase {
        MigrationPhase::Completed => return 100,
        MigrationPhase::Failed | MigrationPhase::Cancelled => return 0,
        _ => {}
    }
    let transferred = status.ram_transferred.unwrap_or(0);
    let total = status
        .ram_total
        .or_else(|| status.ram_remaining.map(|r| transferred.saturating_add(r)))
        .unwrap_or(0);
    if total == 0 {
        return match status.phase {
            MigrationPhase::Setup => 1,
            MigrationPhase::Active | MigrationPhase::PostcopyActive => 50,
            _ => 0,
        };
    }
    ((transferred.saturating_mul(100) / total).min(99)) as u8
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn status(phase: MigrationPhase, transferred: u64, remaining: u64) -> MigrationStatus {
        MigrationStatus {
            phase,
            status: format!("{phase:?}"),
            ram_transferred: Some(transferred),
            ram_remaining: Some(remaining),
            ram_total: None,
            total_time_ms: None,
            downtime_ms: None,
            error: None,
        }
    }

    #[tokio::test]
    async fn polls_the_pinned_vm_until_terminal() {
        let source = MockServer::start().await;
        let id = Uuid::nil();
        Mock::given(method("GET"))
            .and(path(format!("/v1/vms/{id}/migration/status")))
            .respond_with(ResponseTemplate::new(200).set_body_json(status(
                MigrationPhase::Completed,
                5,
                0,
            )))
            .expect(1)
            .mount(&source)
            .await;
        let mgr = RuntimeMigrationManager::new(source.uri(), None).unwrap();
        let done = mgr
            .wait_for_transport(id, status(MigrationPhase::Active, 2, 3))
            .await
            .unwrap();
        assert_eq!(done.phase, MigrationPhase::Completed);
        for phase in [MigrationPhase::Failed, MigrationPhase::Cancelled] {
            let result = mgr
                .wait_for_transport(id, status(phase, 0, 5))
                .await
                .unwrap();
            assert_eq!(result.phase, phase);
        }
        assert!(mgr
            .wait_for_transport(id, status(MigrationPhase::None, 0, 5))
            .await
            .is_err());
        let mut paused = status(MigrationPhase::Unknown, 0, 5);
        paused.status = "postcopy-paused".into();
        assert!(mgr.wait_for_transport(id, paused).await.is_err());
    }

    #[tokio::test]
    async fn keeps_following_in_flight_states_and_brief_status_errors() {
        let source = MockServer::start().await;
        let id = Uuid::nil();
        let status_path = format!("/v1/vms/{id}/migration/status");
        Mock::given(method("GET"))
            .and(path(status_path.clone()))
            .respond_with(ResponseTemplate::new(503))
            .up_to_n_times(2)
            .mount(&source)
            .await;
        Mock::given(method("GET"))
            .and(path(status_path))
            .respond_with(ResponseTemplate::new(200).set_body_json(status(
                MigrationPhase::Completed,
                5,
                0,
            )))
            .mount(&source)
            .await;
        let mgr = RuntimeMigrationManager::new(source.uri(), None).unwrap();
        for (phase, raw) in [
            (MigrationPhase::Unknown, "device"),
            (MigrationPhase::Cancelled, "cancelling"),
        ] {
            let mut current = status(phase, 4, 1);
            current.status = raw.into();
            let done = mgr.wait_for_transport(id, current).await.unwrap();
            assert_eq!(done.phase, MigrationPhase::Completed);
        }
    }

    #[test]
    fn progress_uses_ram_counters_but_reserves_100_for_completed() {
        assert_eq!(
            progress_percent(&status(MigrationPhase::Active, 75, 25)),
            75
        );
        assert_eq!(
            progress_percent(&status(MigrationPhase::Active, 100, 0)),
            99
        );
        assert_eq!(
            progress_percent(&status(MigrationPhase::Completed, 100, 0)),
            100
        );
    }

    #[test]
    fn default_requires_explicit_shared_storage_confirmation() {
        assert!(!NativeMigrationOptions::default().shared_storage_confirmed);
    }

    fn sample_vm(name: &str) -> serde_json::Value {
        json!({
            "id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            "name": name,
            "backend": "qemu",
            "status": "running",
            "pid": null,
            "created_at": "2026-01-01T00:00:00Z",
            "expires_at": null,
            "workspace": "/tmp",
            "disk": "/tmp/disk.qcow2",
            "seed_disk": null,
            "tap_name": "tap0",
            "control_socket": null,
            "log_path": "/tmp/log",
            "error": null,
            "request": {
                "name": name,
                "backend": "qemu",
                "image": "/tmp/base.qcow2",
                "vcpus": 1,
                "memory_mib": 512
            },
            "virtiofsd_pids": [],
            "dhcp_leasefile": null
        })
    }

    const VM: &str = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const RECEIVER: &str = "00000000-0000-0000-0000-000000000001";

    fn vm_id() -> Uuid {
        VM.parse().unwrap()
    }

    fn receiver_id() -> Uuid {
        RECEIVER.parse().unwrap()
    }

    async fn mount(
        server: &MockServer,
        verb: &str,
        route: String,
        reply: ResponseTemplate,
        n: impl Into<wiremock::Times>,
    ) {
        Mock::given(method(verb))
            .and(path(route))
            .respond_with(reply)
            .expect(n)
            .mount(server)
            .await;
    }

    fn ok(body: serde_json::Value) -> ResponseTemplate {
        ResponseTemplate::new(200).set_body_json(body)
    }

    fn receiver_body() -> serde_json::Value {
        json!({
            "id": RECEIVER,
            "uri": "tcp:10.0.0.9:5555",
            "token": "receiver-token",
            "expires_at_unix": 4_102_444_800_u64
        })
    }

    /// The receiver's VM record on the target, before or after adoption.
    fn receiver_vm(label: &str) -> serde_json::Value {
        let mut vm = sample_vm("src-vm");
        vm["id"] = json!(RECEIVER);
        vm["labels"] = json!({ label: VM });
        vm
    }

    fn network_state() -> serde_json::Value {
        json!({
            "vm_id": VM,
            "identity": 1,
            "phase": "quiescing",
            "generation": 1,
            "schema_compatible": true
        })
    }

    fn snapshot_body() -> serde_json::Value {
        json!({
            "schema_version": 1,
            "vm_id": VM,
            "identity": 1,
            "dataplane_schema_version": 1,
            "exported_at_unix_ms": 1,
            "conntrack": []
        })
    }

    fn scratch_journal() -> CutoverJournal {
        CutoverJournal::open(std::env::temp_dir().join(format!("cutover-{}", Uuid::new_v4())))
            .unwrap()
    }

    fn journaled(stage: CutoverStage) -> CutoverRecord {
        CutoverRecord {
            source_vm_id: vm_id(),
            stage,
            mode: MigrationMode::PreCopy,
            receiver: Some(ReceiverRecord {
                id: receiver_id(),
                token: "receiver-token".into(),
                expires_at_unix: 4_102_444_800,
            }),
            network_quiesced: true,
            snapshot: Some(serde_json::from_value(snapshot_body()).unwrap()),
        }
    }

    fn options() -> NativeMigrationOptions {
        NativeMigrationOptions {
            transfer_network_state: true,
            shared_storage_confirmed: true,
            ..Default::default()
        }
    }

    async fn mount_source_vm(source: &MockServer) {
        mount(
            source,
            "GET",
            "/v1/runtime/capabilities".into(),
            ok(json!({
                "apiVersion": "runtime.fluxvm.zyvor.io/v1",
                "scope": "node-local",
                "orchestrationOwner": "sentra",
                "migration": [{
                    "backend": "qemu",
                    "live": true,
                    "preCopy": true,
                    "postCopy": true,
                    "multifd": true,
                    "requiresSharedStorage": true,
                    "transports": ["tcp"]
                }],
                "snapshot": []
            })),
            1,
        )
        .await;
        mount(
            source,
            "GET",
            "/v1/vms".into(),
            ok(json!({"items": [sample_vm("src-vm")]})),
            1,
        )
        .await;
    }

    async fn migrate(
        mgr: &RuntimeMigrationManager,
        journal: &CutoverJournal,
    ) -> Result<(PreparedTarget, MigrationStatus)> {
        mgr.migrate_prepared_target(
            "src-vm",
            "10.0.0.9",
            &PrepareReceiverOptions::default(),
            &options(),
            journal,
        )
        .await
    }

    /// One server stands in for both nodes, so the request order can be read.
    async fn mount_transfer(lab: &MockServer, started: MigrationPhase) {
        mount_source_vm(lab).await;
        let network = format!("/v1/vms/{VM}/network/migration");
        let receivers = "/v1/migration/receivers";
        mount(
            lab,
            "GET",
            format!("/v1/vms/{VM}"),
            ok(sample_vm("src-vm")),
            1..=2,
        )
        .await;
        mount(
            lab,
            "POST",
            receivers.into(),
            ResponseTemplate::new(201).set_body_json(receiver_body()),
            1,
        )
        .await;
        mount(
            lab,
            "POST",
            format!("{receivers}/{RECEIVER}/activate"),
            ok(receiver_body()),
            1,
        )
        .await;
        mount(
            lab,
            "POST",
            format!("{network}/quiesce"),
            ok(network_state()),
            1,
        )
        .await;
        mount(
            lab,
            "GET",
            format!("{network}/export"),
            ok(snapshot_body()),
            1,
        )
        .await;
        mount(
            lab,
            "POST",
            format!("/v1/vms/{VM}/migration/start"),
            ok(json!(status(started, 5, 0))),
            1,
        )
        .await;
    }

    async fn mount_target_vm(target: &MockServer, label: &str) {
        mount(
            target,
            "GET",
            format!("/v1/vms/{RECEIVER}"),
            ok(receiver_vm(label)),
            1..=2,
        )
        .await;
    }

    async fn mount_restore(target: &MockServer) {
        for step in ["restore", "resume"] {
            mount(
                target,
                "POST",
                format!("/v1/vms/{RECEIVER}/network/migration/{step}"),
                ok(network_state()),
                1,
            )
            .await;
        }
    }

    async fn requests(server: &MockServer) -> Vec<String> {
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.method.as_str() == "POST")
            .map(|r| r.url.path().to_string())
            .collect()
    }

    #[tokio::test]
    async fn prepare_receiver_sends_the_source_record_and_activates() {
        let source = MockServer::start().await;
        let target = MockServer::start().await;
        let mut record = sample_vm("src-vm");
        record["labels"] = json!({"kept": "as sent"});
        mount(
            &source,
            "GET",
            "/v1/vms".into(),
            ok(json!({"items": [sample_vm("src-vm")]})),
            1,
        )
        .await;
        mount(
            &source,
            "GET",
            format!("/v1/vms/{VM}"),
            ok(record.clone()),
            1,
        )
        .await;
        mount(
            &target,
            "POST",
            "/v1/migration/receivers".into(),
            ResponseTemplate::new(201).set_body_json(receiver_body()),
            1,
        )
        .await;
        mount(
            &target,
            "POST",
            format!("/v1/migration/receivers/{RECEIVER}/activate"),
            ok(receiver_body()),
            1,
        )
        .await;

        let mgr = RuntimeMigrationManager::with_target(source.uri(), target.uri(), None).unwrap();
        let prepared = mgr
            .prepare_receiver("src-vm", "10.0.0.9", &PrepareReceiverOptions::default())
            .await
            .unwrap();
        assert_eq!(prepared.target_uri, "tcp:10.0.0.9:5555");
        assert_eq!(prepared.source_vm_id, vm_id());
        assert!(!format!("{prepared:?}").contains("receiver-token"));
        let sent: serde_json::Value = target.received_requests().await.unwrap()[0]
            .body_json()
            .unwrap();
        assert_eq!(sent["record"], record);
        assert_eq!(sent["listen_host"], "10.0.0.9");
        assert_eq!(sent["advertise_host"], "10.0.0.9");
    }

    #[tokio::test]
    async fn cutover_finishes_the_source_before_adopting_the_receiver() {
        let lab = MockServer::start().await;
        mount_transfer(&lab, MigrationPhase::Completed).await;
        mount_target_vm(&lab, MIGRATING_FROM_LABEL).await;
        mount(
            &lab,
            "GET",
            format!("/v1/vms/{VM}/migration/status"),
            ok(json!(status(MigrationPhase::Completed, 5, 0))),
            1,
        )
        .await;
        mount(
            &lab,
            "POST",
            format!("/v1/vms/{VM}/migration/finish"),
            ok(json!({"finished": VM})),
            1,
        )
        .await;
        mount(
            &lab,
            "POST",
            format!("/v1/migration/receivers/{RECEIVER}/adopt"),
            ok(receiver_vm(MIGRATED_FROM_LABEL)),
            1,
        )
        .await;
        mount_restore(&lab).await;
        let journal = scratch_journal();
        let mgr = RuntimeMigrationManager::with_target(lab.uri(), lab.uri(), None).unwrap();
        migrate(&mgr, &journal).await.unwrap();

        assert!(journal.load(vm_id()).unwrap().is_none());
        let network = format!("/v1/vms/{VM}/network/migration");
        assert_eq!(
            requests(&lab).await,
            [
                "/v1/migration/receivers".to_string(),
                format!("/v1/migration/receivers/{RECEIVER}/activate"),
                format!("{network}/quiesce"),
                format!("/v1/vms/{VM}/migration/start"),
                format!("/v1/vms/{VM}/migration/finish"),
                format!("/v1/migration/receivers/{RECEIVER}/adopt"),
                format!("/v1/vms/{RECEIVER}/network/migration/restore"),
                format!("/v1/vms/{RECEIVER}/network/migration/resume"),
            ]
        );
    }

    #[tokio::test]
    async fn cancel_after_completion_stops_the_cutover_before_the_source_is_removed() {
        let lab = MockServer::start().await;
        mount_transfer(&lab, MigrationPhase::Completed).await;
        mount_target_vm(&lab, MIGRATING_FROM_LABEL).await;
        // The status read just before `finish` no longer says completed.
        mount(
            &lab,
            "GET",
            format!("/v1/vms/{VM}/migration/status"),
            ok(json!(status(MigrationPhase::Cancelled, 5, 0))),
            1,
        )
        .await;
        let finish = format!("/v1/vms/{VM}/migration/finish");
        mount(&lab, "POST", finish, ResponseTemplate::new(200), 0).await;
        let journal = scratch_journal();
        let mgr = RuntimeMigrationManager::with_target(lab.uri(), lab.uri(), None).unwrap();
        let err = migrate(&mgr, &journal).await.unwrap_err();
        assert!(err.to_string().contains("has not completed"), "{err:#}");
        let record = journal.load(vm_id()).unwrap().unwrap();
        assert_eq!(record.stage, CutoverStage::FinishRequested);
        assert!(record.snapshot.is_some());
    }

    #[tokio::test]
    async fn restarted_controller_adopts_and_restores_from_the_journal() {
        let source = MockServer::start().await;
        let target = MockServer::start().await;
        mount_target_vm(&target, MIGRATING_FROM_LABEL).await;
        mount(
            &target,
            "POST",
            format!("/v1/migration/receivers/{RECEIVER}/adopt"),
            ok(receiver_vm(MIGRATED_FROM_LABEL)),
            1,
        )
        .await;
        mount_restore(&target).await;
        let journal = scratch_journal();
        journal
            .claim(&journaled(CutoverStage::SourceFinished))
            .unwrap();

        let mgr = RuntimeMigrationManager::with_target(source.uri(), target.uri(), None).unwrap();
        let outcome = mgr.recover(vm_id(), &journal, false).await.unwrap();
        assert_eq!(
            outcome,
            RecoveryOutcome::Committed {
                vm_id: receiver_id()
            }
        );
        assert!(journal.load(vm_id()).unwrap().is_none());
        assert!(source.received_requests().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn recovery_does_not_adopt_twice() {
        let source = MockServer::start().await;
        let target = MockServer::start().await;
        mount_target_vm(&target, MIGRATED_FROM_LABEL).await;
        let adopt = format!("/v1/migration/receivers/{RECEIVER}/adopt");
        mount(&target, "POST", adopt, ResponseTemplate::new(500), 0).await;
        mount_restore(&target).await;
        let journal = scratch_journal();
        journal
            .claim(&journaled(CutoverStage::SourceFinished))
            .unwrap();
        let mgr = RuntimeMigrationManager::with_target(source.uri(), target.uri(), None).unwrap();
        mgr.recover(vm_id(), &journal, false).await.unwrap();
    }

    #[tokio::test]
    async fn recovery_needs_confirmation_before_removing_a_source_copy() {
        for stage in [
            CutoverStage::TransferRequested,
            CutoverStage::FinishRequested,
        ] {
            let source = MockServer::start().await;
            let target = MockServer::start().await;
            let reads = u64::from(stage == CutoverStage::TransferRequested);
            mount(
                &source,
                "GET",
                format!("/v1/vms/{VM}/migration/status"),
                ok(json!(status(MigrationPhase::Completed, 5, 0))),
                reads,
            )
            .await;
            mount(
                &source,
                "GET",
                format!("/v1/vms/{VM}"),
                ok(sample_vm("src-vm")),
                1 - reads,
            )
            .await;
            let journal = scratch_journal();
            journal.claim(&journaled(stage)).unwrap();
            let mgr =
                RuntimeMigrationManager::with_target(source.uri(), target.uri(), None).unwrap();
            let err = mgr.recover(vm_id(), &journal, false).await.unwrap_err();
            assert!(err.to_string().contains("still paused"), "{err:#}");
            assert_eq!(journal.load(vm_id()).unwrap().unwrap().stage, stage);
            assert!(target.received_requests().await.unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn recovery_before_transfer_rolls_back_to_the_source() {
        let source = MockServer::start().await;
        let target = MockServer::start().await;
        mount(
            &target,
            "DELETE",
            format!("/v1/migration/receivers/{RECEIVER}"),
            ResponseTemplate::new(204),
            1,
        )
        .await;
        mount(
            &source,
            "POST",
            format!("/v1/vms/{VM}/network/migration/resume"),
            ok(network_state()),
            1,
        )
        .await;
        let journal = scratch_journal();
        journal.claim(&journaled(CutoverStage::Preparing)).unwrap();
        let mgr = RuntimeMigrationManager::with_target(source.uri(), target.uri(), None).unwrap();
        let outcome = mgr.recover(vm_id(), &journal, false).await.unwrap();
        assert_eq!(outcome, RecoveryOutcome::RolledBack);
        assert!(journal.load(vm_id()).unwrap().is_none());
    }

    #[tokio::test]
    async fn commit_refuses_a_receiver_made_from_another_vm() {
        let source = MockServer::start().await;
        let target = MockServer::start().await;
        mount_target_vm(&target, MIGRATING_FROM_LABEL).await;
        let mgr = RuntimeMigrationManager::with_target(source.uri(), target.uri(), None).unwrap();
        let err = mgr
            .commit(Uuid::from_u128(9), receiver_id(), "receiver-token")
            .await
            .unwrap_err();
        assert!(err.to_string().contains("was not made from"), "{err:#}");
        assert!(source.received_requests().await.unwrap().is_empty());
    }

    #[test]
    fn journal_allows_one_cutover_per_vm_and_keeps_records_private() {
        let journal = scratch_journal();
        let record = journaled(CutoverStage::Preparing);
        let running = journal.lock(vm_id()).unwrap();
        assert!(journal.lock(vm_id()).is_err());
        drop(running);
        journal.lock(vm_id()).unwrap();
        journal.claim(&record).unwrap();
        assert!(journal.claim(&record).is_err());
        journal
            .save(&journaled(CutoverStage::SourceFinished))
            .unwrap();
        assert_eq!(
            journal.load(vm_id()).unwrap().unwrap().stage,
            CutoverStage::SourceFinished
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(journal.path(vm_id()))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[tokio::test]
    async fn failed_preflight_leaves_the_source_network_alone() {
        let source = MockServer::start().await;
        mount_source_vm(&source).await;
        let quiesce = format!("/v1/vms/{VM}/network/migration/quiesce");
        mount(&source, "POST", quiesce, ResponseTemplate::new(200), 0).await;
        let mgr = RuntimeMigrationManager::new(source.uri(), None).unwrap();
        let options = NativeMigrationOptions {
            transfer_network_state: true,
            shared_storage_confirmed: false,
            ..Default::default()
        };
        let err = mgr
            .start_prepared_target("src-vm", "tcp:10.0.0.9:5555", &options)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("shared storage"), "{err:#}");
    }

    #[tokio::test]
    async fn failed_precopy_resumes_the_source_even_if_receiver_cleanup_fails() {
        let lab = MockServer::start().await;
        mount_transfer(&lab, MigrationPhase::Failed).await;
        mount(
            &lab,
            "DELETE",
            format!("/v1/migration/receivers/{RECEIVER}"),
            ResponseTemplate::new(500),
            1,
        )
        .await;
        mount(
            &lab,
            "POST",
            format!("/v1/vms/{VM}/network/migration/resume"),
            ok(network_state()),
            1,
        )
        .await;
        let journal = scratch_journal();
        let mgr = RuntimeMigrationManager::with_target(lab.uri(), lab.uri(), None).unwrap();
        let err = migrate(&mgr, &journal).await.unwrap_err();
        assert!(err.to_string().contains("cleanup unconfirmed"), "{err:#}");
        assert!(journal.load(vm_id()).unwrap().is_some());
    }
}
