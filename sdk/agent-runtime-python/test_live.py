# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import os
import tempfile
import threading
import unittest
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch

from sentra_live import Inventory, _devices, _policy
from sentra_placement import place_live
from test_gpu import deployment, record
from test_placement import task


def pool():
    return dict(metadata=dict(name="dedicated"), spec=dict(
        isolation="dedicated", sharingRatio=1.0, overcommit="none",
        allowedTenants=[], maxVGpusPerCard=None, sharingPolicyRef=None),
        status=dict(physicalGPUs=2, allocatedVGpus=0, effectiveCapacity=2,
                    utilization=0, nodes=["worker"]))


def card(n=1):
    address = f"0000:0{n}:00.0"
    return dict(bdf=address, vendor_id=4318, device_id=9860, vendor="NVIDIA",
                class_id=770, driver="vfio-pci", iommu_group=n, iommu_members=[address],
                group_bound_to_vfio=True, group_held=False, numa_node=0, vram_gib=48)


class Contract(unittest.TestCase):
    def test_only_free_bound_cards(self):
        for change in [dict(group_held=True), dict(group_bound_to_vfio=False),
                       dict(driver="nvidia"), dict(allocated_to={"deployment": "private"})]:
            result = _devices([card(), dict(card(2), **change)])
            self.assertEqual(result["available"], 1)
            self.assertEqual(result["memory_mib"], 49152)

    def test_ambiguous_devices_rejected(self):
        for change in [dict(iommu_group=1), dict(iommu_members=[]), dict(group_held=0),
                       dict(device_id=100), dict(vram_gib=None), dict(vendor_id=1000),
                       dict(vram_gib=24), dict(bdf="0000:01:00.0", iommu_members=["0000:01:00.0"])]:
            with self.assertRaises(ValueError):
                _devices([card(), dict(card(2), **change)])
        with self.assertRaises(ValueError):
            _devices([])

    def test_restricted_or_shared_policy_refused(self):
        for change in [dict(isolation="mig"), dict(sharingRatio=True), dict(sharingRatio=2),
                       dict(overcommit="soft"), dict(allowedTenants=["tenant"]),
                       dict(maxVGpusPerCard=2), dict(sharingPolicyRef="slice")]:
            item = pool()
            item["spec"].update(change)
            with self.assertRaises(ValueError):
                _policy([item], "dedicated", {"worker"})
        other = dict(pool(), metadata={"name": "another"})
        with self.assertRaises(ValueError):
            _policy([pool(), other], "dedicated", {"worker"})
        for change in [dict(nodes=["worker", "other"]), dict(allocatedVGpus=1),
                       dict(physicalGPUs=4), dict(effectiveCapacity=3)]:
            item = pool()
            item["status"].update(change)
            with self.assertRaises(ValueError):
                _policy([item], "dedicated", {"worker"})

    def test_multi_node_pool_and_skew(self):
        routes = {n: dict(cluster="east", node=n) for n in ("A", "B")}
        sources = dict(gateways={"G": dict(cluster="east", url="https://g.test")},
                       hosts={n: dict(pool="dedicated", url=f"https://{n}.test",
                                      gateway="G", rate=1, watts=5) for n in routes})
        group = pool()
        group["status"]["nodes"] = ["A", "B"]
        def read(url, path, token):
            return [group] if path == "/api/pools" else [card()]
        with patch.dict(os.environ, SENTRA_GRYVIA_G_TOKEN="g", SENTRA_SENTRAD_A_TOKEN="a",
                        SENTRA_SENTRAD_B_TOKEN="b"):
            inv = Inventory(sources, routes, fetch=read, clock=lambda: 100)
            self.assertEqual(len(inv.collect(5)), 2)
            inv.clock = iter([100, 106]).__next__
            with self.assertRaisesRegex(ValueError, "expired"):
                inv.collect(5)
            inv.clock = lambda: 100
            group["status"].update(physicalGPUs=3, effectiveCapacity=3)
            with self.assertRaisesRegex(ValueError, "count mismatch"):
                inv.collect(10)


