// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Behind `sentractl cloud check` and the console's Cloud page (`GET /api/cloud` in sentrad): which public cloud (if any) this machine is, and whether it can run KVM guests
//! (FluxVM microVMs need `/dev/kvm`).
//!
//! Detection is two steps. The provider comes from DMI strings in sysfs, which needs no network. Only then is that
//! provider's metadata service asked, once, with short timeouts and the headers it requires (AWS IMDSv2 token, Azure
//! `Metadata: true`, GCP `Metadata-Flavor: Google`). A machine whose DMI says "not a cloud" never makes a request.
//!
//! The filesystem root and metadata base URL are parameters so tests run against fixture trees (`tests/fixtures/cloud`)
//! and a local mock server. Shell twin: `scripts/lib/cloud-check.sh` (the installers run before any binary exists); both
//! are tested against the same fixtures. Approach follows the sibling product Machina's `machinactl cloud check`.
//! Provider remediation text comes from the providers' own documentation, retrieved 2026-12-20 (docs/cloud/readiness.md).

pub mod view;

use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Aws,
    Gcp,
    Azure,
    #[serde(rename = "digitalocean")]
    DigitalOcean,
    Oci,
    /// Not a recognised public cloud (bare metal, on-prem hypervisor, or a cloud we do not detect).
    #[default]
    Other,
}

impl Provider {
    pub fn as_str(&self) -> &'static str {
        match self {
            Provider::Aws => "aws",
            Provider::Gcp => "gcp",
            Provider::Azure => "azure",
            Provider::DigitalOcean => "digitalocean",
            Provider::Oci => "oci",
            Provider::Other => "other",
        }
    }
}

pub const IMDS_BASE: &str = "http://169.254.169.254";

/// DMI strings, trimmed. Missing files read as empty.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Dmi {
    pub sys_vendor: String,
    pub product_name: String,
    pub board_asset_tag: String,
    pub chassis_asset_tag: String,
}

pub fn read_dmi(dir: &Path) -> Dmi {
    let rd = |n: &str| {
        std::fs::read_to_string(dir.join(n))
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    };
    Dmi {
        sys_vendor: rd("sys_vendor"),
        product_name: rd("product_name"),
        board_asset_tag: rd("board_asset_tag"),
        chassis_asset_tag: rd("chassis_asset_tag"),
    }
}

/// Provider from DMI alone.
pub fn detect_provider(d: &Dmi) -> Provider {
    let v = d.sys_vendor.to_ascii_lowercase();
    let p = d.product_name.to_ascii_lowercase();
    if d.chassis_asset_tag == "7783-7084-3265-9085-8269-3286-77" {
        return Provider::Azure;
    }
    if d.chassis_asset_tag.contains("OracleCloud.com")
        || d.board_asset_tag.contains("OracleCloud.com")
    {
        return Provider::Oci;
    }
    if v.contains("amazon ec2") || (v == "xen" && d.board_asset_tag.starts_with("i-")) {
        return Provider::Aws;
    }
    if p == "google compute engine" || v == "google" {
        return Provider::Gcp;
    }
    if v.contains("digitalocean") {
        return Provider::DigitalOcean;
    }
    Provider::Other
}

/// What the provider's metadata service says. Empty strings mean "not reported".
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CloudInfo {
    pub provider: Provider,
    pub instance_id: String,
    pub instance_type: String,
    pub region: String,
    pub zone: String,
    pub public_ip: String,
    pub private_ip: String,
    /// Spot / preemptible / low-priority capacity the provider may reclaim.
    pub spot: bool,
    /// Why the metadata is empty when it is (timeout, HTTP status); absent on success.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub metadata_error: String,
}

const IMDS_TIMEOUT: Duration = Duration::from_millis(1500);

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(IMDS_TIMEOUT)
        .connect_timeout(IMDS_TIMEOUT)
        .no_proxy() // metadata endpoints are link-local; a proxy must never see the token
        .build()
        .unwrap_or_default()
}

