#!/usr/bin/env node
/*
 * check-asset-names.mjs: the last step of `npm run protect`: a file under
 * assets/ never changes its bytes under a name of a build before.
 *
 *   node scripts/check-asset-names.mjs <dist>
 *
 * terp marks the files under assets/ immutable and the edges keep those files for 30 days
 * by name, so a name must stand for one file in every build. The vite build
 * (src/server/asset-names.ts) records the bytes it wrote for every file under
 * assets/ and which names carry the build's stamp. This check fails when a file
 * whose name is a plain content hash no longer has the bytes Vite wrote: some
 * step of protect rewrote it after Vite hashed it (the estrogen 0.5.8 deploy on
 * 2026-11-25 shipped new chunks under the last build's names this way). Fix it
 * by stamping that file type in asset-names.ts (REWRITTEN), not by dropping
 * this check. A file the vite build did not write fails too: nothing in the
 * pipeline would have hashed its name.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(ROOT, "node_modules/.cache/fracital/asset-names.json"); // ASSET_NAMES_MANIFEST in src/server/asset-names.ts

const dist = process.argv[2];
if (!dist || process.argv.length > 3) {
	console.error("usage: node scripts/check-asset-names.mjs <dist>");
	process.exit(1);
}
const distAbs = resolve(ROOT, dist);
if (!existsSync(MANIFEST)) {
	console.error(`check-asset-names: no ${MANIFEST}; run the vite build that wrote ${distAbs}`);
	process.exit(1);
}
const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
if (resolve(manifest.dist) !== distAbs) {
	console.error(`check-asset-names: ${MANIFEST} is of a build into ${manifest.dist}, not ${distAbs}`);
	process.exit(1);
}

const failures = [];
let stamped = 0;
let unchanged = 0;
const assets = join(distAbs, "assets");
for (const entry of readdirSync(assets, { recursive: true, withFileTypes: true })) {
	if (!entry.isFile()) continue;
	const rel = join(entry.parentPath, entry.name)
		.slice(distAbs.length + 1)
		.replace(/\\/g, "/");
	const vite = manifest.files[rel];
	if (!vite) {
		failures.push(`${rel}: not written by the vite build (stamp ${manifest.stamp}), so its name is not a hash of what it holds`);
		continue;
	}
	if (vite.stamped) {
		stamped++;
		continue;
	}
	const sha256 = createHash("sha256")
		.update(readFileSync(join(distAbs, rel)))
		.digest("hex");
	if (sha256 === vite.sha256) unchanged++;
	else failures.push(`${rel}: rewritten after Vite named it from its bytes; its name would stay the same in a build whose bytes differ`);
}

console.log(`check-asset-names: ${stamped + unchanged + failures.length} files under assets/, ${stamped} named with build stamp ${manifest.stamp}, ${unchanged} content-hashed and as Vite wrote them`);
if (failures.length) {
	for (const f of failures) console.error(`check-asset-names: ${f}`);
	console.error("check-asset-names: stamp that file type in src/server/asset-names.ts (REWRITTEN), or keep the step that changed it away from assets/.");
	process.exit(1);
}
console.log("PASS: every file under assets/ is named for its bytes in this build.");
