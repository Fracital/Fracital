#!/usr/bin/env node
/*
 * check-plaintext-leaks.mjs — the leak gate's canary scan.
 *
 * WHAT
 *   Scans every file of a built output directory for the canary strings in
 *   scripts/canary-list.json: brand and domain names, proxy and transport
 *   names, their globals, config keys and URL paths, and the cloak system's
 *   names. A match in a served file means the protection leaked that string.
 *   The list lives in scripts/ so it is never itself emitted into the bundle.
 *
 *   Every file is scanned, whatever its extension: HTML, JS and MJS (the app,
 *   the vendored engines, the service workers and the other workers), CSS,
 *   SVG, JSON, wasm and the rest. Each canary is looked for in four forms:
 *
 *     plain     the text as is (binary files are read as latin1, so the ASCII
 *               names in a wasm's import, export, data or name sections match);
 *     url       with %XX escapes decoded;
 *     escaped   with JS (\xHH, \uHHHH, \u{H}) and HTML (&#N;, &#xH;) escapes
 *               decoded;
 *     base64    every run of base64 or base64url characters decoded at each of
 *               its four alignments, so a canary at any byte offset of an
 *               encoded blob is found.
 *
 *   The base64 form skips canaries shorter than BASE64_MIN_LENGTH. The build
 *   ships tens of megabytes of random ciphertext; decoded, it holds roughly one
 *   chance occurrence of any given 4-byte string per build, while a 5-byte one
 *   turns up about once in ten thousand builds. Short canaries are still
 *   checked in the other three forms.
 *
 * USAGE
 *   node scripts/check-plaintext-leaks.mjs [dir ...]   (default: dist)
 *   node scripts/check-plaintext-leaks.mjs --self-test
 *
 * EXIT CODES
 *   0  no canary in any form in any scanned file.
 *   2  a canary was found. Hard fail, no flag to disable it, no exempt file.
 *   1  usage or I/O error, or --self-test found the scanner broken.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const DEFAULT_DIRS = ["dist"];
const BASE64_MIN_LENGTH = 5;
const FORMS = ["plain", "url", "escaped", "base64"];

// Files read as bytes rather than text: the plain form only.
const BINARY_EXTENSIONS = new Set([".wasm", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".bmp", ".ttf", ".otf", ".woff", ".woff2", ".eot", ".swf", ".mp3", ".mp4", ".ogg", ".wav", ".webm", ".zip", ".gz", ".br", ".pdf", ".bin", ".data"]);

export function loadCanaries() {
	const listPath = join(__dirname, "canary-list.json");
	const parsed = JSON.parse(readFileSync(listPath, "utf8"));
	const canaries = [...new Set((parsed.canaries || []).map(c => c.value).filter(v => typeof v === "string" && v.length > 0))];
	if (canaries.length === 0) throw new Error(`no canaries loaded from ${listPath}`);
	return canaries;
}

function* walkFiles(dir) {
	let entries;
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of entries) {
		const full = join(dir, name);
		let st;
		try {
			st = statSync(full);
		} catch {
			continue;
		}
		if (st.isDirectory()) yield* walkFiles(full);
		else if (st.isFile()) yield full;
	}
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// One pass per text: an alternation of every canary, longest first.
const matcher = list =>
	new RegExp(
		[...list]
			.sort((a, b) => b.length - a.length)
			.map(escapeRe)
			.join("|"),
		"g",
	);
function found(text, re) {
	return new Set(Array.from(text.matchAll(re), m => m[0]));
}

const fromCode = n => (n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");
function urlDecoded(text) {
	if (!text.includes("%")) return null;
	return text.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)));
}
function escapesDecoded(text) {
	if (!/\\[xu]|&#/.test(text)) return null;
	return text
		.replace(/\\x([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)))
		.replace(/\\u\{([0-9A-Fa-f]{1,6})\}/g, (_, h) => fromCode(Number.parseInt(h, 16)))
		.replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)))
		.replace(/&#x([0-9A-Fa-f]{1,6});?/g, (_, h) => fromCode(Number.parseInt(h, 16)))
		.replace(/&#([0-9]{1,7});?/g, (_, d) => fromCode(Number.parseInt(d, 10)));
}
// Every base64/base64url run, decoded at each alignment and joined with a
// separator no canary contains.
function base64Decoded(text) {
	const parts = [];
	for (const m of text.matchAll(/[A-Za-z0-9+/_-]{8,}/g)) {
		const run = m[0].replace(/-/g, "+").replace(/_/g, "/");
		for (let k = 0; k < 4; k++) {
			// Unpadded input decodes its trailing partial group too.
			const s = run.slice(k);
			if (s.length >= 8) parts.push(Buffer.from(s, "base64").toString("latin1"));
		}
	}
	return parts.length ? parts.join("\n\0\n") : null;
}

function compileCanaries(canaries) {
	const long = canaries.filter(c => c.length >= BASE64_MIN_LENGTH);
	return { all: matcher(canaries), longRe: long.length ? matcher(long) : null };
}

export function scanContent(buf, ext, canaries, compiled) {
	const { all, longRe } = compiled ?? compileCanaries(canaries);
	const binary = BINARY_EXTENSIONS.has(ext) || buf.subarray(0, 8000).includes(0);
	const text = buf.toString(binary ? "latin1" : "utf8");
	const hits = [];
	const plain = found(text, all);
	for (const canary of plain) hits.push({ canary, form: "plain" });
	if (binary) return hits;
	const extra = (decoded, re, form) => {
		if (decoded === null || !re) return;
		for (const canary of found(decoded, re)) if (!plain.has(canary)) hits.push({ canary, form });
	};
	extra(urlDecoded(text), all, "url");
	extra(escapesDecoded(text), all, "escaped");
	extra(base64Decoded(text), longRe, "base64");
	return hits;
}

function scanFilesSync(fileList, canaries) {
	const compiled = compileCanaries(canaries);
	const hits = [];
	let bytes = 0;
	for (const file of fileList) {
		const buf = readFileSync(file);
		bytes += buf.length;
		for (const hit of scanContent(buf, extname(file).toLowerCase(), canaries, compiled)) hits.push({ file, ...hit });
	}
	return { hits, files: fileList.length, bytes };
}

async function scanDir(absDir, canaries) {
	const entries = [];
	for (const file of walkFiles(absDir)) {
		let size = 0;
		try {
			size = statSync(file).size;
		} catch {
			continue;
		}
		entries.push({ file, size });
	}
	entries.sort((a, b) => b.size - a.size);
	const files = entries.map(e => e.file);
	const workerCount = Math.min(8, Math.max(1, availableParallelism()), files.length);
	if (workerCount <= 1 || files.length < 4) {
		return scanFilesSync(files, canaries);
	}
	const buckets = Array.from({ length: workerCount }, () => []);
	for (let i = 0; i < files.length; i++) buckets[i % workerCount].push(files[i]);
	const results = await Promise.all(
		buckets
			.filter(b => b.length > 0)
			.map(
				batch =>
					new Promise((resolvePromise, rejectPromise) => {
						const w = new Worker(new URL(import.meta.url), {
							workerData: { __frxLeakWorker: true, files: batch, canaries },
						});
						w.once("message", resolvePromise);
						w.once("error", rejectPromise);
						w.once("exit", code => {
							if (code !== 0) rejectPromise(new Error(`leak-scan worker exited ${code}`));
						});
					}),
			),
	);
	const hits = [];
	let totalFiles = 0;
	let totalBytes = 0;
	for (const r of results) {
		hits.push(...r.hits);
		totalFiles += r.files;
		totalBytes += r.bytes;
	}
	return { hits, files: totalFiles, bytes: totalBytes };
}

async function runScan(dirArgs) {
	const canaries = loadCanaries();
	const dirs = (dirArgs.length > 0 ? dirArgs : DEFAULT_DIRS).map(d => resolve(REPO_ROOT, d));
	let leaks = 0;
	let scanned = 0;
	for (const absDir of dirs) {
		if (!existsSync(absDir)) {
			console.error(`missing output dir: ${absDir}`);
			return 1;
		}
		scanned++;
		const { hits, files, bytes } = await scanDir(absDir, canaries);
		const rel = relative(REPO_ROOT, absDir) || absDir;
		for (const { file, canary, form } of hits) console.log(`LEAK ${relative(REPO_ROOT, file)} :: ${JSON.stringify(canary)} (${form})`);
		console.log(`${hits.length ? "FAIL" : "ok  "} ${rel}: ${files} files (${(bytes / 1048576).toFixed(1)} MiB), ${canaries.length} canaries in ${FORMS.length} forms (${FORMS.join(", ")}), ${hits.length} leak(s)`);
		leaks += hits.length;
	}
	if (scanned === 0) {
		console.error("no output dir to scan");
		return 1;
	}
	if (leaks > 0) {
		console.error("FAIL: canaries leaked into served files.");
		return 2;
	}
	console.log("PASS: no canary in any served file.");
	return 0;
}

// Plants every form in files of the kinds that ship and checks each is
// caught, and that clean content and short canaries in random base64 are not.
function selfTest() {
	const canaries = loadCanaries();
	const long = canaries.find(c => c.length >= 8 && /^[A-Za-z]+$/.test(c)) ?? canaries.find(c => c.length >= BASE64_MIN_LENGTH);
	const pathy = canaries.find(c => /[^A-Za-z0-9]/.test(c)) ?? long;
	const tmp = mkdtempSync(join(tmpdir(), "canary-selftest-"));
	const expect = [];
	const plant = (name, content, canary, form) => {
		writeFileSync(join(tmp, name), content);
		if (canary) expect.push({ name, canary, form });
	};
	try {
		plant("clean.js", `export const x = ${JSON.stringify("nothing sensitive here")};\n`);
		plant("plain.html", `<!doctype html><title>${long}</title>`, long, "plain");
		plant("sw.js", `self.addEventListener("fetch",()=>{${JSON.stringify(long)}})`, long, "plain");
		plant("data.json", JSON.stringify({ k: `x${pathy}y` }), pathy, "plain");
		plant("mod.wasm", Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), Buffer.from(long, "latin1")]), long, "plain");
		plant("url.js", `fetch("${encodeURIComponent(pathy).replace(/[A-Za-z]/g, ch => `%${ch.charCodeAt(0).toString(16)}`)}")`, pathy, "url");
		plant("esc.js", `const s="${[...long].map(ch => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`).join("")}";`, long, "escaped");
		plant("ent.svg", `<svg><text>${[...long].map(ch => `&#${ch.charCodeAt(0)};`).join("")}</text></svg>`, long, "escaped");
		for (let off = 0; off < 3; off++) {
			const b64 = Buffer.from(`${"x".repeat(off)}padding ${long} padding`).toString("base64");
			plant(`b64-${off}.js`, `const d="${b64}";`, long, "base64");
		}
		plant("b64url.mjs", `const d="${Buffer.from(`\xff\xfe${long}\xfb`, "latin1").toString("base64url")}";`, long, "base64");
		let ok = true;
		const caught = new Map();
		for (const file of walkFiles(tmp)) {
			const name = relative(tmp, file);
			caught.set(name, scanContent(readFileSync(file), extname(file).toLowerCase(), canaries));
		}
		if (caught.get("clean.js").length) {
			console.error(`self-test FAIL: false match on clean content: ${JSON.stringify(caught.get("clean.js"))}`);
			ok = false;
		}
		for (const { name, canary, form } of expect) {
			const hit = (caught.get(name) || []).some(h => h.canary === canary && h.form === form);
			console.log(`self-test: ${name}: ${JSON.stringify(canary)} (${form}) ${hit ? "caught" : "MISSED"}`);
			if (!hit) ok = false;
		}
		console.log(ok ? "self-test PASS" : "self-test FAIL: the scanner is broken.");
		return ok ? 0 : 1;
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

if (!isMainThread && workerData?.__frxLeakWorker) {
	const res = scanFilesSync(workerData.files, workerData.canaries);
	parentPort.postMessage(res);
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	if (args.includes("--self-test")) process.exit(selfTest());
	runScan(args.filter(a => !a.startsWith("--"))).then(code => process.exit(code));
}
