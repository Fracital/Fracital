import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeBuiltinThemeMeta, planBuiltinThemeUpdate, PROMPT_UPDATER_VERSION, shortHash, shouldAutoRolloutUpdates } from "../libs/updater";

const TARGET_META = {
	name: "Light",
	description: "The default light theme for Fracital.",
	author: "SNOOT",
	version: "1.0.1",
	license: "[Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0.txt)",
	color: "#fb74fe",
	brightness: "light" as const,
};

const VALID_CSS = ":root { --primary: #e3e3e3; --secondary: #ffffff; }";
const EDITED_CSS = ":root { --primary: #f5f5ff; --secondary: #ffffff; /* user tweak */ }";

describe("planBuiltinThemeUpdate", () => {
	it("skips completely when installed theme is up to date", () => {
		const plan = planBuiltinThemeUpdate({
			targetMeta: TARGET_META,
			installedMeta: { ...TARGET_META },
			existingCss: VALID_CSS,
			recordedCssHash: shortHash(VALID_CSS),
		});
		assert.deepEqual(plan, {
			skip: true,
			userModifiedCss: false,
			updateCss: false,
			updateMeta: false,
		});
	});

	it("never overwrites a folder marked custom: true", () => {
		const plan = planBuiltinThemeUpdate({
			targetMeta: TARGET_META,
			installedMeta: { ...TARGET_META, version: "0.1.0", name: "My Light", custom: true },
			existingCss: EDITED_CSS,
			recordedCssHash: shortHash(VALID_CSS),
		});
		assert.deepEqual(plan, {
			skip: true,
			userModifiedCss: false,
			updateCss: false,
			updateMeta: false,
		});
	});

	it("preserves user-edited built-in CSS when hash diverges from last updater install", () => {
		const plan = planBuiltinThemeUpdate({
			targetMeta: { ...TARGET_META, version: "1.0.2" },
			installedMeta: { ...TARGET_META, version: "1.0.1" },
			existingCss: EDITED_CSS,
			recordedCssHash: shortHash(VALID_CSS),
		});
		assert.equal(plan.skip, true);
		assert.equal(plan.userModifiedCss, true);
		assert.equal(plan.updateCss, false);
		assert.equal(plan.updateMeta, false);
	});

	it("updates only metadata when version did not bump and CSS is already valid", () => {
		const plan = planBuiltinThemeUpdate({
			targetMeta: TARGET_META,
			installedMeta: { ...TARGET_META, description: "Old description" },
			existingCss: VALID_CSS,
			recordedCssHash: shortHash(VALID_CSS),
		});
		assert.equal(plan.skip, false);
		assert.equal(plan.updateCss, false);
		assert.equal(plan.updateMeta, true);
	});

	it("updates CSS and metadata when version bumps on an unmodified built-in theme", () => {
		const plan = planBuiltinThemeUpdate({
			targetMeta: { ...TARGET_META, version: "1.0.2" },
			installedMeta: { ...TARGET_META, version: "1.0.1" },
			existingCss: VALID_CSS,
			recordedCssHash: shortHash(VALID_CSS),
		});
		assert.equal(plan.skip, false);
		assert.equal(plan.updateCss, true);
		assert.equal(plan.updateMeta, true);
	});

	it("repairs only missing/corrupt CSS when onlyMissing is set", () => {
		const plan = planBuiltinThemeUpdate({
			targetMeta: TARGET_META,
			installedMeta: { ...TARGET_META, version: "1.0.0" },
			existingCss: "<!doctype html><html>404</html>",
			onlyMissing: true,
		});
		assert.equal(plan.skip, false);
		assert.equal(plan.updateCss, true);
		assert.equal(plan.updateMeta, false);
	});
});

describe("mergeBuiltinThemeMeta", () => {
	it("updates built-in fields while keeping extra user metadata keys", () => {
		const merged = mergeBuiltinThemeMeta(
			{ ...TARGET_META, version: "1.0.0", userNote: "keep me", storeSlug: "custom-ref" },
			TARGET_META,
		);
		assert.equal(merged.version, "1.0.1");
		assert.equal(merged.userNote, "keep me");
		assert.equal(merged.storeSlug, "custom-ref");
	});
});

describe("shouldAutoRolloutUpdates", () => {
	it("forces one automatic rollout for pre-prompt browsers (missing or older updaterVersion)", () => {
		assert.equal(shouldAutoRolloutUpdates({}), true);
		assert.equal(shouldAutoRolloutUpdates({ updaterVersion: 1 }), true);
	});

	it("switches to self-accepting UpdateToast once PROMPT_UPDATER_VERSION is recorded", () => {
		assert.equal(shouldAutoRolloutUpdates({ updaterVersion: PROMPT_UPDATER_VERSION }), false);
		assert.equal(shouldAutoRolloutUpdates({ updaterVersion: PROMPT_UPDATER_VERSION + 1 }), false);
	});
});
