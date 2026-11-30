#!/usr/bin/env node
/*
 * Tests for rewriter-library.mjs. Run: node --test scripts/rewriter-library.test.mjs
 *
 * A library as the proxy transform writes it (its decoder in front of four
 * statements) is split, each statement is "protected" the way estrogen's
 * literal pool writes one (header, pool variable, then the assignment), and
 * the joined file must read back the way STomp's runtime reads it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { HEADER, SUFFIXES, joinLibrary, libraryFiles, libraryProblems, poolInside, splitLibrary, statementPath } from "./rewriter-library.mjs";

const PREFIX = "__abcde";
const DECODER = "var __frx$0a1b2c=(function(){var t=['light','late'];return function(i){return t[i]}})();\n";
const library = () => `${DECODER}${SUFFIXES.map((suffix, index) => `globalThis.${PREFIX}${suffix}=function(){"use strict";\nreturn [__frx$0a1b2c(${index % 2}), ${index}];\n};`).join("\n")}\n`;
// what estrogen's literal pool makes of a statement file: its header, one pool variable, the code
const protect = code => `${HEADER}var $Pool=(function(){var s=['x'];return function(i){return s[i]}})();${code.replace(/\n/g, "")}`;

test("a library splits into its statements, each with the decoder, and joins back one per line", () => {
	const dir = mkdtempSync(join(tmpdir(), "rl-test-"));
	try {
		mkdirSync(join(dir, "vendor/rt"), { recursive: true });
		const path = "vendor/rt/rl.0123abcd.js";
		writeFileSync(join(dir, path), library());
		assert.deepEqual(libraryFiles(dir), [path]);
		const statements = splitLibrary(dir, path);
		assert.deepEqual(
			statements,
			SUFFIXES.map((_, index) => statementPath(path, index)),
		);
		statements.forEach((statement, index) => {
			const text = readFileSync(join(dir, statement), "utf8");
			assert.ok(text.startsWith(`${DECODER}${PREFIX}${SUFFIXES[index]}=function`), text.slice(0, 120));
			writeFileSync(join(dir, statement), protect(text));
		});
		joinLibrary(dir, path);
		assert.deepEqual(readdirSync(join(dir, "vendor/rt")), ["rl.0123abcd.js"]);
		const joined = readFileSync(join(dir, path), "utf8");
		const lines = joined.split("\n");
		assert.equal(lines[0], HEADER);
		assert.equal(lines.length, 1 + SUFFIXES.length);
		lines.slice(1).forEach((line, index) => assert.ok(line.startsWith(`${PREFIX}${SUFFIXES[index]}=function(){"use strict";;var $Pool=`), line.slice(0, 80)));
		assert.deepEqual(libraryProblems(joined, path), []);
		// The shell runs the whole file; a frame evaluates one statement's function text alone.
		const realm = {};
		runInNewContext(joined, realm);
		assert.equal(JSON.stringify(realm[`${PREFIX}Deferred`]()), `["late",1]`);
		const alone = runInNewContext(`(${Function.prototype.toString.call(realm[`${PREFIX}Activation`])})`);
		assert.equal(JSON.stringify(alone()), `["late",3]`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("poolInside keeps directives first and every pool in order", () => {
	const code = `${HEADER}var a=1;var b=a+1;n=function(){"use strict";'x';return b};`;
	assert.equal(poolInside(code), `n=function(){"use strict";'x';;var a=1;var b=a+1;return b};`);
	// offsets count UTF-16 units: text outside ASCII before the cut points must not shift them
	const wide = `${HEADER}var a="é\u{1f408}";n=function(){"use strict";return a+"\u{1f408}"};`;
	assert.equal(poolInside(wide), `n=function(){"use strict";;var a="é\u{1f408}";return a+"\u{1f408}"};`);
	assert.throws(() => poolInside("f();n=function(){};"), /more before its assignment/);
	assert.throws(() => poolInside("var a=;n=function(){};"), /does not parse/);
	assert.throws(() => poolInside("n=1;"), /does not end with its assignment/);
});

test("a library whose functions lost their text is refused", () => {
	const names = SUFFIXES.map(suffix => PREFIX + suffix);
	// a VM chunk's functions read back as native code
	const vm = `${HEADER}\n${names.map(name => `${name}=function(){}.bind(null);`).join("\n")}`;
	assert.ok(libraryProblems(vm).some(problem => /native code/.test(problem)));
	// a VM chunk is one line: no statement after the first is found
	const oneLine = `${HEADER}\n${names.map(name => `${name}=function(){};`).join("")}`;
	assert.ok(libraryProblems(oneLine).some(problem => /has no line that assigns/.test(problem)));
	assert.ok(libraryProblems("var x;").length);
});
