---
title: Writing and publishing skills
---

# Writing and publishing skills

A skill is a small folder of instructions and helper files that an agent reads at run time. This page is for the person who writes one. Operator
settings are in the [runtime reference](../operator/runtime-reference.md#skills).

## The folder

```
review-diff/
  SKILL.md            # required, at the top
  scripts/summary.sh  # optional helpers; keep the executable bit on the ones that are run
  reference/style.md
```

`SKILL.md` can begin with front matter. Its `description` is what agents see in `INDEX.json` when they choose what to read, so say when the skill
is useful:

```markdown
---
description: Review a diff for missing tests. Use before opening a pull request.
---

1. Run `scripts/summary.sh` to list the changed files.
2. ...
```

Limits: 32 files, 512 KiB per file, 2 MiB in total, a description of at most 500 characters. Names and scopes use letters, digits, `.`, `_` and `-`
and do not start with a dot. File paths are relative and use the same characters and `/`.

In a session the files are read-only under `/opt/zyvor/skills/<name>/`, or `/opt/zyvor/skills-scoped/<name>/` for a skill with a scope. Refer to your
own files by paths relative to `SKILL.md`. Never put a secret in a skill: every agent that mounts it can read it. Agents get credentials from the
broker.

## Publish

```sh
sentractl skill publish ./review-diff --description "Review a diff for missing tests"
sentractl skill publish ./review-diff --scope prod      # only agents the scope policy allows
```

The version is derived from the name, scope, paths, executable bits and contents, so publishing the same content again changes nothing. Agents pin
exact versions when they are deployed; publishing never changes what a deployed agent mounts.

## Golden sets: when a new version does not become current

If a live agent that uses your skill has a [golden set](evals-and-ci.md), a new version is stored but **not current**. The runtime stores a candidate
version of that agent (the same code and manifest with the new skill), never makes it live, and runs the golden sets against it and against the live
version. The evaluation sessions cost what any session costs.

- The skill version becomes current only if every golden set of every such agent stays within its gate. Agents keep their old pins until they are
  deployed again.
- Otherwise it is **held**: deploying an agent that pins it is refused, and so is making such an agent version live.
- `sentractl skill gate review-diff` shows each version's state, the reason and the scores. The console shows the same under **Tools**, in **Versions**.
- An admin can override with `sentractl skill promote review-diff <version>`. It also puts an older version back.
- Republishing a version that was current before takes effect at once, so rolling back does not wait for an evaluation.
- Publishing again while a version is being scored replaces it. A runtime restart holds it; publish it again.

A golden set measures only what its cases check. A skill that no golden set covers becomes current as soon as it is published, as does the first
version of a new skill. An agent that starts using a skill for the first time is judged by its own golden sets when it is deployed.

## Sign

An operator can require signed skills (`ZYVOR_AGENT_SKILL_TRUSTED_SIGNERS`). Make a key once, keep it outside every skill folder and never commit it:

```sh
openssl genpkey -algorithm ed25519 -out ~/keys/skills.pem     # OpenSSL 3; on macOS use Homebrew's
sentractl skill sign ./review-diff --key ~/keys/skills.pem    # writes review-diff/SKILL.sig and prints the public key
```

Give the operator the public key. `SKILL.sig` travels with the folder and is not one of the skill's files. The signature covers the name, scope,
description and every file, so sign again after any change.

- `sentractl skill publish` sends the folder's `SKILL.sig`, or signs on the spot with `--sign-key`. When signing, the description defaults to the
  front matter's.
- In the console, paste the content of `SKILL.sig` into the publisher's signature field. It must match the name, scope, description and files you
  entered there.
- Without `sentractl`, `agent-runtime/scripts/sign-skill.py` prints a signed request body for `POST /v1/skills`.

## Share as a library

Put skill folders in a public GitHub repository. An admin imports them at a full commit hash from the console's **Import** page or
`POST /v1/skill-libraries/import`. Every folder with a `SKILL.md` is one skill, named after the folder.

For a runtime that requires signatures, commit each folder's `SKILL.sig`, signed with the folder name and the front-matter description (the
defaults of `skill sign`). The import is refused as a whole if any skill lacks a valid signature. A `prefix` or `scope` chosen at import changes what
was signed: sign with `--name` and `--scope` to match, or import without them.

## Before you publish

- The description says when to use the skill.
- Instructions name files by relative path and do not assume network access. What a session can reach is set by the agent's manifest, not the skill.
- Scripts that are run have the executable bit and do not need anything the sandbox template lacks.
- No secrets, tokens, internal addresses or personal data.
- If the skill changes behaviour that matters, a golden set covers it.
