/*
 * rewriter-library.mjs: STomp's rewriter library (its rewriterLib asset,
 * dist/vendor/rt/rl.<stamp>.js) protected a statement at a time, outside
 * estrogen's VM.
 *
 * The file is four statements, one per line: the light library's, then the
 * document bundle's deferred ones (powerMouse build.js, src/version.ts). A
 * proxied top's shell runs the file. The runtime also cuts each statement out
 * of the file's text where a line starts with its assignment and evaluates it
 * alone, and hands a frame the text of a function it made
 * (Function.prototype.toString) to evaluate again (powerMouse
 * src/inject/rewriter.ts fileStatements and deferredText,
 * src/controller/slotLibrary.ts). A VM chunk keeps no such text: the file is
 * one line, and each function reads back as `function () { [native code] }`,
 * so a frame, a cross-site frame and any realm without the shell's copy fail
 * with "the rewriterLib asset has no __<token>Deferred" (seen on
 * systemya.fracit.al, powerMouse g2259dee, 2026-11-29).
 *
 * So scripts/run-estrogen.mjs cuts the file into its statements before
 * estrogen runs, and estrogen protects each as a file of its own outside the
 * VM (its literal pool and name passes; scripts/estrogen.toml keeps all of
 * vendor/rt/*.js out of the VM). Each statement assigns its name bare
 * (`<name>=function...;`). Its pool, the one variable estrogen declares before
 * the assignment, is then moved inside the function after its directives, so
 * every text the runtime takes of a statement carries its pool. The four are
 * joined again, one per line, under one estrogen header, as powerMouse's
 * protected demo site does (scripts/build-demo-site.mjs) and SystemYA does
 * (scripts/rewriter-library.mjs there).
 *
 * The proxy transform (scripts/obfuscate-build.mjs) has already renamed the
 * package's `__stomp` prefix per build when this runs, so the names are read
 * from the file: the prefix of the light library's name, plus each
 * statement's suffix. The transform also put its decoder (`var __frx$<hex>=`)
 * in front of the first statement, and any statement may call it, so each
 * statement gets a copy, which moves inside its function with estrogen's pool.
 */

import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { parseSync } from "oxc-parser";

/** the statements' names in the file's order, without the package's `__stomp` prefix */
export const SUFFIXES = Object.freeze(["RewriterLight", "Deferred", "Passkeys", "Activation"]);

/**
 * STomp's runtime under dist/, outside the VM: the classic scripts
 * vite.config.ts vendors from the engine (STOMP_FILES). The controller
 * module (api.<stamp>.mjs) and the transports beside them stay in the VM.
 * scripts/estrogen.toml's no_vm_globs names the same files.
 */
export const RUNTIME = /^vendor\/rt\/[^/]+\.js$/;

/** the library files under `dir` (relative paths): the rewriterLib asset, as vite.config.ts names it */
export const LIBRARY = /^vendor\/rt\/rl\.[0-9a-f]+\.js$/;
export function libraryFiles(dir) {
	const folder = join(dir, "vendor/rt");
	let names;
	try {
		names = readdirSync(folder);
	} catch {
		return [];
	}
	return names.map(name => `vendor/rt/${name}`).filter(path => LIBRARY.test(path));
}

/** the file a library's statement is protected as, beside the library (`index` in SUFFIXES) */
export const statementPath = (path, index) => path.replace(/\.js$/, `.statement${index}.js`);

/** the statements' names in a library's text, from the prefix the light library's name has */
export function statementNames(text) {
	const light = new RegExp(`(?:^|\\n)(?:globalThis\\.)?([\\w$]+)${SUFFIXES[0]}=function\\b`).exec(text);
	if (!light) return null;
	return { at: light.index + (text[light.index] === "\n" ? 1 : 0), names: SUFFIXES.map(suffix => light[1] + suffix) };
}

