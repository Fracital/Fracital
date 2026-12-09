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
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME, SUFFIXES, joinLibrary, libraryFiles, libraryProblems, splitLibrary, statementPath } from "./rewriter-library.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOADER_SOURCE = join(ROOT, "src/server/uncloak-client.js");
const LOADER_OUT = "libs/ld.js"; // PROTECTED_LOADER in src/server/cloak-routing.ts

const literalPool = file => file?.kind === "js" && file.status === "obfuscated" && file.protection === "literals";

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

// In literal-pool mode (no VM), class getter/setter/field names on EpoxyTransport
// (`vendor/rt/link.<stamp>.mjs`) are not rewritten unless written as computed keys.
// Convert `get/set wisp_v2` to computed string keys (encrypted by estrogen's pool)
// and drop the redundant `wisp;` field declaration (assigned in the constructor).
const rtDir = join(distAbs, "vendor/rt");
if (existsSync(rtDir)) {
	for (const entry of readdirSync(rtDir)) {
		if (!/^link\.[0-9a-f]+\.mjs$/.test(entry)) continue;
		const linkPath = join(rtDir, entry);
		const src = readFileSync(linkPath, "utf8");
		const rewritten = src
			.replace(/\bget\s+wisp_v2\s*\(/g, 'get ["wisp_v2"](')
			.replace(/\bset\s+wisp_v2\s*\(/g, 'set ["wisp_v2"](')
			.replace(/\.wisp\b/g, '["wisp"]')
			.replace(/^[ \t]*wisp;\r?\n/gm, "")
			.replace(/\bwisp connection\b/gi, "relay connection");
		if (rewritten !== src) writeFileSync(linkPath, rewritten, "utf8");
	}
}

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
	const args = [bin, "-c", join(ROOT, "scripts/estrogen.toml"), "--no-vm", "--canary", join(ROOT, "scripts/canary-list.json"), "--report", reportPath, distAbs];
	const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
	process.stdout.write(run.stdout ?? "");
	process.stderr.write(run.stderr ?? "");
	if (run.error || run.status !== 0) {
		const why = { 3: "a canary survived" }[run.status];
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

const listed = new Map(report.files.map(file => [rel(file.path), file]));
let protectedScripts = 0;
let stompRuntime = 0;
for (const [path, file] of listed) {
	if (file.kind !== "js" || file.status === "skipped") continue;
	if (file.status === "unchanged") continue;
	if (!literalPool(file)) {
		failures.push(`expected literal-pool protection without VM: ${path} (${file.status}/${file.protection}${file.fallback ? `: ${file.fallback}` : ""})`);
	} else {
		protectedScripts++;
		if (RUNTIME.test(path)) stompRuntime++;
	}
}
for (const path of statements) if (!literalPool(listed.get(path))) failures.push(`rewriter library statement not a literal-pool file: ${path}`);
for (const path of library) for (let index = 0; index < SUFFIXES.length; index++) if (!listed.has(statementPath(path, index))) failures.push(`estrogen did not protect ${statementPath(path, index)}`);

const { summary } = report;
console.log(
	`run-estrogen: ${summary.total} files, ${summary.obfuscated} obfuscated, ${protectedScripts} literal-pool JS scripts (0 VM; STomp runtime: ${stompRuntime}, ${statements.length} rewriter statements joined into ${library.join(", ")})`,
);
if (failures.length) {
	for (const f of failures) console.error(`run-estrogen: ${f}`);
	process.exit(1);
}
