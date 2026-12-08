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
 * 2. Cuts STomp's rewriter library (vendor/rt/rl.<stamp>.js) into its four
 *    statements, each a file of its own (scripts/rewriter-library.mjs).
 * 3. Runs estrogen over <dist> with scripts/estrogen.toml and the canary list
 *    (scripts/canary-list.json), which it checks every file against and keeps
 *    its random output free of. Its own gate fails the run when more than
 *    MAX_FUNCTION_SOURCE functions keep their source text
 *    (--max-function-source, exit 5). Only this run knows how each file was
 *    protected: a later `estrogen --check` sees every script as "already
 *    obfuscated".
 * 4. Joins the library's protected statements again, one per line, and reads
 *    each back the way the runtime does.
 * 5. Reads estrogen's JSON report (--report) and fails when a JS file outside
 *    STomp's runtime (vendor/rt/*.js) is not in the VM, when one inside it is not
 *    a literal-pool file kept out of the VM by estrogen.toml's no_vm_globs, or
 *    when a function keeps its source text outside the files listed below.
 *    Such a function's text ships as written (f.toString() reads it).
 *
 * Why STomp's runtime is outside the VM: a proxied page's own code runs
 * through the document inject's hooks on nearly every property access, and in
 * the VM each hook ran in estrogen's bytecode interpreter. A Google search in
 * Brave 158 (Google answers the relay with its CPU-heavy /sorry/ reCAPTCHA
 * page) held the host tab's main thread for 30.7 s on fracit.al (2026-11-30).
 * estrogen's own --require-vm counts those files as failures, so this script
 * holds every other script to the VM instead.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME, SUFFIXES, joinLibrary, libraryFiles, libraryProblems, splitLibrary, statementPath } from "./rewriter-library.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOADER_SOURCE = join(ROOT, "src/server/uncloak-client.js");
const LOADER_OUT = "libs/ld.js"; // PROTECTED_LOADER in src/server/cloak-routing.ts

// The VM functions the engines turn into strings, as of the full-VM
// validation (estrogen 0.5.4, unchanged through 0.5.9): Scramjet v2 & v3
// controllers (each keeps its codec's encode and decode, and one function it
// injects) and Ruffle's player (one function). Each needs its text at runtime.
// STomp's service worker turns its SwParts into a string too, but outside the
// VM a function keeps its text anyway.
const MAX_FUNCTION_SOURCE = 7;
const FUNCTION_SOURCE_FILES = [/^vendor\/ctl\.[0-9a-f]+\.js$/, /^vendor\/s3\/ctl\.[0-9a-f]+\.js$/, /^vendor\/flash\/player\.js$/];
const VM_PROTECTION = new Set(["vm", "vm-shared", "vm-classic"]);
/** Filer, kept out of the VM by estrogen.toml's no_vm_globs (it froze Firefox there); it must be a literal-pool file. */
const FILER = /^libs\/filer\.min\.js$/;
/** Pure public third-party vendor chunks (React, icons, @noble) kept outside the VM for Chromebook performance. */
const VENDOR_LIB = /^assets\/lib\/[A-Za-z0-9_-]{6,12}\.js$/;
const literalPool = file => file?.kind === "js" && file.status === "obfuscated" && file.protection === "literals" && file.fallback === "no_vm_globs";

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

const library = libraryFiles(distAbs);
if (library.length !== 1) {
	console.error(`run-estrogen: expected one STomp rewriter library (vendor/rt/rl.<stamp>.js), found ${library.length}: ${library.join(", ")}`);
	process.exit(1);
}
const statements = library.flatMap(path => splitLibrary(distAbs, path));

