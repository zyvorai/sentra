# Sentra on public clouds

Sentra runs agents in FluxVM microVMs on your Linux servers, and those need KVM. Whether a cloud instance offers KVM depends on the provider, the instance type and a setting you must enable. This section is the staged work to make cloud deployment checked and repeatable.

| Page | What it covers |
|---|---|
| [readiness.md](readiness.md) | `sentractl cloud check`, the installer preflight, and what each provider documents |

## Support matrix

"Ran" says what has actually been executed. Nothing in this table has run on a real cloud account.

| Capability | AWS | GCP | Azure | DigitalOcean | OCI |
|---|---|---|---|---|---|
| Provider detection from DMI | unit + fixture | unit + fixture | unit + fixture | unit + fixture | unit + fixture |
| Metadata query (IMDSv2 / `Metadata-Flavor` / `Metadata: true`) | unit + fixture (mock server) | unit + fixture (mock server) | unit + fixture (mock server) | not queried | not queried |
| KVM remediation text from provider docs | yes (2026-12-20) | yes (2026-12-20) | yes (2026-12-20) | says "not documented" | says "confirm in Oracle docs" |
| Real instance | **not run** | **not run** | **not run** | **not run** | **not run** |

Later stages add provisioning modules, a qualification script and identity notes; they will extend this table and keep the same rule: say what ran and where.
