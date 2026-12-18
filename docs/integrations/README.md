# Sentra Integrations

Third-party and companion products that connect to the Sentra control plane (`sentrad`).

| Integration | Status | Document |
|-------------|--------|----------|
| **OpenStack compatibility** | Experimental | [../openstack-compat.md](../openstack-compat.md) · [Tutorial](../tutorials/08-openstack-clients.md) |
| **Machina** (macOS AI infrastructure workbench) | Planned v0.1 | [machina.md](machina.md) |
| Kubernetes operator | Shipped | [../operator/README.md](https://github.com/zyvorai/sentra/blob/main/operator/README.md) |
| Terraform | Shipped | [../terraform-provider/README.md](https://github.com/zyvorai/sentra/blob/main/terraform-provider/README.md) |
| Ansible | Shipped | [../ansible/README.md](https://github.com/zyvorai/sentra/blob/main/ansible/README.md) |
| Prometheus | Shipped | [../guides/operations/monitoring.md](../guides/operations/monitoring.md) |

Fabric's native API is documented in [api.md](../api.md) and
[backend/api-docs/openapi.yaml](https://github.com/zyvorai/sentra/blob/main/backend/api-docs/openapi.yaml). The
OpenStack façade shares the same daemon listen port (`/identity`, `/compute`,
…) — see [openstack-compat.md](../openstack-compat.md).
