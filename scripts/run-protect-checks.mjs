#!/usr/bin/env node
/*
 * run-protect-checks.mjs — run the 4 read-only post-estrogen verification
 * gates concurrently against the built output directory.
 *
 *   node scripts/run-protect-checks.mjs <dist>
 *
 * Preserves hard-fail semantics: prints each check's output in deterministic
 * order and exits with the first non-zero status code if any check fails.
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = process.argv[2] ?? "dist";
if (process.argv.length > 3) {
	console.error("usage: node scripts/run-protect-checks.mjs <dist>");
	process.exit(1);
}

const CHECKS = [
	{ name: "check-plaintext-leaks", script: "check-plaintext-leaks.mjs" },
	{ name: "check-dist-refs", script: "check-dist-refs.mjs" },
	{ name: "check-vm", script: "check-vm.mjs" },
	{ name: "check-asset-names", script: "check-asset-names.mjs" },
];

function runCheck({ name, script }) {
	return new Promise(resolve => {
		const child = spawn(process.execPath, [join(__dirname, script), dist], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const out = [];
		const err = [];
		child.stdout.on("data", chunk => out.push(chunk));
		child.stderr.on("data", chunk => err.push(chunk));
		child.on("error", e => {
			resolve({ name, code: 1, stdout: "", stderr: `${name}: ${e.message}\n` });
		});
		child.on("close", (code, signal) => {
			resolve({
				name,
				code: code ?? (signal ? 1 : 0),
				stdout: Buffer.concat(out).toString("utf8"),
				stderr: Buffer.concat(err).toString("utf8"),
			});
		});
	});
}

const results = await Promise.all(CHECKS.map(runCheck));
let exitCode = 0;
for (const r of results) {
	if (r.stdout) process.stdout.write(r.stdout);
	if (r.stderr) process.stderr.write(r.stderr);
	if (r.code !== 0 && exitCode === 0) exitCode = r.code;
}
process.exit(exitCode);
