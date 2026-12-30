// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! On-disk record of a cut-over, one file per source VM, so that a controller
//! restart can still finish or undo it.
//!
//! A record holds the receiver token and the exported network state. The files
//! are created readable by their owner only; keep the directory that way too.
//! The journal is local to one controller. It stops two cut-overs or recoveries
//! of a VM from running through the same directory, and is not a cluster lock or
//! a fence.

use anyhow::{bail, Context, Result};
use sentra_fluxvm_client::{MigrationMode, VmNetworkStateSnapshot};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// The last step that may have been requested. A stage is saved before the
/// request it names is sent.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CutoverStage {
    /// Receiver and source network are being prepared; no transfer requested.
    Preparing,
    /// The source was asked to start the transfer.
    TransferRequested,
    /// The source was asked to stop and remove its copy of the guest.
    FinishRequested,
    /// The source copy is gone; the receiver holds the only one.
    SourceFinished,
    /// The target VM exists; its network state may still need restoring.
    Adopted,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct ReceiverRecord {
    pub id: Uuid,
    pub token: String,
    pub expires_at_unix: u64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct CutoverRecord {
    pub source_vm_id: Uuid,
    pub stage: CutoverStage,
    pub mode: MigrationMode,
    pub receiver: Option<ReceiverRecord>,
    /// Set before the source network is quiesced.
    pub network_quiesced: bool,
    pub snapshot: Option<VmNetworkStateSnapshot>,
}

#[derive(Debug, Clone)]
pub struct CutoverJournal {
    dir: PathBuf,
}

impl CutoverJournal {
    pub fn open(dir: impl Into<PathBuf>) -> Result<Self> {
        let dir = dir.into();
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder
            .create(&dir)
            .with_context(|| format!("create cut-over journal {}", dir.display()))?;
        Ok(Self { dir })
    }

    /// Held while a cut-over or recovery of the VM runs; released on drop or
    /// when the process exits.
    pub fn lock(&self, source_vm_id: Uuid) -> Result<File> {
        let path = self.dir.join(format!("{source_vm_id}.lock"));
        let file = private_file()
            .create(true)
            .truncate(false)
            .open(&path)
            .with_context(|| format!("create {}", path.display()))?;
        file.try_lock()
            .with_context(|| format!("a cut-over of VM {source_vm_id} is already running"))?;
        Ok(file)
    }

    pub fn path(&self, source_vm_id: Uuid) -> PathBuf {
        self.dir.join(format!("{source_vm_id}.json"))
    }

    /// Create the record; fails if the VM already has one.
    pub fn claim(&self, record: &CutoverRecord) -> Result<()> {
        let path = self.path(record.source_vm_id);
        let mut file = match private_file().create_new(true).open(&path) {
            Ok(file) => file,
            Err(err) if err.kind() == ErrorKind::AlreadyExists => bail!(
                "VM {} has an unresolved cut-over ({}); recover it first",
                record.source_vm_id,
                path.display()
            ),
            Err(err) => {
                return Err(err).with_context(|| format!("create {}", path.display()));
            }
        };
        write_record(&mut file, record)?;
        self.sync_dir()
    }

    /// Replace the record atomically.
    pub fn save(&self, record: &CutoverRecord) -> Result<()> {
        let path = self.path(record.source_vm_id);
        let temp = path.with_extension("tmp");
        let mut file = private_file()
            .create(true)
            .truncate(true)
            .open(&temp)
            .with_context(|| format!("create {}", temp.display()))?;
        write_record(&mut file, record)?;
        fs::rename(&temp, &path).with_context(|| format!("replace {}", path.display()))?;
        self.sync_dir()
    }

    pub fn load(&self, source_vm_id: Uuid) -> Result<Option<CutoverRecord>> {
        let path = self.path(source_vm_id);
        let raw = match fs::read(&path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err).with_context(|| format!("read {}", path.display())),
        };
        serde_json::from_slice(&raw)
            .map(Some)
            .with_context(|| format!("unreadable cut-over record {}", path.display()))
    }

    pub fn remove(&self, source_vm_id: Uuid) -> Result<()> {
        let path = self.path(source_vm_id);
        fs::remove_file(&path).with_context(|| format!("remove {}", path.display()))?;
        self.sync_dir()
    }

    fn sync_dir(&self) -> Result<()> {
        sync_directory(&self.dir)
    }
}

fn private_file() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
}

fn write_record(file: &mut File, record: &CutoverRecord) -> Result<()> {
    file.write_all(&serde_json::to_vec(record)?)?;
    file.sync_all()?;
    Ok(())
}

fn sync_directory(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}
