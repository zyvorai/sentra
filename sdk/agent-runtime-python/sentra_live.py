# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Read Gryvia policy and Sentra host GPU claims for local placement."""
import hashlib
import json
import os
import re
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection, HTTPSConnection
from urllib.parse import urlsplit


class InventoryError(ValueError):
    """Fixed diagnostic text, never a remote payload or credential."""


def _check(ok, reason):
    if not ok:
        raise InventoryError(reason)


def _origin(url):
    _check(isinstance(url, str) and re.fullmatch(
        r"https?://[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]{1,5})?", url), "invalid inventory origin")
    parsed = urlsplit(url)
    _check(parsed.port != 0 and (parsed.scheme == "https" or parsed.hostname == "127.0.0.1"),
           "inventory requires HTTPS or IPv4 loopback")
    return (parsed.scheme, parsed.hostname, parsed.port or (443 if parsed.scheme == "https" else 80))


def _get(url, path, token):
    scheme, host, port = _origin(url)
    transport = HTTPSConnection if scheme == "https" else HTTPConnection
    conn = transport(host, port, timeout=5)
    try:
        conn.request("GET", path, headers={"Authorization": "Bearer " + token,
                                           "Accept": "application/json", "Cache-Control": "no-cache"})
        with conn.getresponse() as response:
            _check(response.status == 200, "inventory read failed")
            raw = response.read(2**20 + 1)
            _check(len(raw) <= 2**20, "inventory response too large")
            items = json.loads(raw)["items"]
            _check(isinstance(items, list) and len(items) <= 4096, "invalid inventory list")
            return items
    finally:
        conn.close()


def _uint(value):
    return type(value) is int and 0 <= value <= 2**53-1


def _policy(items, name, nodes):
    matches = [p for p in items if p["metadata"]["name"] == name]
    _check(len(matches) == 1, "missing or ambiguous Gryvia pool")
    pool = matches[0]
    spec, status = pool["spec"], pool["status"]
    ratio = spec["sharingRatio"]
    limit = spec["maxVGpusPerCard"]
    _check(spec["isolation"] == "dedicated" and spec["overcommit"] == "none"
           and type(ratio) in (int, float) and ratio == 1
           and (limit is None or (type(limit) is int and limit == 1))
           and spec["sharingPolicyRef"] in (None, "")
           and spec["allowedTenants"] in ([], ["*"]), "incompatible Gryvia policy")
    members = status["nodes"]
    _check(isinstance(members, list) and len(members) == len(nodes) and set(members) == nodes,
           "incomplete Gryvia membership")
    for other in items:
        if other is not pool:
            _check(nodes.isdisjoint(other["status"]["nodes"]), "overlapping Gryvia pools")
    count = status["physicalGPUs"]
    _check(_uint(count) and count > 0 and _uint(status["effectiveCapacity"])
           and status["effectiveCapacity"] == count and _uint(status["allocatedVGpus"])
           and status["allocatedVGpus"] == 0, "conflicting Gryvia capacity")
    return count


def _devices(items):
    # Only whole, isolated cards on a homogeneous NVIDIA host are supported.
    # Never infer free devices from utilization or nominal pool capacity.
    _check(0 < len(items) <= 256, "missing or excessive host inventory")
    models, groups, addresses = set(), set(), set()
    available = 0
    for card in items:
        address = card["bdf"].lower()
        group = card["iommu_group"]
        members = card["iommu_members"]
        _check(re.fullmatch(r"[0-9a-f]{4}:[0-9a-f]{2}:[01][0-9a-f]\.[0-7]", address)
               and _uint(group) and group not in groups and isinstance(members, list)
               and len(members) == 1 and members[0].lower() == address and address not in addresses,
               "ambiguous GPU or IOMMU membership")
        groups.add(group)
        addresses.add(address)
        memory = card.get("vram_gib")
        _check(card["vendor_id"] == 0x10de and _uint(card["device_id"]) and _uint(memory)
               and 0 < memory <= 16384 and type(card["group_bound_to_vfio"]) is bool
               and type(card["group_held"]) is bool, "unsupported device or missing evidence")
        models.add((card["device_id"], memory))
        if (card["driver"] == "vfio-pci" and card["group_bound_to_vfio"]
                and not card["group_held"] and card.get("allocated_to") is None):
            available += 1
    _check(len(models) == 1, "heterogeneous host")
    _, memory = models.pop()
    return dict(count=len(items), available=available, memory_mib=memory*1024)


