import assert from "node:assert/strict";
import test from "node:test";
import { shouldRouteToCover } from "../libs/holtGuard";

test("shouldRouteToCover routes teacher extensions, filter referers, and cover actions on direct hosts", () => {
	assert.equal(shouldRouteToCover({ teacherDetected: true }, { isCloaked: false, hostname: "fracit.al" }), true);
	assert.equal(shouldRouteToCover({ filterVendorReferer: true }, { isCloaked: false, hostname: "fracit.al" }), true);
	assert.equal(shouldRouteToCover({ permanentDecoyReferer: true }, { isCloaked: false, hostname: "fracit.al" }), true);
	assert.equal(shouldRouteToCover({ recommendedAction: "cover" }, { isCloaked: false, hostname: "fracit.al" }), true);
});

test("shouldRouteToCover never routes cloaked decoy hosts, localhost, or normal students", () => {
	assert.equal(shouldRouteToCover({ teacherDetected: true }, { isCloaked: true, hostname: "example.org" }), false);
	assert.equal(shouldRouteToCover({ recommendedAction: "cover" }, { isCloaked: false, hostname: "localhost" }), false);
	assert.equal(shouldRouteToCover({ filterVendorReferer: true }, { isCloaked: false, hostname: "127.0.0.1" }), false);
	assert.equal(shouldRouteToCover({ permanentDecoyReferer: true }, { isCloaked: false, hostname: "[::1]" }), false);
	assert.equal(shouldRouteToCover({ recommendedAction: "cover" }, { isCloaked: false, hostname: "" }), false);
	assert.equal(shouldRouteToCover({ teacherDetected: false, recommendedAction: "allow", vendors: ["goguardian"] }, { isCloaked: false, hostname: "fracit.al" }), false);
	assert.equal(shouldRouteToCover(null, { isCloaked: false, hostname: "fracit.al" }), false);
});