class LiveHTTP(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.state = stack.enter_context(tempfile.TemporaryDirectory())
        self.calls = []
        self.responses = {
            "/api/pools": lambda: {"items": [pool()]},
            "/api/ai/gpus": lambda: {"items": [card(), card(2)]},
            "/v1/agents/large": lambda: deployment("large"),
            "/v1/sessions": lambda: {"items": []},
        }
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def reply(self, value):
                fixture.calls.append((self.server.role, self.path, self.headers.get("Authorization")))
                if self.path == getattr(fixture, "redirect", None):
                    self.send_response(302)
                    self.send_header("Location", fixture.routes["ONE"]["url"] + "/v1/sessions")
                else:
                    self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(value).encode())

            def do_GET(self):
                self.reply(fixture.responses[self.path]())

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                self.reply(record(body["request"]))

            def log_message(self, *args):
                pass

        def start(role):
            server = stack.enter_context(HTTPServer(("127.0.0.1", 0), Handler))
            server.role = role
            threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .02}, daemon=True).start()
            stack.callback(server.shutdown)
            return f"http://127.0.0.1:{server.server_port}"

        self.routes = {"ONE": dict(cluster="east", node="worker", url=start("runtime"))}
        self.sources = dict(gateways={"G": dict(cluster="east", url=start("gateway"))},
                            hosts={"ONE": dict(gateway="G", pool="dedicated",
                                               url=start("inventory"), rate=5, watts=250)})
        stack.enter_context(patch.dict(os.environ, SENTRA_GRYVIA_G_TOKEN="gateway",
                                       SENTRA_SENTRAD_ONE_TOKEN="inventory", SENTRA_SITE_ONE_TOKEN="runtime"))

    def run_live(self, pin=None):
        return place_live([task(1)], self.sources, self.routes, pin=pin, directory=self.state)

    def test_preview_and_confirm(self):
        preview = self.run_live()
        self.assertEqual(len(self.calls), 2)
        self.assertNotIn("0000:", str(preview))
        self.assertEqual(self.run_live(preview["pin"])["state"], "complete")
        for role, path, auth in self.calls:
            self.assertEqual(auth, "Bearer " + role)
        self.assertEqual(sum(path == "/v1/sessions/verified" for _, path, _ in self.calls), 1)

    def test_last_moment_claim_blocks_post(self):
        pin = self.run_live()["pin"]
        free = [card(), card(2)]
        busy = [card(), dict(card(2), group_held=True)]
        answers = iter([free, busy])
        self.responses["/api/ai/gpus"] = lambda: {"items": next(answers)}
        result = self.run_live(pin)
        self.assertEqual(result["state"], "blocked")
        self.assertEqual(result["sites"]["ONE"]["admission"]["reason"], "capacity")
        self.assertFalse(any(path.endswith("/verified") for _, path, _ in self.calls))

    def test_changed_inventory_policy_breaks_pin(self):
        pin = self.run_live()["pin"]
        self.sources["hosts"]["ONE"]["pool"] = "different"
        self.responses["/api/pools"] = lambda: {"items": [dict(pool(), metadata=dict(name="different"))]}
        with self.assertRaisesRegex(ValueError, "plan changed"):
            self.run_live(pin)
        self.assertFalse(any(role == "runtime" for role, _, _ in self.calls))

    def test_zero_utilization_does_not_override_allocations(self):
        self.responses["/api/ai/gpus"] = lambda: {"items": [card(), dict(card(2), allocated_to={})]}
        self.assertIsNone(self.run_live()["pin"])

    def test_reject_redirect_before_runtime(self):
        self.redirect = "/api/pools"
        with self.assertRaises(ValueError):
            self.run_live()
        self.assertFalse(any(role == "runtime" for role, _, _ in self.calls))

    def test_validate_every_source_before_fetch(self):
        self.sources["hosts"]["ONE"]["url"] = "http://untrusted.example.org"
        with self.assertRaises(ValueError):
            self.run_live()
        self.assertFalse(self.calls)
