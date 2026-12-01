import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import type { Plugin } from "vite";

/*
 * Names for the files Vite writes under assets/, so a name never stands for two different files.
 *
 * Vite hashes a file's bytes as it writes it, and `npm run protect` then rewrites the scripts and
 * stylesheets in place: estrogen compiles every chunk to its VM, encrypting its strings under keys it
 * draws at random on every run, and minifies the CSS. The hash in the name was of Vite's output, so a
 * chunk kept its name across builds while the bytes served under it changed with every build and every
 * estrogen release. The edges keep /assets/ files for 30 days on the promise that a name never changes
 * its bytes (~/src/infra, fracital_cache_*), and after the estrogen 0.5.8 deploy on 2026-11-25 they
 * served the last build's chunks to the new one until the cache was purged by hand.
 *
 * A file of a type the pipeline rewrites gets a name that also hashes this build's stamp, so it is a new
 * URL in every build. A chunk gets the stamp as a comment through output.postBanner, which is added
 * after minification (a plain `banner` is minified away before [hash] is taken) and which estrogen
 * drops. A stylesheet gets it in the hash assetFileNames computes. Images, fonts and swf files, which
 * nothing rewrites, keep their plain content hash, so a deploy does not make every browser fetch them
 * again. The plugin records Vite's bytes for every file, and scripts/check-asset-names.mjs fails the
 * build when a file whose name carries no stamp changed after Vite wrote it.
 */

/** What scripts/obfuscate-build.mjs or estrogen may rewrite under assets/ (scripts/estrogen.toml). */
const REWRITTEN = /^\.(?:m?js|css|svg|html?)$/i;

/** Read by scripts/check-asset-names.mjs; outside dist, so it is never served. */
export const ASSET_NAMES_MANIFEST = "node_modules/.cache/fracital/asset-names.json";

const stampedHash = (stamp: string, source: string | Uint8Array) => createHash("sha256").update(stamp).update(source).digest("base64url").slice(0, 8);

/** `assets/<hash>.<ext>` names, salted with `stamp` for the file types the pipeline rewrites. */
export function assetNames(stamp: string) {
	const postBanner = `/*${stamp}*/`;
	const assetFileNames = (asset: { names: string[]; source: string | Uint8Array }) => {
		const ext = extname(asset.names[0] ?? "");
		return REWRITTEN.test(ext) ? `assets/${stampedHash(stamp, asset.source)}${ext}` : "assets/[hash][extname]";
	};

	const stamped = new Set<string>();
	let root = process.cwd();
	let outDir = "dist";
	const plugin: Plugin = {
		name: "fracital-asset-names",
		apply: "build",
		configResolved(config) {
			root = config.root;
			outDir = resolve(config.root, config.build.outDir);
		},
		generateBundle(_options, bundle) {
			stamped.clear();
			for (const file of Object.values(bundle)) {
				if (!file.fileName.startsWith("assets/")) continue;
				const ext = extname(file.fileName);
				// A chunk's [hash] is of its final code, postBanner included; an asset's name is stamped
				// only when assetFileNames made it, not when a plugin emitted it under a name of its own.
				const isStamped = file.type === "chunk" ? file.code.startsWith(postBanner) : REWRITTEN.test(ext) && file.fileName === `assets/${stampedHash(stamp, file.source)}${ext}`;
				if (isStamped) stamped.add(file.fileName);
			}
		},
		writeBundle() {
			const files: Record<string, { sha256: string; stamped: boolean }> = {};
			const dir = join(outDir, "assets");
			for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
				if (!entry.isFile()) continue;
				const rel = join(entry.parentPath, entry.name)
					.slice(outDir.length + 1)
					.replace(/\\/g, "/");
				files[rel] = {
					sha256: createHash("sha256")
						.update(readFileSync(join(outDir, rel)))
						.digest("hex"),
					stamped: stamped.has(rel),
				};
			}
			const manifest = resolve(root, ASSET_NAMES_MANIFEST);
			mkdirSync(dirname(manifest), { recursive: true });
			writeFileSync(manifest, JSON.stringify({ dist: outDir, stamp, files }, null, "\t"));
		},
	};
	return { postBanner, assetFileNames, plugin };
}
