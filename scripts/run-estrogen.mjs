#!/usr/bin/env node
/*
 * run-estrogen.mjs — the estrogen step of `npm run protect`.
 *
 *   node scripts/run-estrogen.mjs <dist>
 *
 * 1. Copies the decoy loader (src/server/uncloak-client.js) into the build as
 *    libs/ld.js, so estrogen compiles it like everything else. The server
 *    serves that copy to decoy pages (getUncloakScriptContent in
 *    src/server/cloak-routing.ts); the raw source is only for `vite dev`.
 * 2. Runs estrogen over <dist> with scripts/estrogen.toml and the canary list
 *    (scripts/canary-list.json), which it checks every file against and keeps
 *    its random output free of. Its own gates fail the run when a JS file is
 *    not a VM chunk (--require-vm, exit 4) or when more than
 *    MAX_FUNCTION_SOURCE functions keep their source text
 *    (--max-function-source, exit 5). Only this run knows how each file was
 *    protected: a later `estrogen --check` sees every script as "already
 *    obfuscated".
 * 3. Reads estrogen's JSON report (--report) and fails when a JS file is not
 *    in the VM, or a function keeps its source text outside the files listed
 *    below. Such a function's text ships as written (f.toString() reads it).
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOADER_SOURCE = join(ROOT, "src/server/uncloak-client.js");
const LOADER_OUT = "libs/ld.js"; // PROTECTED_LOADER in src/server/cloak-routing.ts

// The functions the engines turn into strings, as of the full-VM validation
// (estrogen 0.5.4, unchanged on 0.5.5): Scramjet's controller (its codec's
// encode and decode, and one function it injects), Ruffle's player (one
// function) and STomp's service worker (its SwParts). Each needs its text at
// runtime.
const MAX_FUNCTION_SOURCE = 5;
const FUNCTION_SOURCE_FILES = [/^vendor\/ctl\.[0-9a-f]+\.js$/, /^vendor\/flash\/player\.js$/, /^vendor\/rt\/sw\.[0-9a-f]+\.js$/];
const VM_PROTECTION = new Set(["vm", "vm-shared", "vm-classic"]);

const dist = process.argv[2];
if (!dist || process.argv.length > 3) {
	console.error("usage: node scripts/run-estrogen.mjs <dist>");
	process.exit(1);
}
const distAbs = resolve(ROOT, dist);
if (!existsSync(join(distAbs, "index.html"))) {
	console.error(`run-estrogen: ${distAbs} is not a build (no index.html)`);
	process.exit(1);
}

mkdirSync(dirname(join(distAbs, LOADER_OUT)), { recursive: true });
copyFileSync(LOADER_SOURCE, join(distAbs, LOADER_OUT));

// The report goes outside dist, so it is never served.
const tmp = mkdtempSync(join(tmpdir(), "estrogen-report-"));
const reportPath = join(tmp, "report.json");
let report;
try {
	const bin = join(dirname(createRequire(import.meta.url).resolve("@sysce/estrogen/package.json")), "bin/estrogen.js");
	const args = [bin, "-c", join(ROOT, "scripts/estrogen.toml"), "--canary", join(ROOT, "scripts/canary-list.json"), "--require-vm", "--max-function-source", String(MAX_FUNCTION_SOURCE), "--report", reportPath, distAbs];
	const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
	process.stdout.write(run.stdout ?? "");
	process.stderr.write(run.stderr ?? "");
	if (run.error || run.status !== 0) {
		const why = { 3: "a canary survived", 4: "a JS file is not in the VM (--require-vm)", 5: `more than ${MAX_FUNCTION_SOURCE} functions keep their source text (--max-function-source)` }[run.status];
		console.error(`run-estrogen: estrogen failed (${run.error?.message ?? `exit ${run.status}${why ? `: ${why}` : ""}`})`);
		process.exit(1);
	}
	report = JSON.parse(readFileSync(reportPath, "utf8"));
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

if (report.version !== 1 || !report.ok || !Array.isArray(report.files)) {
	console.error(`run-estrogen: unexpected estrogen report (version ${report.version}, ok ${report.ok}); its format changed`);
	process.exit(1);
}
const rel = path => relative(distAbs, resolve(ROOT, path)).replace(/\\/g, "/");
const failures = [];
const kept = [];
for (const file of report.files) {
	if (file.kind === "js" && file.status !== "skipped" && !VM_PROTECTION.has(file.protection)) failures.push(`not in the VM: ${rel(file.path)} (${file.protection}${file.fallback ? `: ${file.fallback}` : ""})`);
	for (const fn of file.stringified ?? []) if (fn.kept) kept.push({ file: rel(file.path), ...fn });
}
for (const k of kept) if (!FUNCTION_SOURCE_FILES.some(re => re.test(k.file))) failures.push(`function keeps its source text where none is expected: ${k.file} ${k.line}:${k.column} ${k.name} via ${k.via}`);
if (kept.length > MAX_FUNCTION_SOURCE) failures.push(`${kept.length} functions keep their source text, more than ${MAX_FUNCTION_SOURCE}`);

const { summary } = report;
console.log(`run-estrogen: ${summary.total} files, ${summary.obfuscated} obfuscated, ${summary.vm} VM, ${summary.notVm} not VM; ${kept.length} function(s) keep their source text (at most ${MAX_FUNCTION_SOURCE})`);
if (failures.length) {
	for (const f of failures) console.error(`run-estrogen: ${f}`);
	console.error("run-estrogen: find what turns that code into a string or keeps it out of the VM; raise the limit only for a function that must keep its text.");
	process.exit(1);
}
