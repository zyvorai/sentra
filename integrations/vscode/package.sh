#!/bin/sh
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
set -eu
cd "$(dirname "$0")"
output="$PWD/sentra-local-workspace.vsix"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp package.json README.md extension.js transport.js bridge.py .vscodeignore "$stage/"
cp ../../LICENSE "$stage/LICENSE.txt"
(cd "$stage" && vsce package --no-dependencies --out "$output")
