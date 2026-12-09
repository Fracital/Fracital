import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AudioDiskCache, contentTypeForExt, extForContentType, isBotBlockError, parseAvailableAtMs, parseByteRange, resolveYtDlpPath, selectInnertubeAudio, waitForStreamAvailability } from "./music-stream.ts";

test("selectInnertubeAudio prefers highest-bitrate audio/mp4 over audio/webm and ignores HLS", () => {
	const picked = selectInnertubeAudio([
		{ itag: 251, url: "https://cdn.example/opus", mimeType: 'audio/webm; codecs="opus"', bitrate: 160_000, contentLength: "4000000" },
		{ itag: 139, url: "https://cdn.example/m4a-low", mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 49_000, contentLength: "1500000" },
		{ itag: 140, url: "https://cdn.example/m4a-hi", mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 131_000, contentLength: "4200000" },
		{ itag: 234, url: "https://cdn.example/hls.m3u8", mimeType: "audio/mp4", bitrate: 256_000 },
		{ itag: 18, url: "https://cdn.example/vid", mimeType: "video/mp4", bitrate: 500_000 },
	]);
	assert.deepEqual(picked, {
		url: "https://cdn.example/m4a-hi",
		contentType: "audio/mp4",
		ext: "m4a",
		contentLength: 4_200_000,
	});
});

test("selectInnertubeAudio falls back to audio/webm when no audio/mp4 exists", () => {
	const picked = selectInnertubeAudio([
		{ itag: 249, url: "https://cdn.example/o1", mimeType: 'audio/webm; codecs="opus"', bitrate: 50_000 },
		{ itag: 251, url: "https://cdn.example/o2", mimeType: 'audio/webm; codecs="opus"', bitrate: 130_000 },
	]);
	assert.equal(picked?.url, "https://cdn.example/o2");
	assert.equal(picked?.contentType, "audio/webm");
	assert.equal(picked?.ext, "webm");
});

test("parseByteRange handles open, closed, suffix, clamped, and unsatisfiable ranges", () => {
	assert.equal(parseByteRange(undefined, 1000), null);
	assert.deepEqual(parseByteRange("bytes=0-99", 1000), { start: 0, end: 99 });
	assert.deepEqual(parseByteRange("bytes=500-", 1000), { start: 500, end: 999 });
	assert.deepEqual(parseByteRange("bytes=0-5000", 1000), { start: 0, end: 999 });
	assert.deepEqual(parseByteRange("bytes=-200", 1000), { start: 800, end: 999 });
	assert.deepEqual(parseByteRange("bytes=-5000", 1000), { start: 0, end: 999 });
	assert.equal(parseByteRange("bytes=1000-", 1000), "unsatisfiable");
	assert.equal(parseByteRange("bytes=500-400", 1000), "unsatisfiable");
	assert.equal(parseByteRange("bytes=-0", 1000), "unsatisfiable");
});

test("ext/content-type helpers round-trip standard audio formats", () => {
	assert.equal(extForContentType("audio/mp4; codecs=mp4a.40.2"), "m4a");
	assert.equal(extForContentType("audio/webm"), "webm");
	assert.equal(extForContentType("audio/mpeg"), "mp3");
	assert.equal(contentTypeForExt("m4a"), "audio/mp4");
	assert.equal(contentTypeForExt("webm"), "audio/webm");
	assert.equal(contentTypeForExt("mp3"), "audio/mpeg");
});

test("AudioDiskCache stores, reads, refreshes LRU, and evicts oldest entries past maxBytes", async () => {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "fracital-cache-test-"));
	try {
		const cache = new AudioDiskCache(dir, 25);
		const a = await cache.putBuffer("trackA", "m4a", new Uint8Array(10).fill(1));
		const b = await cache.putBuffer("trackB", "m4a", new Uint8Array(10).fill(2));
		assert.ok(a && b);
		// Touch trackA so trackB becomes the oldest entry.
		assert.ok(await cache.get("trackA"));
		// Adding trackC (10 bytes -> 30 > 25) must evict trackB, keeping trackA and trackC.
		assert.ok(await cache.putBuffer("trackC", "m4a", new Uint8Array(10).fill(3)));
		assert.ok(await cache.get("trackA"));
		assert.equal(await cache.get("trackB"), null);
		assert.ok(await cache.get("trackC"));
		assert.equal(cache.stats().files, 2);
		assert.equal(cache.stats().bytes, 20);
	} finally {
		await fsp.rm(dir, { recursive: true, force: true });
	}
});

test("resolveYtDlpPath prefers explicit option, then YT_DLP_PATH, then youtube-dl-exec bundled binary", () => {
	assert.equal(resolveYtDlpPath("/custom/bin/yt-dlp"), "/custom/bin/yt-dlp");
	const prev = process.env.YT_DLP_PATH;
	try {
		process.env.YT_DLP_PATH = "/env/bin/yt-dlp";
		assert.equal(resolveYtDlpPath(), "/env/bin/yt-dlp");
		delete process.env.YT_DLP_PATH;
		const resolved = resolveYtDlpPath();
		assert.ok(resolved === "yt-dlp" || resolved.endsWith(path.join("youtube-dl-exec", "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp")), `unexpected yt-dlp path: ${resolved}`);
	} finally {
		if (prev === undefined) delete process.env.YT_DLP_PATH;
		else process.env.YT_DLP_PATH = prev;
	}
});

test("isBotBlockError detects YouTube bot-check and rate-limit responses", () => {
	assert.equal(isBotBlockError("ERROR: [youtube] kl1axH-jMy4: Sign in to confirm you're not a bot."), true);
	assert.equal(isBotBlockError("innertube LOGIN_REQUIRED"), true);
	assert.equal(isBotBlockError("HTTP Error 429: Too Many Requests"), true);
	assert.equal(isBotBlockError("Requested format is not available"), false);
	assert.equal(isBotBlockError(undefined), false);
});

test("parseAvailableAtMs and waitForStreamAvailability handle YouTube ad-gate timestamps", async () => {
	assert.equal(parseAvailableAtMs(undefined), undefined);
	assert.equal(parseAvailableAtMs(0), undefined);
	assert.equal(parseAvailableAtMs(1_796_796_771), 1_796_796_771_400);
	const t0 = Date.now();
	await waitForStreamAvailability(t0 - 100);
	assert.ok(Date.now() - t0 < 50);
	await waitForStreamAvailability(Date.now() + 40, 200);
	assert.ok(Date.now() - t0 >= 30);
});
