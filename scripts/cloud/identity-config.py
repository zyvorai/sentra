#!/usr/bin/env python3
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Trust configuration for a Sentra agent's ES256 identity token, for AWS, Microsoft Entra and Google Cloud.

The agent runtime signs `agent:<name>` tokens (docs/merion/design/agent-identity.md). A cloud only trusts them once it is told the
issuer, the audience and the exact subject. This tool prints that configuration, refusing inputs a provider rejects, and checks a
runtime's discovery document, key set and token against the fields each provider documents.

  identity-config.py aws   --issuer URL --agent NAME --account ID [--audience sts.amazonaws.com]
  identity-config.py entra --issuer URL --agent NAME [--audience api://AzureADTokenExchange]
  identity-config.py gcp   --issuer URL --agent NAME --audience AUD --project-number N --pool POOL --provider PROVIDER [--service-account EMAIL]
  identity-config.py check --issuer URL --discovery FILE --jwks FILE [--token FILE --audience AUD --provider aws|entra|gcp]

Output is JSON (plus, for gcp, the gcloud commands). Nothing is sent anywhere and nothing needs credentials. The provider field
names are from each provider's documentation, read 2026-12-20 (docs/cloud/identity.md); none of it has run against a real account.
"""
import argparse
import base64
import json
import re
import sys
import time
from urllib.parse import urlsplit

CONTRACT = {
    "token_header": ["alg", "kid", "typ"],
    "token_claims": ["agent", "aud", "exp", "iat", "iss", "jti", "sub", "version"],
    "jwk": ["alg", "crv", "kid", "kty", "use", "x", "y"],
    "discovery": [
        "claims_supported", "id_token_signing_alg_values_supported", "issuer", "jwks_uri",
        "response_types_supported", "subject_types_supported",
    ],
}
SUBJECT_PREFIX = "agent:"
ENTRA_AUDIENCE = "api://AzureADTokenExchange"
AWS_MAX_EC_KEYS = 100  # IAM: "a maximum of 100 RSA keys and 100 EC keys"
NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")  # agent-runtime store::validate_name


class Refused(Exception):
    """An input a provider (or the runtime) would reject."""


def agent_name(name):
    if not NAME_RE.match(name or ""):
        raise Refused("agent name: 1..=80 characters of letters, digits, '.', '_' and '-' (the runtime's own rule)")
    return name


def issuer_url(url, provider=None):
    u = urlsplit(url or "")
    if u.scheme != "https" or not u.hostname:
        raise Refused("issuer must be an https:// URL")
    if url.endswith("/") or any(c.isspace() for c in url):
        raise Refused("issuer must have no trailing slash and no whitespace (the runtime refuses to start otherwise)")
    if u.query or u.fragment:
        raise Refused("issuer must not have a query or fragment")
    if provider == "aws" and u.port is not None:
        raise Refused("AWS: the OIDC provider URL should not contain a port number")
    if provider == "entra" and len(url) > 600:
        raise Refused("Entra: issuer is limited to 600 characters")
    return url


def subject(name):
    return SUBJECT_PREFIX + agent_name(name)


def aws(issuer, agent, account, audience):
    issuer = issuer_url(issuer, "aws")
    if not re.fullmatch(r"\d{12}", account or ""):
        raise Refused("AWS account id: 12 digits")
    if not audience or "*" in audience:
        raise Refused("audience must be one exact value")
    host_path = issuer[len("https://"):]
    return {
        "oidc_provider": {"Url": issuer, "ClientIDList": [audience]},
        "trust_policy": {
            "Version": "2012-10-17",
            "Statement": [{
                "Effect": "Allow",
                "Principal": {"Federated": f"arn:aws:iam::{account}:oidc-provider/{host_path}"},
                "Action": "sts:AssumeRoleWithWebIdentity",
                "Condition": {"StringEquals": {f"{host_path}:aud": audience, f"{host_path}:sub": subject(agent)}},
            }],
        },
    }


def entra(issuer, agent, audience):
    issuer = issuer_url(issuer, "entra")
    audience = audience or ENTRA_AUDIENCE
    if "*" in audience:
        raise Refused("Entra: wildcards are not supported in any federated credential value")
    name = re.sub(r"[^A-Za-z0-9_-]", "-", f"sentra-{agent_name(agent)}")[:120]
    return {  # body for `az ad app federated-credential create --id <app> --parameters FILE`
        "name": name,
        "issuer": issuer,
        "subject": subject(agent),
        "description": f"Sentra agent {agent}",
        "audiences": [audience],
    }


def gcp(issuer, agent, audience, project_number, pool, provider, service_account=None):
    issuer = issuer_url(issuer, "gcp")
    if not re.fullmatch(r"\d+", project_number or ""):
        raise Refused("GCP: PROJECT_NUMBER is the numeric project number, not the project id")
    for label, v in (("pool", pool), ("provider", provider)):
        if not re.fullmatch(r"[a-z][a-z0-9-]{2,30}[a-z0-9]", v or ""):
            raise Refused(f"GCP: {label} id must be 4-32 lowercase letters, digits and hyphens")
    if not audience or "*" in audience:
        raise Refused("audience must be one exact value")
    sub = subject(agent)
    member = f"principal://iam.googleapis.com/projects/{project_number}/locations/global/workloadIdentityPools/{pool}/subject/{sub}"
    cmds = [
        f"gcloud iam workload-identity-pools providers create-oidc {provider} --location=global --workload-identity-pool={pool} "
        f"--issuer-uri={issuer} --allowed-audiences={audience} --attribute-mapping=google.subject=assertion.sub",
    ]
    if service_account:
        cmds.append(
            f"gcloud iam service-accounts add-iam-policy-binding {service_account} --role=roles/iam.workloadIdentityUser --member={member}"
        )
    return {"issuer_uri": issuer, "allowed_audiences": [audience], "attribute_mapping": {"google.subject": "assertion.sub"},
            "principal": member, "commands": cmds}


# ---------------------------------------------------------------------------------------------------- checks


def _b64(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def check_discovery(doc, issuer, provider=None):
    problems = []
    missing = sorted(set(CONTRACT["discovery"]) - set(doc))
    if missing:
        problems.append(f"discovery lacks {missing}")
    if doc.get("issuer") != issuer:
        problems.append("discovery issuer does not equal the issuer you give the cloud")
    if doc.get("jwks_uri") != f"{issuer}/.well-known/jwks.json":
        problems.append("jwks_uri is not {issuer}/.well-known/jwks.json")
    if "ES256" not in doc.get("id_token_signing_alg_values_supported", []):
        problems.append("ES256 is not advertised")
    if "id_token" not in doc.get("response_types_supported", []):
        problems.append("response_types_supported lacks id_token (AWS requires it)")
    if "public" not in doc.get("subject_types_supported", []):
        problems.append("subject_types_supported lacks public (AWS requires it)")
    claims = doc.get("claims_supported", [])
    for c in ("aud", "iat", "iss", "sub"):
        if c not in claims:
            problems.append(f"claims_supported lacks {c} (AWS requires aud, iat, iss)")
    return problems


def check_jwks(jwks, provider=None):
    problems = []
    keys = jwks.get("keys")
    if not isinstance(keys, list) or not keys:
        return ["the key set has no keys"]
    seen = set()
    for k in keys:
        kid = k.get("kid", "?")
        if sorted(k) != CONTRACT["jwk"]:
            problems.append(f"key {kid}: fields {sorted(k)} differ from the contract {CONTRACT['jwk']}")
        if any(p in k for p in ("d", "p", "q", "dp", "dq", "qi", "oth", "k")):
            problems.append(f"key {kid}: carries a private or symmetric parameter (AWS refuses such a key set; treat it as compromised)")
        if k.get("kty") != "EC" or k.get("crv") != "P-256" or k.get("alg") != "ES256":
            problems.append(f"key {kid}: not an ES256 P-256 key")
        for coord in ("x", "y"):
            try:
                if len(_b64(k.get(coord, ""))) != 32:
                    problems.append(f"key {kid}: {coord} is not 32 bytes")
            except Exception:
                problems.append(f"key {kid}: {coord} is not base64url")
        if kid in seen:
            problems.append(f"duplicate kid {kid}")
        seen.add(kid)
    if provider in (None, "aws") and len(keys) > AWS_MAX_EC_KEYS:
        problems.append(f"{len(keys)} EC keys: AWS allows at most {AWS_MAX_EC_KEYS}; one key per agent per published generation counts, "
                        "so fewer agents or fewer generations are needed for AWS")
    return problems


def check_token(token, issuer, audience, jwks=None, now=None):
    """Structure, claims and kid of a token. The signature itself is checked by the runtime's own verify_es256 (Rust)."""
    parts = token.strip().split(".")
    if len(parts) != 3:
        return ["not a three-part JWT"]
    try:
        header, claims = json.loads(_b64(parts[0])), json.loads(_b64(parts[1]))
    except Exception:
        return ["header or claims are not base64url JSON"]
    problems = []
    if sorted(header) != CONTRACT["token_header"]:
        problems.append(f"header fields {sorted(header)} differ from the contract")
    if header.get("alg") != "ES256":
        problems.append("alg is not ES256")
    if sorted(claims) != CONTRACT["token_claims"]:
        problems.append(f"claims {sorted(claims)} differ from the contract {CONTRACT['token_claims']}")
    if claims.get("iss") != issuer:
        problems.append("iss does not equal the issuer")
    if audience and claims.get("aud") != audience:
        problems.append("aud does not equal the audience")
    if not str(claims.get("sub", "")).startswith(SUBJECT_PREFIX):
        problems.append("sub is not agent:<name>")
    if isinstance(claims.get("exp"), int) and claims["exp"] <= (now if now is not None else time.time()):
        problems.append("the token has expired")
    if jwks is not None and header.get("kid") not in {k.get("kid") for k in jwks.get("keys", [])}:
        problems.append("the token's kid is not in the key set")
    return problems


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("aws", "entra", "gcp"):
        s = sub.add_parser(name)
        s.add_argument("--issuer", required=True)
        s.add_argument("--agent", required=True)
        s.add_argument("--audience", default="sts.amazonaws.com" if name == "aws" else (ENTRA_AUDIENCE if name == "entra" else None))
        if name == "aws":
            s.add_argument("--account", required=True)
        if name == "gcp":
            s.add_argument("--project-number", required=True)
            s.add_argument("--pool", required=True)
            s.add_argument("--provider", required=True)
            s.add_argument("--service-account")
    c = sub.add_parser("check")
    c.add_argument("--issuer", required=True)
    c.add_argument("--discovery", required=True)
    c.add_argument("--jwks", required=True)
    c.add_argument("--token")
    c.add_argument("--audience")
    c.add_argument("--provider", choices=["aws", "entra", "gcp"])
    a = p.parse_args(argv)
    try:
        if a.cmd == "aws":
            out = aws(a.issuer, a.agent, a.account, a.audience)
        elif a.cmd == "entra":
            out = entra(a.issuer, a.agent, a.audience)
        elif a.cmd == "gcp":
            out = gcp(a.issuer, a.agent, a.audience, a.project_number, a.pool, a.provider, a.service_account)
        else:
            issuer = issuer_url(a.issuer, a.provider)
            problems = check_discovery(json.load(open(a.discovery)), issuer, a.provider)
            jwks = json.load(open(a.jwks))
            problems += check_jwks(jwks, a.provider)
            if a.token:
                problems += check_token(open(a.token).read(), issuer, a.audience, jwks)
            print(json.dumps({"ok": not problems, "problems": problems}, indent=2))
            return 0 if not problems else 1
    except Refused as e:
        print(f"refused: {e}", file=sys.stderr)
        return 2
    print(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
