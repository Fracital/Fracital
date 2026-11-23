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
 *    its random output free of.
 * 3. Fails when estrogen keeps the source text of a function it should not:
 *    more than MAX_FUNCTION_SOURCE, or one outside the files listed below.
 *    Such a function's text ships as written (f.toString() reads it).
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOADER_SOURCE = join(ROOT, "src/server/uncloak-client.js");
const LOADER_OUT = "libs/ld.js"; // PROTECTED_LOADER in src/server/cloak-routing.ts

// The functions the engines turn into strings, as of the full-VM validation
// (estrogen 0.5.4): Scramjet's controller (its codec's encode and decode, and
// one function it injects), Ruffle's player (one function) and STomp's service
// worker (its SwParts). Each needs its text at runtime.
const MAX_FUNCTION_SOURCE = 5;
const FUNCTION_SOURCE_FILES = [/^vendor\/ctl\.[0-9a-f]+\.js$/, /^vendor\/flash\/player\.js$/, /^vendor\/rt\/sw\.[0-9a-f]+\.js$/];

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

const bin = join(dirname(createRequire(import.meta.url).resolve("@sysce/estrogen/package.json")), "bin/estrogen.js");
const run = spawnSync(process.execPath, [bin, "-c", join(ROOT, "scripts/estrogen.toml"), "--canary", join(ROOT, "scripts/canary-list.json"), distAbs], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
process.stdout.write(run.stdout ?? "");
process.stderr.write(run.stderr ?? "");
if (run.error || run.status !== 0) {
	console.error(`run-estrogen: estrogen failed (${run.error?.message ?? `exit ${run.status}`})`);
	process.exit(1);
}

// The warning lists each kept function under its file:
//   ├─ dist/vendor/ctl.<stamp>.js
//   │  ├─ 2:6076   encode  via this.controller.config.codec.encode.toString()
const out = `${run.stdout}\n${run.stderr}`.split("\n");
const kept = [];
let file = null;
for (const line of out) {
	const f = line.match(/^[│├└─\s]*[├└]─ (\S+\.m?js)\s*$/);
	if (f) {
		file = f[1];
		continue;
	}
	const fn = line.match(/^[│\s]*[├└]─ (\d+:\d+)\s+(\S+)\s+via (.*)$/);
	if (fn) kept.push({ file: file ? relative(distAbs, resolve(ROOT, file)).replace(/\\/g, "/") : "?", at: fn[1], name: fn[2], via: fn[3] });
}
const declared = Number(out.map(l => l.match(/estrogen: (\d+) functions? keeps? their source text/)?.[1]).find(Boolean) ?? 0);
if (declared !== kept.length) {
	console.error(`run-estrogen: estrogen reports ${declared} functions keeping their source text, but ${kept.length} were read from its list; the warning's format changed`);
	process.exit(1);
}
const stray = kept.filter(k => !FUNCTION_SOURCE_FILES.some(re => re.test(k.file)));
console.log(`run-estrogen: ${kept.length} function(s) keep their source text (at most ${MAX_FUNCTION_SOURCE})`);
if (kept.length > MAX_FUNCTION_SOURCE || stray.length) {
	for (const k of stray) console.error(`  not expected: ${k.file} ${k.at} ${k.name} via ${k.via}`);
	console.error("run-estrogen: more code than before ships its source text. Find what turns it into a string; raise the limit only for a function that must keep its text.");
	process.exit(1);
}
