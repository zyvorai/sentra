#!/bin/sh
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
set -eu
cd "$(dirname "$0")"
: "${IDE_HOME:?Set IDE_HOME to the installed IntelliJ platform root}"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
mkdir -p "$out/classes" "$out/sentra/lib"
javac --release 21 -proc:none -cp "$IDE_HOME/lib/*" -d "$out/classes" src/dev/zyvor/sentra/Operator.java
jar --create --file "$out/sentra/lib/sentra.jar" -C "$out/classes" . META-INF/plugin.xml
jar --create --no-manifest --file sentra-operator.zip -C "$out" sentra