async fn get(c: &reqwest::Client, url: String, hdr: &[(&str, &str)]) -> Result<String, String> {
    let mut r = c.get(&url);
    for (k, v) in hdr {
        r = r.header(*k, *v);
    }
    let resp = r.send().await.map_err(|e| format!("{url}: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("{url}: HTTP {}", resp.status().as_u16()));
    }
    resp.text()
        .await
        .map(|t| t.trim().to_string())
        .map_err(|e| e.to_string())
}

/// Ask the provider's metadata service. Never fails: problems land in `metadata_error` and the fields stay empty, so a
/// locked-down instance (IMDS disabled) still reports its provider.
pub async fn query_metadata(provider: Provider, base: &str, dmi: &Dmi) -> CloudInfo {
    let mut info = CloudInfo {
        provider,
        ..Default::default()
    };
    let c = client();
    let base = base.trim_end_matches('/');
    let r = match provider {
        Provider::Aws => query_aws(&c, base, &mut info).await,
        Provider::Gcp => query_gcp(&c, base, &mut info).await,
        Provider::Azure => query_azure(&c, base, &mut info).await,
        _ => Ok(()),
    };
    if let Err(e) = r {
        info.metadata_error = e;
    }
    // Facts DMI already gives us when the metadata service is closed.
    if provider == Provider::Aws {
        if info.instance_type.is_empty() {
            info.instance_type = dmi.product_name.clone();
        }
        if info.instance_id.is_empty() && dmi.board_asset_tag.starts_with("i-") {
            info.instance_id = dmi.board_asset_tag.clone();
        }
    }
    info
}

async fn query_aws(c: &reqwest::Client, base: &str, i: &mut CloudInfo) -> Result<(), String> {
    // IMDSv2 only: a session token first. IMDSv1 is deliberately never used (it is the SSRF-prone mode).
    let tok = c
        .put(format!("{base}/latest/api/token"))
        .header("X-aws-ec2-metadata-token-ttl-seconds", "60")
        .send()
        .await
        .map_err(|e| format!("imds token: {e}"))?;
    if !tok.status().is_success() {
        return Err(format!("imds token: HTTP {}", tok.status().as_u16()));
    }
    let token = tok.text().await.map_err(|e| e.to_string())?;
    let h = [("X-aws-ec2-metadata-token", token.trim())];
    let m = |p: &str| format!("{base}/latest/meta-data/{p}");
    i.instance_id = get(c, m("instance-id"), &h).await?;
    i.instance_type = get(c, m("instance-type"), &h).await.unwrap_or_default();
    i.region = get(c, m("placement/region"), &h).await.unwrap_or_default();
    i.zone = get(c, m("placement/availability-zone"), &h)
        .await
        .unwrap_or_default();
    i.public_ip = get(c, m("public-ipv4"), &h).await.unwrap_or_default(); // 404 without a public address
    i.private_ip = get(c, m("local-ipv4"), &h).await.unwrap_or_default();
    i.spot = get(c, m("instance-life-cycle"), &h)
        .await
        .map(|s| s == "spot")
        .unwrap_or(false);
    Ok(())
}

async fn query_gcp(c: &reqwest::Client, base: &str, i: &mut CloudInfo) -> Result<(), String> {
    let h = [("Metadata-Flavor", "Google")];
    let m = |p: &str| format!("{base}/computeMetadata/v1/instance/{p}");
    i.instance_id = get(c, m("id"), &h).await?;
    i.instance_type = last_segment(&get(c, m("machine-type"), &h).await.unwrap_or_default());
    i.zone = last_segment(&get(c, m("zone"), &h).await.unwrap_or_default());
    i.region = gcp_region(&i.zone);
    i.public_ip = get(
        c,
        m("network-interfaces/0/access-configs/0/external-ip"),
        &h,
    )
    .await
    .unwrap_or_default();
    i.private_ip = get(c, m("network-interfaces/0/ip"), &h)
        .await
        .unwrap_or_default();
    let pre = get(c, m("scheduling/preemptible"), &h)
        .await
        .unwrap_or_default()
        .eq_ignore_ascii_case("true");
    let model = get(c, m("scheduling/provisioning-model"), &h)
        .await
        .unwrap_or_default();
    i.spot = pre || model.eq_ignore_ascii_case("spot") || model.eq_ignore_ascii_case("preemptible");
    Ok(())
}

async fn query_azure(c: &reqwest::Client, base: &str, i: &mut CloudInfo) -> Result<(), String> {
    let body = get(
        c,
        format!("{base}/metadata/instance?api-version=2021-02-01"),
        &[("Metadata", "true")],
    )
    .await?;
    parse_azure(&body, i)
}

/// Fill `i` from an Azure `/metadata/instance` document.
pub fn parse_azure(body: &str, i: &mut CloudInfo) -> Result<(), String> {
    let v: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("azure imds json: {e}"))?;
    let s = |p: &str| {
        v.pointer(p)
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    i.instance_id = s("/compute/vmId");
    i.instance_type = s("/compute/vmSize");
    i.region = s("/compute/location");
    let z = s("/compute/zone");
    // Azure reports the zone as a bare number ("2"); the label carries the region so it is unique across regions.
    i.zone = if z.is_empty() {
        String::new()
    } else {
        format!("{}-{z}", i.region)
    };
    i.private_ip = s("/network/interface/0/ipv4/ipAddress/0/privateIpAddress");
    i.public_ip = s("/network/interface/0/ipv4/ipAddress/0/publicIpAddress");
    let prio = s("/compute/priority");
    i.spot = prio.eq_ignore_ascii_case("spot") || prio.eq_ignore_ascii_case("low");
    if i.instance_id.is_empty() {
        return Err("azure imds: no compute.vmId in response".into());
    }
    Ok(())
}

fn last_segment(s: &str) -> String {
    s.rsplit('/').next().unwrap_or("").to_string()
}

/// `europe-west1-b` -> `europe-west1`.
pub fn gcp_region(zone: &str) -> String {
    zone.rsplit_once('-')
        .map(|(r, _)| r.to_string())
        .unwrap_or_default()
}

// ---------------------------------------------------------------- readiness

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Pass,
    Warn,
    Fail,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Check {
    pub name: String,
    pub status: Status,
    pub detail: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub fix: String,
}

fn chk(name: &str, status: Status, detail: impl Into<String>, fix: impl Into<String>) -> Check {
    Check {
        name: name.into(),
        status,
        detail: detail.into(),
        fix: fix.into(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Report {
    pub provider: Provider,
    pub info: CloudInfo,
    /// Running on someone else's hypervisor (CPU `hypervisor` flag), so KVM is nested.
    pub virtualized: bool,
    /// Bare-metal instance (no `hypervisor` flag, or an AWS `.metal` type).
    pub bare_metal: bool,
    /// `/dev/kvm` present.
    pub kvm_ready: bool,
    pub checks: Vec<Check>,
}

impl Report {
    pub fn ok(&self) -> bool {
        !self.checks.iter().any(|c| c.status == Status::Fail)
    }

    pub fn render(&self) -> String {
        let mut out = String::new();
        for c in &self.checks {
            let mark = match c.status {
                Status::Pass => "ok  ",
                Status::Warn => "warn",
                Status::Fail => "FAIL",
            };
            out.push_str(&format!("[{mark}] {:<18} {}\n", c.name, c.detail));
            if !c.fix.is_empty() && c.status != Status::Pass {
                out.push_str(&format!("       fix: {}\n", c.fix));
            }
        }
        out
    }
}

fn cpu_flags(root: &Path) -> Vec<String> {
    let t = std::fs::read_to_string(root.join("proc/cpuinfo")).unwrap_or_default();
    t.lines()
        .find(|l| l.starts_with("flags"))
        .and_then(|l| l.split_once(':'))
        .map(|(_, f)| f.split_whitespace().map(str::to_string).collect())
        .unwrap_or_default()
}

fn module_loaded(root: &Path, m: &str) -> bool {
    root.join("sys/module").join(m).exists()
}

/// Free GiB on the filesystem holding `path` (nearest existing parent), from `df -Pk`. `None` when unreadable.
pub fn free_gib(path: &Path) -> Option<u64> {
    let mut p = path.to_path_buf();
    while !p.exists() {
        if !p.pop() {
            return None;
        }
    }
    let out = std::process::Command::new("df")
        .arg("-Pk")
        .arg(&p)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let kib: u64 = text
        .lines()
        .nth(1)?
        .split_whitespace()
        .nth(3)?
        .parse()
        .ok()?;
    Some(kib >> 20)
}

/// Provider-specific remediation for "no usable KVM". Facts are from the providers' own documentation, retrieved
/// 2026-12-20; sizes are never listed, only how to look them up. Keep in step with `cloud_kvm_hint` in the shell twin.
pub fn kvm_remediation(p: Provider, info: &CloudInfo) -> String {
    let t = &info.instance_type;
    match p {
        Provider::Aws => format!(
            "AWS: use a bare-metal (.metal) instance type, or a virtual type that supports nested virtualization and enable it (aws ec2 run-instances --cpu-options NestedVirtualization=enabled, or modify-instance-cpu-options --nested-virtualization enabled on a stopped instance). List supporting types with: aws ec2 describe-instance-types --filters Name=processor-info.supported-features,Values=nested-virtualization. This instance type is '{t}'. Docs: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/amazon-ec2-nested-virtualization.html"
        ),
        Provider::Gcp => format!(
            "GCP: create the VM with --enable-nested-virtualization (Intel needs Haswell or newer). Per Google's page it is not available on E2, most memory-optimized series (M4 and M4N excepted), Arm, or AMD other than N4D. Also check that the nested-virtualization organization policy constraint is not enforced. This machine type is '{t}'. Docs: https://docs.cloud.google.com/compute/docs/instances/nested-virtualization/overview"
        ),
        Provider::Azure => format!(
            "Azure: pick a size whose series page lists 'Nested Virtualization: Supported' in its Feature support table (for example the Dsv5 page does). This size is '{t}'. Docs: https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/overview"
        ),
        Provider::DigitalOcean => "DigitalOcean: no DigitalOcean documentation page on nested virtualization was found (only community answers, which conflict, 2026-12-20); use a provider or shape that documents it, or bare metal.".into(),
        Provider::Oci => "OCI: a bare-metal shape gives direct KVM access. Oracle's pages on nested virtualization for virtual shapes conflict by shape and age (2026-12-20); confirm the shape in Oracle's current compute-shape documentation before relying on it.".into(),
        Provider::Other => "Enable hardware virtualization in the BIOS/hypervisor and load kvm_intel or kvm_amd (sudo modprobe kvm_intel).".into(),
    }
}

/// What the provider documents for time (retrieved 2026-12-20).
pub fn time_hint(p: Provider) -> &'static str {
    match p {
        Provider::Aws => "AWS: point chrony at the Amazon Time Sync Service: server 169.254.169.123 prefer iburst minpoll 4 maxpoll 4 in chrony.conf (https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configure-ec2-ntp.html).",
        Provider::Gcp => "GCP: Google recommends its internal NTP server metadata.google.internal as the only time source (https://docs.cloud.google.com/compute/docs/instances/configure-ntp).",
        Provider::Azure => "Azure: use the host clock with chrony: refclock PHC /dev/ptp_hyperv poll 3 dpoll -2 offset 0 stratum 2 and makestep 1.0 -1 (https://learn.microsoft.com/en-us/azure/virtual-machines/linux/time-sync).",
        _ => "Install and enable chrony (or systemd-timesyncd) so the clock is disciplined: audit-chain timestamps, TLS and JWT expiry depend on it.",
    }
}

fn time_sync_check(root: &Path, provider: Provider) -> Check {
    let exists = |p: &str| root.join(p).exists();
    if exists("run/systemd/timesync/synchronized") {
        chk(
            "time_sync",
            Status::Pass,
            "systemd-timesyncd reports the clock synchronized",
            "",
        )
    } else if [
        "run/chrony/chronyd.pid",
        "run/chronyd.pid",
        "var/run/chrony/chronyd.pid",
    ]
    .iter()
    .any(|p| exists(p))
    {
        chk(
            "time_sync",
            Status::Pass,
            "chronyd is running (sources: chronyc sources)",
            "",
        )
    } else if exists("run/ntpd.pid") {
        chk("time_sync", Status::Pass, "ntpd is running", "")
    } else {
        chk(
            "time_sync",
            Status::Warn,
            "no running time-sync daemon found",
            time_hint(provider),
        )
    }
}

/// Run the readiness checks against the filesystem rooted at `root` (`/` in production).
pub fn readiness(root: &Path, info: CloudInfo, disk_free_gib: Option<u64>) -> Report {
    let provider = info.provider;
    let flags = cpu_flags(root);
    let has = |f: &str| flags.iter().any(|x| x == f);
    let virtualized = has("hypervisor");
    let aws_metal = provider == Provider::Aws && info.instance_type.contains(".metal");
    let bare_metal = !virtualized || aws_metal;
    let cloud = provider != Provider::Other;
    let mut checks = Vec::new();

    checks.push(if cloud {
        chk(
            "provider",
            Status::Pass,
            format!(
                "{} {}",
                provider.as_str(),
                if bare_metal {
                    "(bare metal)"
                } else {
                    "(virtual machine)"
                }
            ),
            "",
        )
    } else {
        chk(
            "provider",
            Status::Pass,
            "not a recognised public cloud",
            "",
        )
    });
    if !info.metadata_error.is_empty() {
        checks.push(chk(
            "metadata",
            Status::Warn,
            format!("provider detected from DMI but the metadata service did not answer: {}", info.metadata_error),
            "Region, zone and instance id will be empty. If the metadata service is disabled or blocked by a firewall this is expected.",
        ));
    } else if cloud {
        checks.push(chk(
            "metadata",
            Status::Pass,
            format!(
                "{} {} {} in {}",
                info.instance_id, info.instance_type, info.zone, info.region
            ),
            "",
        ));
    }

    let vt = has("vmx") || has("svm");
    checks.push(if vt {
        chk("cpu_virt_flags", Status::Pass, if has("vmx") { "vmx exposed" } else { "svm exposed" }, "")
    } else {
        chk(
            "cpu_virt_flags",
            Status::Fail,
            "neither vmx nor svm in /proc/cpuinfo: the CPU virtualization extensions are not visible",
            kvm_remediation(provider, &info),
        )
    });

    let kvm_dev = root.join("dev/kvm").exists();
    let kmod = if has("svm") { "kvm_amd" } else { "kvm_intel" };
    checks.push(if kvm_dev {
        chk("dev_kvm", Status::Pass, "/dev/kvm present", "")
    } else if vt {
        chk(
            "dev_kvm",
            Status::Fail,
            "/dev/kvm missing although the CPU exposes virtualization",
            format!("Load the module: sudo modprobe {kmod}, and check: dmesg | grep -i kvm"),
        )
    } else {
        chk(
            "dev_kvm",
            Status::Fail,
            "/dev/kvm missing",
            kvm_remediation(provider, &info),
        )
    });

    checks.push(if module_loaded(root, "kvm") && module_loaded(root, kmod) {
        chk(
            "kernel_modules",
            Status::Pass,
            format!("kvm and {kmod} loaded"),
            "",
        )
    } else if vt {
        chk(
            "kernel_modules",
            Status::Warn,
            format!("kvm or {kmod} not loaded"),
            format!("sudo modprobe {kmod}"),
        )
    } else {
        chk(
            "kernel_modules",
            Status::Warn,
            "kvm modules not loaded (no virtualization flags)",
            "",
        )
    });

    if info.spot {
        checks.push(chk(
            "spot",
            Status::Warn,
            "spot / preemptible capacity: the provider can reclaim this machine at short notice",
            "Do not keep sentrad state or the only copy of an agent workspace here; the provider can stop this instance. Keep backups off-instance.",
        ));
    }

    checks.push(time_sync_check(root, provider));

    checks.push(match disk_free_gib {
        Some(g) if g >= 20 => chk("disk", Status::Pass, format!("{g} GiB free for VM and agent images"), ""),
        Some(g) if g >= 5 => chk("disk", Status::Warn, format!("{g} GiB free for VM and agent images"), "Attach a larger data disk and point the storage pool at it."),
        Some(g) => chk("disk", Status::Fail, format!("{g} GiB free for VM and agent images"), "Attach a data disk (cloud network disks are fine for a single node) and mount it on /var/lib/sentrad/images."),
        None => chk("disk", Status::Warn, "could not read free space", ""),
    });

    Report {
        provider,
        info,
        virtualized,
        bare_metal,
        kvm_ready: kvm_dev,
        checks,
    }
}

/// Detect against the real machine.
pub async fn detect_and_check() -> Report {
    detect_and_check_at(Path::new("/"), IMDS_BASE).await
}

pub async fn detect_and_check_at(root: &Path, imds_base: &str) -> Report {
    let dmi = read_dmi(&root.join("sys/class/dmi/id"));
    let provider = detect_provider(&dmi);
    let info = if provider == Provider::Other {
        CloudInfo::default()
    } else {
        query_metadata(provider, imds_base, &dmi).await
    };
    let disk = free_gib(&root.join("var/lib/sentrad/images"));
    readiness(root, info, disk)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    pub(crate) fn fixture_root(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../tests/fixtures/cloud")
            .join(name)
    }
    pub(crate) fn fx(p: &str, f: &str) -> String {
        std::fs::read_to_string(fixture_root(p).join(f))
            .unwrap()
            .trim()
            .to_string()
    }
    fn dmi_of(p: &str) -> Dmi {
        read_dmi(&fixture_root(p).join("dmi"))
    }

    /// Minimal HTTP mock: serves the fixture files, enforces the provider-required headers, and records requests.
    pub(crate) struct Mock {
        pub(crate) base: String,
        pub(crate) seen: Arc<Mutex<Vec<String>>>,
    }
    pub(crate) async fn mock(token_status: u16) -> Mock {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let aws: HashMap<&str, &str> = HashMap::from([
            ("instance-id", "instance-id"),
            ("instance-type", "instance-type"),
            ("placement/region", "region"),
            ("placement/availability-zone", "az"),
            ("public-ipv4", "public-ipv4"),
            ("local-ipv4", "local-ipv4"),
            ("instance-life-cycle", "life-cycle"),
        ]);
        let gcp: HashMap<&str, &str> = HashMap::from([
            ("id", "id"),
            ("machine-type", "machine-type"),
            ("zone", "zone"),
            (
                "network-interfaces/0/access-configs/0/external-ip",
                "external-ip",
            ),
            ("network-interfaces/0/ip", "ip"),
            ("scheduling/preemptible", "preemptible"),
            ("scheduling/provisioning-model", "provisioning-model"),
        ]);
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = l.accept().await else {
                    return;
                };
                let (aws, gcp, log) = (aws.clone(), gcp.clone(), log.clone());
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let mut lines = req.lines();
                    let first = lines.next().unwrap_or("").to_string();
                    let mut parts = first.split_whitespace();
                    let (method, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
                    let hdr = |name: &str| {
                        req.lines().find_map(|l| {
                            l.split_once(':')
                                .filter(|(k, _)| k.eq_ignore_ascii_case(name))
                                .map(|(_, v)| v.trim().to_string())
                        })
                    };
                    log.lock().unwrap().push(format!("{method} {path}"));
                    let (code, body) = if method == "PUT" && path == "/latest/api/token" {
                        if token_status == 200
                            && hdr("X-aws-ec2-metadata-token-ttl-seconds").is_some()
                        {
                            (200, fx("aws/imds", "token"))
                        } else {
                            (token_status, String::new())
                        }
                    } else if let Some(k) = path.strip_prefix("/latest/meta-data/") {
                        if hdr("X-aws-ec2-metadata-token").as_deref()
                            != Some(fx("aws/imds", "token").as_str())
                        {
                            (401, String::new())
                        } else {
                            aws.get(k)
                                .map(|f| (200, fx("aws/imds", f)))
                                .unwrap_or((404, String::new()))
                        }
                    } else if let Some(k) = path.strip_prefix("/computeMetadata/v1/instance/") {
                        if hdr("Metadata-Flavor").as_deref() != Some("Google") {
                            (403, String::new())
                        } else {
                            gcp.get(k)
                                .map(|f| (200, fx("gcp/imds", f)))
                                .unwrap_or((404, String::new()))
                        }
                    } else if path.starts_with("/metadata/instance") {
                        if hdr("Metadata").as_deref() != Some("true") {
                            (400, String::new())
                        } else {
                            (200, fx("azure/imds", "instance.json"))
                        }
                    } else {
                        (404, String::new())
                    };
                    let resp = format!("HTTP/1.1 {code} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = s.write_all(resp.as_bytes()).await;
                });
            }
        });
        Mock { base, seen }
    }

    /// A fake host root: DMI of `p`, a cpuinfo with `flags`, optional /dev/kvm and loaded modules.
    pub(crate) fn mkroot(p: &str, flags: &str, kvm: bool, modules: &[&str]) -> tempdir::Dir {
        let d = tempdir::Dir::new();
        let r = d.path();
        std::fs::create_dir_all(r.join("proc")).unwrap();
        std::fs::create_dir_all(r.join("dev")).unwrap();
        std::fs::create_dir_all(r.join("sys/class/dmi/id")).unwrap();
        for f in [
            "sys_vendor",
            "product_name",
            "board_asset_tag",
            "chassis_asset_tag",
        ] {
            std::fs::copy(
                fixture_root(p).join("dmi").join(f),
                r.join("sys/class/dmi/id").join(f),
            )
            .unwrap();
        }
        std::fs::write(
            r.join("proc/cpuinfo"),
            format!("processor\t: 0\nflags\t\t: {flags}\n"),
        )
        .unwrap();
        if kvm {
            std::fs::write(r.join("dev/kvm"), "").unwrap();
        }
        for m in modules {
            std::fs::create_dir_all(r.join("sys/module").join(m)).unwrap();
        }
        d
    }

    /// Tiny temp-dir helper (no extra dev-dependency).
    pub(crate) mod tempdir {
        use std::path::{Path, PathBuf};
        pub struct Dir(PathBuf);
        impl Dir {
            pub fn new() -> Self {
                use std::sync::atomic::{AtomicU32, Ordering};
                static N: AtomicU32 = AtomicU32::new(0);
                let p = std::env::temp_dir().join(format!(
                    "sentractl-cloud-{}-{}",
                    std::process::id(),
                    N.fetch_add(1, Ordering::SeqCst)
                ));
                std::fs::create_dir_all(&p).unwrap();
                Dir(p)
            }
            pub fn path(&self) -> &Path {
                &self.0
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    #[test]
    fn provider_comes_from_dmi() {
        for (name, want) in [
            ("aws", Provider::Aws),
            ("gcp", Provider::Gcp),
            ("azure", Provider::Azure),
            ("digitalocean", Provider::DigitalOcean),
            ("oci", Provider::Oci),
            ("other", Provider::Other),
        ] {
            assert_eq!(detect_provider(&dmi_of(name)), want, "{name}");
        }
    }

    #[test]
    fn xen_based_aws_is_recognised_by_instance_tag() {
        let d = Dmi {
            sys_vendor: "Xen".into(),
            product_name: "HVM domU".into(),
            board_asset_tag: "i-0abc".into(),
            ..Default::default()
        };
        assert_eq!(detect_provider(&d), Provider::Aws);
        let d = Dmi {
            sys_vendor: "Xen".into(),
            product_name: "HVM domU".into(),
            ..Default::default()
        };
        assert_eq!(detect_provider(&d), Provider::Other);
    }

    #[test]
    fn missing_dmi_is_other() {
        assert_eq!(
            detect_provider(&read_dmi(Path::new("/nonexistent"))),
            Provider::Other
        );
    }

    #[tokio::test]
    async fn aws_uses_imdsv2_and_reads_the_fields() {
        let m = mock(200).await;
        let i = query_metadata(Provider::Aws, &m.base, &dmi_of("aws")).await;
        assert_eq!(i.instance_id, "i-0123456789abcdef0");
        assert_eq!(i.instance_type, "m8i.xlarge");
        assert_eq!(
            (i.region.as_str(), i.zone.as_str()),
            ("us-east-1", "us-east-1b")
        );
        assert_eq!(
            (i.public_ip.as_str(), i.private_ip.as_str()),
            ("203.0.113.10", "10.0.1.25")
        );
        assert!(i.spot);
        assert!(i.metadata_error.is_empty(), "{}", i.metadata_error);
        assert_eq!(
            m.seen.lock().unwrap()[0],
            "PUT /latest/api/token",
            "token is requested first"
        );
    }

    #[tokio::test]
    async fn aws_without_a_token_does_not_fall_back_to_imdsv1() {
        let m = mock(403).await;
        let i = query_metadata(Provider::Aws, &m.base, &dmi_of("aws")).await;
        assert!(i.metadata_error.contains("403"), "{}", i.metadata_error);
        assert_eq!(i.instance_type, "m8i.xlarge"); // from DMI product_name
        assert_eq!(i.instance_id, "i-0123456789abcdef0"); // from DMI board_asset_tag
        assert_eq!(i.region, "");
        let seen = m.seen.lock().unwrap();
        assert!(
            seen.iter().all(|r| r.starts_with("PUT ")),
            "a GET would be an IMDSv1 fallback: {seen:?}"
        );
    }

    #[tokio::test]
    async fn gcp_sends_the_flavor_header_and_derives_region() {
        let m = mock(200).await;
        let i = query_metadata(Provider::Gcp, &m.base, &dmi_of("gcp")).await;
        assert!(i.metadata_error.is_empty(), "{}", i.metadata_error);
        assert_eq!(i.instance_type, "n2-standard-4");
        assert_eq!(
            (i.zone.as_str(), i.region.as_str()),
            ("europe-west1-b", "europe-west1")
        );
        assert!(i.spot);
    }

    #[tokio::test]
    async fn azure_sends_the_metadata_header() {
        let m = mock(200).await;
        let i = query_metadata(Provider::Azure, &m.base, &dmi_of("azure")).await;
        assert!(i.metadata_error.is_empty(), "{}", i.metadata_error);
        assert_eq!(i.instance_type, "Standard_D4s_v5");
        assert_eq!(
            (i.zone.as_str(), i.region.as_str(), i.private_ip.as_str()),
            ("westeurope-2", "westeurope", "10.1.0.4")
        );
        assert!(i.spot);
    }

    #[tokio::test]
    async fn unreachable_metadata_is_a_warning_not_a_failure() {
        let root = mkroot("gcp", "fpu hypervisor vmx", true, &["kvm", "kvm_intel"]);
        let r = detect_and_check_at(root.path(), "http://127.0.0.1:9").await;
        assert!(r.ok(), "{}", r.render());
        let md = r.checks.iter().find(|c| c.name == "metadata").unwrap();
        assert_eq!(md.status, Status::Warn);
        assert!(md.detail.contains("did not answer"));
    }

    #[tokio::test]
    async fn non_cloud_makes_no_metadata_request() {
        let m = mock(200).await;
        let root = mkroot("other", "fpu vmx", true, &["kvm", "kvm_intel"]);
        let r = detect_and_check_at(root.path(), &m.base).await;
        assert_eq!(r.provider, Provider::Other);
        assert!(m.seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn missing_vmx_fails_with_the_providers_remediation() {
        let m = mock(200).await;
        for (p, needle) in [
            ("aws", "NestedVirtualization=enabled"),
            ("gcp", "--enable-nested-virtualization"),
            ("azure", "Nested Virtualization: Supported"),
        ] {
            let root = mkroot(p, "fpu hypervisor", false, &[]);
            let r = detect_and_check_at(root.path(), &m.base).await;
            assert!(!r.ok(), "{p}");
            assert!(!r.kvm_ready);
            let fix = &r
                .checks
                .iter()
                .find(|c| c.name == "cpu_virt_flags")
                .unwrap()
                .fix;
            assert!(fix.contains(needle), "{p}: {fix}");
        }
    }

    #[test]
    fn nested_but_no_dev_kvm_points_at_modprobe() {
        let root = mkroot("aws", "fpu hypervisor vmx", false, &[]);
        let info = CloudInfo {
            provider: Provider::Aws,
            instance_type: "m8i.xlarge".into(),
            ..Default::default()
        };
        let r = readiness(root.path(), info, Some(100));
        let c = r.checks.iter().find(|c| c.name == "dev_kvm").unwrap();
        assert_eq!(c.status, Status::Fail);
        assert!(c.fix.contains("modprobe kvm_intel"));
    }

    #[test]
    fn bare_metal_is_no_hypervisor_flag_or_aws_metal() {
        let root = mkroot("aws", "fpu vmx", true, &["kvm", "kvm_intel"]);
        assert!(
            readiness(
                root.path(),
                CloudInfo {
                    provider: Provider::Aws,
                    ..Default::default()
                },
                Some(100)
            )
            .bare_metal
        );
        let root = mkroot("aws", "fpu hypervisor vmx", true, &["kvm", "kvm_intel"]);
        let metal = CloudInfo {
            provider: Provider::Aws,
            instance_type: "c7i.metal-24xl".into(),
            ..Default::default()
        };
        assert!(readiness(root.path(), metal, Some(100)).bare_metal);
        assert!(
            !readiness(
                root.path(),
                CloudInfo {
                    provider: Provider::Aws,
                    instance_type: "m8i.xlarge".into(),
                    ..Default::default()
                },
                Some(100)
            )
            .bare_metal
        );
    }

    #[test]
    fn disk_thresholds_and_time_sync_and_spot() {
        let root = mkroot("gcp", "fpu hypervisor vmx", true, &["kvm", "kvm_intel"]);
        let info = CloudInfo {
            provider: Provider::Gcp,
            spot: true,
            ..Default::default()
        };
        let status = |r: &Report, n: &str| r.checks.iter().find(|c| c.name == n).map(|c| c.status);
        assert_eq!(
            status(&readiness(root.path(), info.clone(), Some(100)), "disk"),
            Some(Status::Pass)
        );
        assert_eq!(
            status(&readiness(root.path(), info.clone(), Some(10)), "disk"),
            Some(Status::Warn)
        );
        assert_eq!(
            status(&readiness(root.path(), info.clone(), Some(1)), "disk"),
            Some(Status::Fail)
        );
        let r = readiness(root.path(), info.clone(), Some(100));
        assert_eq!(status(&r, "spot"), Some(Status::Warn));
        let t = r.checks.iter().find(|c| c.name == "time_sync").unwrap();
        assert_eq!(t.status, Status::Warn);
        assert!(t.fix.contains("metadata.google.internal"));
        std::fs::create_dir_all(root.path().join("run/chrony")).unwrap();
        std::fs::write(root.path().join("run/chrony/chronyd.pid"), "1").unwrap();
        assert_eq!(
            status(&readiness(root.path(), info, Some(100)), "time_sync"),
            Some(Status::Pass)
        );
    }

    #[test]
    fn json_shape_matches_the_shell_twin() {
        let root = mkroot("aws", "fpu hypervisor vmx", true, &["kvm", "kvm_intel"]);
        let r = readiness(
            root.path(),
            CloudInfo {
                provider: Provider::Aws,
                ..Default::default()
            },
            Some(100),
        );
        let v = serde_json::to_value(&r).unwrap();
        for k in [
            "provider",
            "info",
            "virtualized",
            "bare_metal",
            "kvm_ready",
            "checks",
        ] {
            assert!(v.get(k).is_some(), "{k}");
        }
        assert_eq!(v["checks"][0]["status"], "pass");
        assert_eq!(v["provider"], "aws");
    }
}