/** Cut a library file the proxy transform wrote into its statements, each a file of its own. */
export function splitLibrary(dir, path) {
	const file = readFileSync(join(dir, path), "utf8");
	const found = statementNames(file);
	if (!found) throw new Error(`${path} has no light library statement`);
	const { names } = found;
	// the proxy transform's decoder, which every statement may call
	const prelude = file.slice(0, found.at);
	const statements = [];
	let end = file.length;
	for (let index = names.length - 1; index > 0; index--) {
		const at = file.lastIndexOf(`\nglobalThis.${names[index]}=`, end);
		if (at === -1) throw new Error(`${path} has no ${names[index]} statement`);
		statements[index] = file.slice(at + 1, end);
		end = at;
	}
	statements[0] = file.slice(found.at, end);
	const written = statements.map((statement, index) => {
		const assignment = `globalThis.${names[index]}=`;
		if (!statement.startsWith(assignment)) throw new Error(`${path}'s statement ${index} does not start ${assignment}`);
		const to = statementPath(path, index);
		writeFileSync(join(dir, to), `${prelude}${statement.slice("globalThis.".length)}`);
		return to;
	});
	rmSync(join(dir, path));
	return written;
}

/**
 * A protected statement's text with its pools (estrogen's, and the proxy
 * transform's decoder) moved inside its function in their order, and without
 * estrogen's header. oxc-parser's node offsets index `code` as a JS string
 * (UTF-16), and it marks a directive's statement with `directive`.
 */
export function poolInside(code, where = "a statement") {
	const fail = why => {
		throw new Error(`${where} as estrogen wrote it ${why}`);
	};
	const { program, errors } = parseSync("statement.js", code, { lang: "js", sourceType: "script" });
	if (errors.length) fail(`does not parse: ${errors[0].message}`);
	const assignment = program.body.at(-1);
	const fn = assignment?.expression?.right;
	if (assignment?.type !== "ExpressionStatement" || assignment.expression.type !== "AssignmentExpression" || assignment.expression.left.type !== "Identifier" || fn?.type !== "FunctionExpression") fail("does not end with its assignment");
	const pools = program.body.slice(0, -1);
	if (pools.some(node => node.type !== "VariableDeclaration")) fail("has more before its assignment than its pools");
	const statement = code.slice(assignment.start, assignment.end);
	if (!pools.length) return statement;
	let at = fn.body.start + 1;
	for (const node of fn.body.body) {
		if (!node.directive) break;
		at = node.end;
	}
	return `${code.slice(assignment.start, at)};${pools.map(node => code.slice(node.start, node.end)).join("")}${code.slice(at, assignment.end)}`;
}

/** Join a library's protected statements into its file again, one per line (no watermark header). */
export function joinLibrary(dir, path) {
	const text = SUFFIXES.map((_, index) => poolInside(readFileSync(join(dir, statementPath(path, index)), "utf8"), `${path}'s statement ${index}`)).join("\n");
	writeFileSync(join(dir, path), text);
	for (let index = 0; index < SUFFIXES.length; index++) rmSync(join(dir, statementPath(path, index)), { force: true });
}

/**
 * Problems with a served library file, read as the runtime reads it: each
 * statement found at the start of a line by its assignment, evaluated alone as
 * the body of a function with its name as the parameter, and its function's
 * text evaluated again the same way. Nothing is called.
 */
export function libraryProblems(text, path = "rewriterLib") {
	const found = statementNames(text);
	if (!found || found.at !== 0) return [`${path} does not start with the light library's assignment`];
	const { names } = found;
	const problems = [];
	const made = (statement, name) => runInNewContext(`(function (${name}) {\n${statement.replace(`globalThis.${name}=`, `${name}=`)}\n;return ${name};})()`);
	let end = text.length;
	const statements = [];
	for (let index = names.length - 1; index > 0; index--) {
		let at = text.lastIndexOf(`\nglobalThis.${names[index]}=`, end);
		if (at === -1) at = text.lastIndexOf(`\n${names[index]}=`, end);
		if (at === -1) {
			problems.push(`${path} has no line that assigns ${names[index]}`);
			continue;
		}
		statements[index] = text.slice(at + 1, end);
		end = at;
	}
	statements[0] = text.slice(found.at, end);
	statements.forEach((statement, index) => {
		if (statement === undefined) return;
		const name = names[index];
		try {
			const fn = made(statement, name);
			if (typeof fn !== "function") return problems.push(`${path}: ${name}'s statement makes no function`);
			const source = Function.prototype.toString.call(fn);
			if (/\[native code\]/.test(source)) return problems.push(`${path}: ${name}'s function reads back as native code`);
			const again = made(`${name}=${source};`, name);
			if (typeof again !== "function" || Function.prototype.toString.call(again) !== source) problems.push(`${path}: ${name}'s function does not keep its text`);
		} catch (error) {
			problems.push(`${path}: ${name}'s statement does not evaluate: ${error.message}`);
		}
	});
	return problems;
}
