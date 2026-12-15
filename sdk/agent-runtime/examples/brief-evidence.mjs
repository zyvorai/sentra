// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile, writeFile } from "node:fs/promises";
import {
  compareBriefEvidence, renderBriefEvidence, verifyBriefEvidence,
} from "@zyvor/sentra-agent/evidence";

const read = async path => JSON.parse(await readFile(path, "utf8"));

async function main([command, file, other, output, pin, ...extra]) {
  if (!file || !other || extra.length ||
      !["verify", "compare", "render"].includes(command) ||
      (command === "compare" && output !== undefined) ||
      (command === "verify" && pin !== undefined) ||
      (command === "render" && !output)) {
    throw new Error("Expected verify <bundle> <input> [digest], compare <before> <after> or render <bundle> <input> <out.html> [digest]");
  }
  const bundle = await read(file);
  const second = await read(other);
  if (command === "compare") {
    console.log(JSON.stringify(compareBriefEvidence(bundle, second), null, 2));
    return;
  }
  if (command === "verify") {
    const check = verifyBriefEvidence(bundle, second, { expectedDigest: output });
    console.log(JSON.stringify(check, null, 2));
    if (!check.ok) process.exitCode = 1;
    return;
  }
  const html = renderBriefEvidence(bundle, second, { expectedDigest: pin });
  await writeFile(output, html, { flag: "wx", mode: 0o600 });
}

main(process.argv.slice(2)).catch(error => {
  // Avoid echoing invalid JSON, which may contain document excerpts.
  const message = error instanceof SyntaxError ? "Invalid evidence or input JSON" :
    error.code === "EEXIST" ? "Output already exists" :
    error.code ? "File operation failed (" + error.code + ")" : error.message;
  console.error(message);
  process.exitCode = 2;
});
