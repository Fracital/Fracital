import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRetrying, DbConfigError, isReadOnlyDb, isReadOnlySchemaMismatch, poolConfig } from "./db-connect";

/** A sleep the test releases by hand, recording each requested delay. */
function manualSleep() {
	const delays: number[] = [];
	let wake: () => void = () => {};
	const sleep = (ms: number) => {
		delays.push(ms);
		return new Promise<void>(resolve => {
			wake = resolve;
		});
	};
	return { delays, sleep, wake: () => wake() };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test("retries with doubling delays capped at 30 s, then serves the value", async () => {
	const { delays, sleep, wake } = manualSleep();
	let calls = 0;
	const loop = createRetrying(
		async () => {
			calls++;
			if (calls < 8) throw new Error("ECONNREFUSED");
			return "db";
		},
		{ sleep },
	);
	assert.equal(loop.status(), "idle");
	loop.start();
	loop.start();
	await tick();
	assert.equal(loop.status(), "waiting");
	assert.equal(await loop.get(1000), null, "a request during the backoff gets null at once");
	for (let i = 0; i < 6; i++) {
		wake();
		await tick();
	}
	wake();
	await tick();
	assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
	assert.equal(calls, 8, "start() twice runs one loop");
	assert.equal(loop.status(), "ready");
	assert.equal(await loop.get(0), "db");
	assert.equal(loop.current(), "db");
});

test("get() waits for an attempt in flight, up to its limit", async () => {
	let finish: (v: string) => void = () => {};
	const loop = createRetrying(() => new Promise<string>(resolve => (finish = resolve)));
	loop.start();
	assert.equal(loop.status(), "connecting");
	assert.equal(await loop.get(5), null, "times out while the attempt hangs");
	const pending = loop.get(1000);
	finish("db");
	assert.equal(await pending, "db");
});

test("a config error stops the loop for good", async () => {
	let calls = 0;
	const errors: string[] = [];
	const loop = createRetrying(
		async () => {
			calls++;
			throw new DbConfigError("bad settings");
		},
		{ onConfigError: err => errors.push(err.message), sleep: async () => {} },
	);
	loop.start();
	await tick();
	assert.equal(loop.status(), "off");
	assert.equal(calls, 1);
	assert.deepEqual(errors, ["bad settings"]);
});

test("poolConfig verifies the certificate in every TLS case", () => {
	const dir = mkdtempSync(join(tmpdir(), "db-connect-"));
	try {
		const ca = join(dir, "ca.crt");
		writeFileSync(ca, "PEM");
		const pinned = poolConfig("postgres://u:p@terp.db:5432/app?sslmode=require", { DATABASE_CA: ca });
		assert.deepEqual(pinned.ssl, { ca: "PEM", rejectUnauthorized: true, servername: "terp.db" });
		assert.equal(pinned.connectionString, "postgres://u:p@terp.db:5432/app");

		const byUrl = poolConfig("postgres://u:p@terp.db/app?sslmode=verify-full&sslrootcert=/x.crt", {});
		assert.equal(byUrl.ssl, undefined, "node-postgres applies the URL's settings");
		assert.equal(byUrl.connectionString, "postgres://u:p@terp.db/app?sslmode=verify-full&sslrootcert=/x.crt");

		assert.deepEqual(poolConfig("postgres://u:p@db.example.com/app", {}).ssl, { rejectUnauthorized: true, servername: "db.example.com" });
		assert.deepEqual(poolConfig("postgres://u:p@80.93.219.21/app", {}).ssl, { rejectUnauthorized: true, servername: undefined });
		assert.equal(poolConfig("postgres://u:p@localhost/app", {}).ssl, false);

		assert.throws(() => poolConfig("postgres://u:p@terp.db/app?sslmode=no-verify", {}), DbConfigError);
		assert.throws(() => poolConfig("postgres://u:p@terp.db/app?uselibpqcompat=true&sslmode=require", {}), DbConfigError);
		assert.throws(() => poolConfig("postgres://u:p@terp.db/app", { DATABASE_CA: join(dir, "missing.crt") }), DbConfigError);

		// Read-only mode enforces default_transaction_read_only=on at the Postgres protocol level.
		assert.equal(isReadOnlyDb({}), false);
		assert.equal(isReadOnlyDb({ DATABASE_READ_ONLY: "0" }), false);
		assert.equal(isReadOnlyDb({ DATABASE_READ_ONLY: "1" }), true);
		assert.equal(isReadOnlyDb({ DATABASE_READ_ONLY: "true" }), true);

		assert.equal(poolConfig("postgres://u:p@localhost/app", {}).options, undefined);
		assert.equal(poolConfig("postgres://u:p@localhost/app", { DATABASE_READ_ONLY: "1" }).options, "-c default_transaction_read_only=on");
		const withOpts = poolConfig("postgres://u:p@localhost/app?options=-c%20statement_timeout%3D5000", { DATABASE_READ_ONLY: "true" });
		assert.equal(withOpts.options, "-c statement_timeout=5000 -c default_transaction_read_only=on");
		assert.equal(withOpts.connectionString, "postgres://u:p@localhost/app");

		// DATABASE_TLS_SERVERNAME lets an SSH-tunneled localhost URL verify the remote certificate's hostname.
		const tunneled = poolConfig("postgres://u:p@127.0.0.1:5433/app", { DATABASE_CA: ca, DATABASE_TLS_SERVERNAME: "terp.db", DATABASE_READ_ONLY: "1" });
		assert.deepEqual(tunneled.ssl, { ca: "PEM", rejectUnauthorized: true, servername: "terp.db" });
		assert.equal(tunneled.options, "-c default_transaction_read_only=on");

		// Missing-table/column fallbacks activate only in read-only mode.
		assert.equal(isReadOnlySchemaMismatch({ code: "42P01" }, { DATABASE_READ_ONLY: "1" }), true);
		assert.equal(isReadOnlySchemaMismatch({ code: "42703" }, { DATABASE_READ_ONLY: "1" }), true);
		assert.equal(isReadOnlySchemaMismatch({ code: "23505" }, { DATABASE_READ_ONLY: "1" }), false);
		assert.equal(isReadOnlySchemaMismatch({ code: "42P01" }, {}), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
