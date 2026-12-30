// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Signing a skill folder. The bytes signed are the ones the agent runtime checks (`skills::signing_payload` in
//! `agent-runtime`), computed here from the files on disk so the author never signs something a server told them to.

use anyhow::{bail, Context, Result};
use base64::Engine;
use ed25519_dalek::{pkcs8::DecodePrivateKey, Signer, SigningKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

/// The signature file in a skill folder. It travels with the skill and is not one of its files.
pub const SIGNATURE_FILE: &str = "SKILL.sig";

/// Take `SKILL.sig` out of the folder's files and parse it, if it is there.
pub fn take_signature(files: &mut Vec<Value>) -> Result<Option<Value>> {
    let Some(at) = files.iter().position(|f| f["path"] == SIGNATURE_FILE) else {
        return Ok(None);
    };
    let file = files.remove(at);
    let raw = decode(&file)?;
    let signature: Value = serde_json::from_slice(&raw)
        .ok()
        .filter(|v: &Value| v["public_key"].is_string() && v["signature"].is_string())
        .with_context(|| format!("{SIGNATURE_FILE} is not a signature"))?;
    Ok(Some(signature))
}

/// `description:` from the `---` front matter of `SKILL.md`, read the way a library import reads it.
pub fn front_matter_description(files: &[Value]) -> Option<String> {
    let skill_md = files.iter().find(|f| f["path"] == "SKILL.md")?;
    let raw = decode(skill_md).ok()?;
    let block = std::str::from_utf8(&raw).ok()?.strip_prefix("---")?;
    block.split("\n---").next()?.lines().find_map(|l| {
        let v = l
            .trim()
            .strip_prefix("description:")?
            .trim()
            .trim_matches(['"', '\'']);
        (!v.is_empty()).then(|| v.chars().take(500).collect())
    })
}

/// Read an Ed25519 private key in PEM (PKCS#8), as `openssl genpkey -algorithm ed25519` writes it. Refuses a key
/// that lies inside the skill folder, which would publish it.
pub fn load_key(key: &str, skill_dir: &Path) -> Result<SigningKey> {
    let path = std::fs::canonicalize(key).with_context(|| format!("reading {key}"))?;
    if path.starts_with(std::fs::canonicalize(skill_dir)?) {
        bail!("the private key is inside the skill folder; move it out");
    }
    let pem = std::fs::read_to_string(&path).with_context(|| format!("reading {key}"))?;
    SigningKey::from_pkcs8_pem(&pem)
        .map_err(|_| anyhow::anyhow!("{key} is not an unencrypted Ed25519 private key in PEM"))
}

pub fn public_key(key: &SigningKey) -> String {
    hex::encode(key.verifying_key().to_bytes())
}

/// The `signature` object of `POST /v1/skills`.
pub fn sign(
    key: &SigningKey,
    name: &str,
    scope: Option<&str>,
    description: Option<&str>,
    files: &[Value],
) -> Result<Value> {
    let payload = payload(name, scope, description, files)?;
    Ok(json!({
        "public_key": public_key(key),
        "signature": hex::encode(key.sign(payload.as_bytes()).to_bytes()),
    }))
}

fn decode(file: &Value) -> Result<Vec<u8>> {
    base64::engine::general_purpose::STANDARD
        .decode(file["content_base64"].as_str().unwrap_or_default())
        .context("skill file content is not base64")
}

fn payload(
    name: &str,
    scope: Option<&str>,
    description: Option<&str>,
    files: &[Value],
) -> Result<String> {
    let mut sorted = BTreeMap::new();
    for file in files {
        let path = file["path"].as_str().context("skill file without a path")?;
        let executable = file["executable"].as_bool().unwrap_or(false);
        sorted.insert(path, (decode(file)?, executable));
    }
    let mut hasher = Sha256::new();
    for part in [name, scope.unwrap_or("")] {
        hasher.update(part.as_bytes());
        hasher.update([0x1f]);
    }
    for (path, (bytes, executable)) in &sorted {
        hasher.update(path.as_bytes());
        hasher.update([0, u8::from(*executable)]);
        hasher.update((bytes.len() as u64).to_be_bytes());
        hasher.update(bytes);
    }
    let described = hex::encode(Sha256::digest(description.unwrap_or("").as_bytes()));
    Ok(format!(
        "zyvor-skill-v1\n{}\n{described}",
        hex::encode(hasher.finalize())
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::pkcs8::{spki::der::pem::LineEnding, EncodePrivateKey};

    fn file(path: &str, content: &str) -> Value {
        json!({"path": path, "content_base64": base64::engine::general_purpose::STANDARD.encode(content),
               "executable": false})
    }

    /// The same vector as `signing_payload_is_stable` in `agent-runtime/src/skills.rs`.
    #[test]
    fn the_payload_matches_the_runtime() {
        let files = [
            file("scripts/run.sh", "echo hi"),
            file("SKILL.md", "# skill"),
        ];
        assert_eq!(
            payload("notes", Some("prod"), Some("does things"), &files).unwrap(),
            "zyvor-skill-v1\n9ae7091f329fc8f5e5079def878fd56068b091c0ff6b6de4d4c690cf79539b75\n767bafd6421d81bf321426826db8e5519f33044a64c9c32b34a83dc27187a75b"
        );
    }

    #[test]
    fn the_signature_file_is_taken_out_and_front_matter_is_read() {
        let mut files = vec![
            file("SKILL.md", "---\ndescription: \"Review a diff\"\n---\nbody"),
            file(SIGNATURE_FILE, r#"{"public_key":"aa","signature":"bb"}"#),
        ];
        assert_eq!(
            take_signature(&mut files).unwrap().unwrap()["public_key"],
            "aa"
        );
        assert_eq!(files.len(), 1);
        assert_eq!(take_signature(&mut files).unwrap(), None);
        assert_eq!(
            front_matter_description(&files).as_deref(),
            Some("Review a diff")
        );
        let mut junk = vec![file(SIGNATURE_FILE, "nope")];
        assert!(take_signature(&mut junk).is_err());
    }

    #[test]
    fn a_pem_key_signs_and_one_inside_the_folder_is_refused() {
        let root = std::env::temp_dir().join(format!("sentractl-sign-{}", std::process::id()));
        let skill = root.join("skill");
        std::fs::create_dir_all(&skill).unwrap();
        let key = SigningKey::from_bytes(&[9; 32]);
        let pem = key.to_pkcs8_pem(LineEnding::LF).unwrap();
        let outside = root.join("author.pem");
        let inside = skill.join("author.pem");
        std::fs::write(&outside, pem.as_bytes()).unwrap();
        std::fs::write(&inside, pem.as_bytes()).unwrap();
        let loaded = load_key(outside.to_str().unwrap(), &skill).unwrap();
        assert_eq!(public_key(&loaded), public_key(&key));
        assert!(load_key(inside.to_str().unwrap(), &skill).is_err());
        let files = [file("SKILL.md", "x")];
        let signature = sign(&loaded, "s", None, None, &files).unwrap();
        let parsed = ed25519_dalek::Signature::from_slice(
            &hex::decode(signature["signature"].as_str().unwrap()).unwrap(),
        )
        .unwrap();
        key.verifying_key()
            .verify_strict(
                payload("s", None, None, &files).unwrap().as_bytes(),
                &parsed,
            )
            .unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
}
