# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from sentra_library import import_release, release_bytes
from test_evals import case, run


@unittest.skipUnless(shutil.which("ssh-keygen"), "OpenSSH required")
class Release(unittest.TestCase):
    def test_signature_and_gate(self):
        with tempfile.TemporaryDirectory() as directory:
            key = Path(directory) / "test"
            allow = Path(directory) / "allow"
            manifest = Path(directory) / "release"
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
            allow.write_text("ops " + key.with_suffix(".pub").read_text())
            source = dict(repo="org/skills", scope="ops", commit="1"*40)
            digest = "a"*64
            runs = [run(case("fixture")), run(case("fixture"), agent_version="b"*12)]
            gate = dict(pin="b"*64, max_cost=.3, baseline_id=runs[0]["id"])
            args = source, digest, runs, gate
            manifest.write_bytes(release_bytes(*args))
            subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-n", "sentra-skill-release-v1",
                            "-f", str(key), str(manifest)], check=True)
            opts = dict(signer="ops", allowed_signers=allow, signature=str(manifest)+".sig")
            client = Mock()
            library = dict(source, digest=digest, conflicts=0, skills=[dict(name="ops")])
            client._request.return_value = dict(preview=True, library=library, record=library)
            plan = import_release(client, *args, **opts)
            self.assertEqual(import_release(client, *args, expect=plan["review"], **opts), library)
            self.assertEqual(client._request.call_args.args[2]["confirm"], digest)
            client.reset_mock()
            source["scope"] = "other"
            with self.assertRaisesRegex(ValueError, "untrusted"):
                import_release(client, *args, **opts)
            runs[-1]["results"][0]["passed"] = False
            with self.assertRaisesRegex(ValueError, "held"):
                import_release(client, *args, **opts)
            client._request.assert_not_called()