// The report goes outside dist, so it is never served.
const tmp = mkdtempSync(join(tmpdir(), "estrogen-report-"));
const reportPath = join(tmp, "report.json");
let report;
try {
	const bin = join(dirname(createRequire(import.meta.url).resolve("@sysce/estrogen/package.json")), "bin/estrogen.js");
	const args = [bin, "-c", join(ROOT, "scripts/estrogen.toml"), "--canary", join(ROOT, "scripts/canary-list.json"), "--max-function-source", String(MAX_FUNCTION_SOURCE), "--report", reportPath, distAbs];
	const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
	process.stdout.write(run.stdout ?? "");
	process.stderr.write(run.stderr ?? "");
	if (run.error || run.status !== 0) {
		const why = { 3: "a canary survived", 5: `more than ${MAX_FUNCTION_SOURCE} functions keep their source text (--max-function-source)` }[run.status];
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

for (const path of library) {
	try {
		joinLibrary(distAbs, path);
		failures.push(...libraryProblems(readFileSync(join(distAbs, path), "utf8"), path));
	} catch (error) {
		failures.push(error.message);
	}
}

const kept = [];
const listed = new Map(report.files.map(file => [rel(file.path), file]));
let outside = 0;
let filer = 0;
let vendorLib = 0;
for (const [path, file] of listed) {
	if (file.kind !== "js" || file.status === "skipped") continue;
	if (RUNTIME.test(path)) {
		if (literalPool(file)) outside++;
		else failures.push(`STomp's runtime not a literal-pool file outside the VM: ${path} (${file.protection}${file.fallback ? `: ${file.fallback}` : ""})`);
	} else if (FILER.test(path)) {
		if (literalPool(file)) filer++;
		else failures.push(`Filer not a literal-pool file outside the VM: ${path} (${file.protection}${file.fallback ? `: ${file.fallback}` : ""})`);
	} else if (VENDOR_LIB.test(path)) {
		if (literalPool(file)) vendorLib++;
		else failures.push(`Vendor lib not a literal-pool file outside the VM: ${path} (${file.protection}${file.fallback ? `: ${file.fallback}` : ""})`);
	} else if (!VM_PROTECTION.has(file.protection)) failures.push(`not in the VM: ${path} (${file.protection}${file.fallback ? `: ${file.fallback}` : ""})`);
	for (const fn of file.stringified ?? []) if (fn.kept) kept.push({ file: path, ...fn });
}
if (filer !== 1) failures.push(`expected Filer (libs/filer.min.js) as one literal-pool file outside the VM, found ${filer}`);
if (vendorLib < 1) failures.push(`expected at least one public vendor lib chunk (assets/lib/*.js) outside the VM, found ${vendorLib}`);
for (const path of statements) if (!literalPool(listed.get(path))) failures.push(`rewriter library statement not a literal-pool file: ${path}`);
for (const path of library) for (let index = 0; index < SUFFIXES.length; index++) if (!listed.has(statementPath(path, index))) failures.push(`estrogen did not protect ${statementPath(path, index)}`);
for (const k of kept) if (!FUNCTION_SOURCE_FILES.some(re => re.test(k.file))) failures.push(`function keeps its source text where none is expected: ${k.file} ${k.line}:${k.column} ${k.name} via ${k.via}`);
if (kept.length > MAX_FUNCTION_SOURCE) failures.push(`${kept.length} functions keep their source text, more than ${MAX_FUNCTION_SOURCE}`);

const { summary } = report;
console.log(
	`run-estrogen: ${summary.total} files, ${summary.obfuscated} obfuscated, ${summary.vm} VM, ${summary.notVm} not VM (STomp's runtime: ${outside} literal-pool files, ${statements.length} of them the rewriter library's statements, joined into ${library.join(", ")}; Filer: ${filer}); ${kept.length} function(s) keep their source text (at most ${MAX_FUNCTION_SOURCE})`,
);
if (failures.length) {
	for (const f of failures) console.error(`run-estrogen: ${f}`);
	console.error("run-estrogen: find what turns that code into a string or keeps it out of the VM; raise the limit only for a function that must keep its text.");
	process.exit(1);
}