class Inventory:
    """Trusted origin mapping. No endpoint or token is taken from a network response."""

    def __init__(self, sources, routes, *, clock=time.time, fetch=_get):
        self.clock, self.fetch = clock, fetch
        self.policy = hashlib.sha256(json.dumps(sources, sort_keys=True, separators=(",", ":"),
                                                allow_nan=False).encode()).hexdigest()
        self.routes = routes
        _check(isinstance(sources, dict) and set(sources) == {"gateways", "hosts"},
               "invalid live sources")
        self.gateways, self.hosts = sources["gateways"], sources["hosts"]
        _check(isinstance(self.gateways, dict) and isinstance(self.hosts, dict)
               and set(self.hosts) == set(routes) and 1 <= len(routes) <= 128,
               "supply one host source per route")
        self.groups = defaultdict(list)
        origins = set()
        clusters = set()
        requests = {}
        for key, gateway in self.gateways.items():
            _check(re.fullmatch("[A-Z][A-Z0-9_]{0,31}", key) and set(gateway) == {"cluster", "url"}
                   and gateway["cluster"] not in clusters, "invalid or duplicate gateway")
            clusters.add(gateway["cluster"])
            requests["GRYVIA_" + key] = (gateway["url"], "/api/pools")
        for alias, host in self.hosts.items():
            _check(re.fullmatch("[A-Z][A-Z0-9_]{0,31}", alias)
                   and set(host) == {"gateway", "pool", "url", "rate", "watts"}
                   and _uint(host["rate"]) and _uint(host["watts"])
                   and isinstance(host["pool"], str) and host["pool"], "invalid host policy")
            key = host["gateway"]
            _check(self.gateways[key]["cluster"] == routes[alias]["cluster"], "cluster mismatch")
            self.groups[key, host["pool"]].append(alias)
            requests["SENTRAD_" + alias] = (host["url"], "/api/ai/gpus")
        _check({k for k, _ in self.groups} == set(self.gateways), "unused gateway")
        self.requests = {}
        for name, (url, path) in requests.items():
            origin = _origin(url)
            token = os.getenv("SENTRA_" + name + "_TOKEN")
            _check(origin not in origins and token and token.isascii() and token.isprintable(),
                   "duplicate inventory endpoint or missing credential")
            origins.add(origin)
            self.requests[name] = (url, path, token)

    def collect(self, max_age, only=None):
        _check(type(max_age) is int and 1 <= max_age <= 300, "invalid inventory age limit")
        _check(only is None or only in self.hosts, "unknown inventory host")
        groups = {key: aliases for key, aliases in self.groups.items()
                  if only is None or only in aliases}
        names = {"GRYVIA_" + k for k, _ in groups}
        names.update("SENTRAD_" + a for aliases in groups.values() for a in aliases)
        started = self.clock()
        with ThreadPoolExecutor(max_workers=8) as pool:
            reads = {key: pool.submit(self.fetch, *self.requests[key]) for key in sorted(names)}
            data = {}
            for key, future in reads.items():
                try:
                    data[key] = future.result()
                except Exception:
                    raise InventoryError(f"inventory request failed for {key}") from None
        result = {}
        for (gateway, pool_name), aliases in groups.items():
            nodes = {self.routes[a]["node"] for a in aliases}
            expected = _policy(data["GRYVIA_" + gateway], pool_name, nodes)
            devices = {a: _devices(data["SENTRAD_" + a]) for a in aliases}
            _check(sum(d["count"] for d in devices.values()) == expected, "physical count mismatch")
            for alias, gpu in devices.items():
                host, route = self.hosts[alias], self.routes[alias]
                result[alias] = dict(cluster=route["cluster"], node=route["node"],
                                     resource="nvidia.com/gpu", isolation="dedicated",
                                     available=gpu["available"], memory_mib=gpu["memory_mib"],
                                     rate=host["rate"], watts=host["watts"], ready=True,
                                     observed=int(started))
        _check(0 <= self.clock() - started <= max_age, "inventory collection expired")
        return result
