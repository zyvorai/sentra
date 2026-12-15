// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { constants } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import {
  addBriefSignature, createBriefPacket, inspectBriefPacket, mergeBriefPackets, renderBriefPacket, signBriefPacket,
  briefSignerKey, renderBriefEvidence, signBriefEvidence, verifyBriefSignatures,
} from "@zyvor/sentra-agent/evidence";

const read = async path => JSON.parse(await readFile(path, "utf8"));
const save = (path, text) => writeFile(path, text, { mode: 0o600, flag: "wx" });
const print = value => console.log(JSON.stringify(value, null, 2));

async function loadSeed(path) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 66 || (process.platform !== "win32" && (info.mode & 0o077))) {
      throw new Error("expected a private, regular seed file");
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

const usage = [
  "packet init <policy> <new-packet> <bundle> [signature ...]",
  "packet status <policy> <packet> [input]",
  "packet sign <policy> <new-packet> <packet> <input> <seed-file> [expected-digest]",
  "packet add <policy> <new-packet> <packet> <signature>",
  "packet merge <policy> <new-packet> <packet> <packet> ...",
  "packet render <policy> <new-html> <packet> <input> [expected-digest]",
  "keygen <new-seed-file>",
  "public <seed-file>",
  "sign <bundle> <input> <context> <seed-file> <new-signature> [expected-digest]",
  "check <bundle> <policy> <signature> ...",
  "verify <bundle> <policy> <input> <signature> ...",
  "render <bundle> <policy> <input> <new-html> <signature> ...",
].join("\n");

async function packetCommand([action, trust, target, ...args]) {
  if (!target || !["init", "status", "sign", "add", "merge", "render"].includes(action)) throw new Error(usage);
  const policy = await read(trust);
  if (action === "status" && args.length <= 1) {
    const documents = args.length ? await read(args[0]) : undefined;
    const report = inspectBriefPacket(await read(target), policy, { documents });
    print(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (action === "render" && [2, 3].includes(args.length)) {
    const html = renderBriefPacket(await read(args[0]), await read(args[1]), policy, { expectedDigest: args[2] });
    await save(target, html);
    return;
  }

  let packet;
  if (action === "init" && args.length >= 1 && args.length <= 33) {
    const [bundle, ...signatures] = await Promise.all(args.map(read));
    packet = createBriefPacket(bundle, policy, { signatures });
  } else if (action === "sign" && [3, 4].includes(args.length)) {
    packet = signBriefPacket(await read(args[0]), await read(args[1]), policy, {
      seedHex: await loadSeed(args[2]), expectedDigest: args[3],
    });
  } else if (action === "add" && args.length === 2) {
    packet = addBriefSignature(await read(args[0]), await read(args[1]), policy);
  } else if (action === "merge" && args.length >= 2 && args.length <= 32) {
    packet = mergeBriefPackets(await Promise.all(args.map(read)), policy);
  } else {
    throw new Error(usage);
  }
  const summary = inspectBriefPacket(packet, policy);
  await save(target, JSON.stringify(packet, null, 2) + "\n");
  print(summary);
}

async function main([command, ...args]) {
  if (command === "packet") return packetCommand(args);
  if (command === "keygen" && args.length === 1) {
    const seed = randomBytes(32).toString("hex");
    await save(args[0], seed + "\n");
    console.log(briefSignerKey(seed));
    return;
  }
  if (command === "public" && args.length === 1) {
    console.log(briefSignerKey(await loadSeed(args[0])));
    return;
  }
  if (command === "sign" && [5, 6].includes(args.length)) {
    const [bundle, input, context, seed, output, expectedDigest] = args;
    const record = signBriefEvidence(await read(bundle), await read(input), {
      seedHex: await loadSeed(seed), context, expectedDigest,
    });
    await save(output, JSON.stringify(record, null, 2) + "\n");
    print({ publicKey: record.publicKey, digest: record.digest, context });
    return;
  }
  if (!["check", "verify", "render"].includes(command)) throw new Error(usage);
  const bundleFile = args.shift();
  const policyFile = args.shift();
  const input = command === "check" ? undefined : args.shift();
  const output = command === "render" ? args.shift() : undefined;
  if (!args.length || args.length > 32) throw new Error(usage);
  const bundle = await read(bundleFile);
  const policy = await read(policyFile);
  const documents = input === undefined ? undefined : await read(input);
  const signatures = await Promise.all(args.map(read));
  const check = verifyBriefSignatures(bundle, signatures, policy, { documents });
  print(check);
  if (!check.ok) {
    process.exitCode = 1;
    return;
  }
  if (output !== undefined) {
    await save(output, renderBriefEvidence(bundle, documents, { expectedDigest: check.digest }));
  }
}

main(process.argv.slice(2)).catch(error => {
  // Suppress JSON excerpts and private paths in diagnostics.
  console.error(error instanceof SyntaxError ? "Invalid JSON input" :
    error.code === "EEXIST" ? "Output already exists" :
    error.code ? "Operation failed (" + error.code + ")" : error.message);
  process.exitCode = 2;
});
