# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Tests for scripts/cloud/identity-config.py: generated trust configuration and the discovery / key set / token checks.

Offline. The sample token and key set are built here with `openssl` (P-256), shaped exactly like the runtime's
(tests/fixtures/cloud/identity/contract.json is the shared contract; the Rust side asserts the real runtime output against it).
Run: python3 -I tests/cloud/test_identity_config.py   (needs openssl on PATH)
"""
import base64
import importlib.util
import json
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("identity_config", ROOT / "scripts/cloud/identity-config.py")
ic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ic)
CONTRACT = json.loads((ROOT / "tests/fixtures/cloud/identity/contract.json").read_text())
ISSUER = "https://sentra.example.com"


def b64(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def p256_xy():
    """A fresh P-256 public key's x and y, from openssl."""
    with tempfile.TemporaryDirectory() as d:
        k = pathlib.Path(d) / "k.pem"
        subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", str(k)], check=True, capture_output=True)
        out = subprocess.run(["openssl", "ec", "-in", str(k), "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout
    point = out[-65:]
    assert point[0] == 4
    return point[1:33], point[33:]


def jwk(kid):
    x, y = p256_xy()
    return {"kty": "EC", "crv": "P-256", "alg": "ES256", "use": "sig", "kid": kid, "x": b64(x), "y": b64(y)}


def token(kid="k1", iss=ISSUER, aud="sts.amazonaws.com", exp=4_000_000_000, sub="agent:invoice-bot"):
    h = {"alg": "ES256", "typ": "JWT", "kid": kid}
    c = {"iss": iss, "sub": sub, "agent": "invoice-bot", "version": "v1", "aud": aud, "iat": 1, "exp": exp, "jti": "00000000-0000-0000-0000-000000000000"}
    return f"{b64(json.dumps(h).encode())}.{b64(json.dumps(c).encode())}.{b64(b'x' * 64)}"


def discovery(**over):
    d = {"issuer": ISSUER, "jwks_uri": f"{ISSUER}/.well-known/jwks.json", "id_token_signing_alg_values_supported": ["ES256"],
         "subject_types_supported": ["public"], "response_types_supported": ["id_token"],
         "claims_supported": ["iss", "sub", "aud", "exp", "iat", "jti", "agent", "version"]}
    d.update(over)
    return d


class Generators(unittest.TestCase):
    def test_aws_trust_policy_pins_audience_and_exact_subject(self):
        out = ic.aws(ISSUER, "invoice-bot", "123456789012", "sts.amazonaws.com")
        st = out["trust_policy"]["Statement"][0]
        self.assertEqual(st["Principal"]["Federated"], "arn:aws:iam::123456789012:oidc-provider/sentra.example.com")
        self.assertEqual(st["Action"], "sts:AssumeRoleWithWebIdentity")
        self.assertEqual(st["Condition"]["StringEquals"], {"sentra.example.com:aud": "sts.amazonaws.com", "sentra.example.com:sub": "agent:invoice-bot"})
        self.assertNotIn("StringLike", st["Condition"])
        self.assertEqual(out["oidc_provider"], {"Url": ISSUER, "ClientIDList": ["sts.amazonaws.com"]})

    def test_aws_keeps_the_issuer_path_in_the_arn_and_condition_keys(self):
        out = ic.aws("https://sentra.example.com/idp", "a", "123456789012", "x")
        st = out["trust_policy"]["Statement"][0]
        self.assertTrue(st["Principal"]["Federated"].endswith("oidc-provider/sentra.example.com/idp"))
        self.assertIn("sentra.example.com/idp:sub", st["Condition"]["StringEquals"])

    def test_aws_refuses_a_port_in_the_issuer(self):
        with self.assertRaises(ic.Refused):
            ic.aws("https://sentra.example.com:8443", "a", "123456789012", "x")

    def test_entra_credential_body(self):
        out = ic.entra(ISSUER, "invoice-bot", None)
        self.assertEqual(out["issuer"], ISSUER)
        self.assertEqual(out["subject"], "agent:invoice-bot")
        self.assertEqual(out["audiences"], ["api://AzureADTokenExchange"])
        self.assertRegex(out["name"], r"^[A-Za-z0-9][A-Za-z0-9_-]{2,119}$")

    def test_entra_name_is_url_friendly_even_for_dotted_agents(self):
        self.assertRegex(ic.entra(ISSUER, "my.agent_1", None)["name"], r"^[A-Za-z0-9][A-Za-z0-9_-]{2,119}$")

    def test_gcp_principal_and_commands(self):
        out = ic.gcp(ISSUER, "invoice-bot", "sentra", "123456789", "sentra-pool", "sentra-oidc", "sa@p.iam.gserviceaccount.com")
        self.assertEqual(out["principal"], "principal://iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/sentra-pool/subject/agent:invoice-bot")
        self.assertIn("--issuer-uri=https://sentra.example.com", out["commands"][0])
        self.assertIn("--attribute-mapping=google.subject=assertion.sub", out["commands"][0])
        self.assertIn("--role=roles/iam.workloadIdentityUser", out["commands"][1])

    def test_gcp_refuses_a_project_id_where_the_number_is_needed(self):
        with self.assertRaises(ic.Refused):
            ic.gcp(ISSUER, "a", "x", "my-project", "sentra-pool", "sentra-oidc")

    def test_inputs_the_runtime_or_a_provider_would_reject(self):
        for bad in ("http://sentra.example.com", "https://sentra.example.com/", "https://sentra.example.com?x=1", "https://", "https://a b.example"):
            with self.assertRaises(ic.Refused, msg=bad):
                ic.issuer_url(bad)
        for bad in ("", "a b", "a/b", "x" * 81, "agent:x", "*"):
            with self.assertRaises(ic.Refused, msg=bad):
                ic.agent_name(bad)
        with self.assertRaises(ic.Refused):
            ic.entra(ISSUER, "a", "api://*")
        with self.assertRaises(ic.Refused):
            ic.aws(ISSUER, "a", "123456789012", "*")

    def test_subject_is_never_a_wildcard(self):
        for fn in (lambda: ic.aws(ISSUER, "a", "123456789012", "x"), lambda: ic.entra(ISSUER, "a", None), lambda: ic.gcp(ISSUER, "a", "x", "1", "pool-a", "prov-a")):
            self.assertNotIn("*", json.dumps(fn()))


class Contract(unittest.TestCase):
    def test_generator_contract_equals_the_shared_contract(self):
        for key in ("token_header", "token_claims", "jwk", "discovery"):
            self.assertEqual(ic.CONTRACT[key], CONTRACT[key], key)
        self.assertEqual(ic.SUBJECT_PREFIX, CONTRACT["subject_prefix"])


class Checks(unittest.TestCase):
    def test_good_discovery_keys_and_token_pass(self):
        jw = {"keys": [jwk("k1"), jwk("k2")]}
        self.assertEqual(ic.check_discovery(discovery(), ISSUER), [])
        self.assertEqual(ic.check_jwks(jw), [])
        self.assertEqual(ic.check_token(token(), ISSUER, "sts.amazonaws.com", jw), [])

    def test_discovery_problems(self):
        self.assertTrue(any("ES256" in p for p in ic.check_discovery(discovery(id_token_signing_alg_values_supported=["RS256"]), ISSUER)))
        self.assertTrue(any("id_token" in p for p in ic.check_discovery(discovery(response_types_supported=["code"]), ISSUER)))
        self.assertTrue(any("issuer does not equal" in p for p in ic.check_discovery(discovery(issuer="https://other.example"), ISSUER)))
        self.assertTrue(any("claims_supported lacks iat" in p for p in ic.check_discovery(discovery(claims_supported=["iss", "sub", "aud"]), ISSUER)))

    def test_a_private_key_in_the_key_set_is_flagged(self):
        k = jwk("k1")
        k["d"] = b64(b"s" * 32)
        problems = ic.check_jwks({"keys": [k]})
        self.assertTrue(any("private" in p for p in problems), problems)

    def test_aws_limit_of_100_ec_keys(self):
        keys = [jwk(f"k{i}") for i in range(3)]
        keys = (keys * 40)[:101]
        for i, k in enumerate(keys):
            k["kid"] = f"k{i}"
        self.assertTrue(any("at most 100" in p for p in ic.check_jwks({"keys": keys}, "aws")))
        self.assertFalse(any("at most 100" in p for p in ic.check_jwks({"keys": keys}, "gcp")))

    def test_token_problems(self):
        jw = {"keys": [jwk("k1")]}
        self.assertTrue(any("kid" in p for p in ic.check_token(token(kid="nope"), ISSUER, None, jw)))
        self.assertTrue(any("aud" in p for p in ic.check_token(token(aud="other"), ISSUER, "sts.amazonaws.com", jw)))
        self.assertTrue(any("iss" in p for p in ic.check_token(token(iss="https://evil.example"), ISSUER, None, jw)))
        self.assertTrue(any("expired" in p for p in ic.check_token(token(exp=5), ISSUER, None, jw, now=100)))
        self.assertTrue(any("sub" in p for p in ic.check_token(token(sub="user:x"), ISSUER, None, jw)))

    def test_cli_exit_codes(self):
        import contextlib, io
        quiet = contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO())
        with quiet[0], quiet[1]:
            self._cli_exit_codes()

    def _cli_exit_codes(self):
        self.assertEqual(ic.main(["aws", "--issuer", "http://x", "--agent", "a", "--account", "123456789012"]), 2)
        with tempfile.TemporaryDirectory() as d:
            dd, jj = pathlib.Path(d, "d.json"), pathlib.Path(d, "j.json")
            dd.write_text(json.dumps(discovery()))
            jj.write_text(json.dumps({"keys": [jwk("k1")]}))
            self.assertEqual(ic.main(["check", "--issuer", ISSUER, "--discovery", str(dd), "--jwks", str(jj)]), 0)
            dd.write_text(json.dumps(discovery(id_token_signing_alg_values_supported=[])))
            self.assertEqual(ic.main(["check", "--issuer", ISSUER, "--discovery", str(dd), "--jwks", str(jj)]), 1)


if __name__ == "__main__":
    unittest.main()
