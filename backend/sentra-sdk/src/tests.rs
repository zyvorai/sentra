// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

use super::*;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::mpsc;

/// Loopback fake that answers one request per entry and reports request lines.
fn fake_server(bodies: Vec<String>) -> (Client, mpsc::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for body in bodies {
            let (mut socket, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = socket.read(&mut buf).unwrap();
            let request = String::from_utf8_lossy(&buf[..n]);
            tx.send(request.lines().next().unwrap().to_string())
                .unwrap();
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    let client = Client::new(ClientConfig {
        endpoint,
        token: None,
    })
    .unwrap();
    (client, rx)
}

fn vm_page(name: &str, total: u64) -> String {
    format!(
        r#"{{"items":[{{"name":"{name}","state":"running","cpus":1,"memory":512,"disk":1,"image":"x","created":"2026-01-01T00:00:00Z"}}],"total":{total}}}"#
    )
}

#[tokio::test]
async fn list_vms_reads_every_page() {
    let (client, requests) = fake_server(vec![vm_page("a", 1001), vm_page("b", 1001)]);
    let vms = client.list_vms().await.unwrap();
    let names: Vec<_> = vms.iter().map(|v| v.name.as_str()).collect();
    assert_eq!(names, ["a", "b"]);
    assert!(requests.recv().unwrap().contains("offset=0&limit=1000"));
    assert!(requests.recv().unwrap().contains("offset=1000&limit=1000"));
}

#[tokio::test]
async fn metrics_keep_the_whole_response() {
    let body = r#"{"cpu_usage":12.5,"memory_usage":2048,"extra":1}"#;
    let (client, _requests) = fake_server(vec![body.into()]);
    let metrics = client.vm_metrics("web-01").await.unwrap();
    assert_eq!(metrics.cpu_usage, Some(12.5));
    assert_eq!(metrics.memory_usage, Some(2048));
    assert_eq!(metrics.raw["cpu_usage"], 12.5);
    assert_eq!(metrics.raw["extra"], 1);
}

#[tokio::test]
async fn names_must_be_a_single_path_segment() {
    // Nothing listens here: invalid names must fail before any request.
    let client = Client::new(ClientConfig {
        endpoint: "http://127.0.0.1:1".into(),
        token: None,
    })
    .unwrap();
    for name in ["", ".", "..", "a/b", "a?b", "a#b", "a%b"] {
        let error = client.delete_vm(name).await.unwrap_err().to_string();
        assert!(error.contains("invalid resource name"), "{name:?}: {error}");
    }
    assert!(path_segment("web-01.lab").is_ok());
}

#[test]
fn query_values_are_encoded() {
    assert_eq!(query_value("a b&c=d"), "a%20b%26c%3Dd");
}
