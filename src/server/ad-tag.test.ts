import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AD_SETUP, injectAdTag } from "./ad-tag";

const shell = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const count = (html: string, needle: string) => html.split(needle).length - 1;

test("index.html carries the same setup script as the pages the server writes", () => {
	// The fallback (a request with no usable hostname) runs it too, so a change to one must be made to both.
	assert.ok(shell.includes(AD_SETUP));
});

test("the tag is keyed by the request's hostname, with the setup script once before it", () => {
	const page = injectAdTag(shell, "WWW.Example.org:443");
	assert.equal(count(page, "data-ad-setup"), 1);
	assert.equal(count(page, "js.rev.iq/"), 1);
	assert.ok(page.includes(`${AD_SETUP}<script src="//js.rev.iq/example.org" defer></script>`));
	// Rewriting a page that already has them doesn't double them.
	const again = injectAdTag(page, "example.org");
	assert.equal(count(again, "data-ad-setup"), 1);
	assert.equal(count(again, "js.rev.iq/"), 1);
});

test("a decoy page without a tag gets both in its head; a hostless request is left alone", () => {
	const decoy = injectAdTag("<html><head><title>x</title></head><body></body></html>", "decoy.example.com");
	assert.match(decoy, /<title>x<\/title><script data-ad-setup>[\s\S]*<\/script><script src="\/\/js\.rev\.iq\/decoy\.example\.com" defer><\/script><\/head>/);
	assert.equal(injectAdTag(shell, "localhost:5173"), shell);
});
