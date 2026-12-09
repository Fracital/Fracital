import assert from "node:assert/strict";
import test from "node:test";
import { describeRuleList, describeTrigger, PROMO_PRESETS, type UserPromoTriggerProgress } from "../libs/promo-shared.ts";
import { canManuallyClaimPromo, pickRandomItems } from "./streaks.ts";

test("pickRandomItems draws exact unique count without mutating input", () => {
	const entrants = ["u1", "u2", "u3", "u4", "u5"];
	const snapshot = [...entrants];
	const drawn = pickRandomItems(entrants, 3);
	assert.equal(drawn.length, 3);
	assert.equal(new Set(drawn).size, 3);
	for (const id of drawn) assert.ok(entrants.includes(id));
	assert.deepEqual(entrants, snapshot);
});

test("pickRandomItems clamps to input length and handles edge counts", () => {
	assert.deepEqual(pickRandomItems([], 3), []);
	assert.deepEqual(pickRandomItems(["u1", "u2"], 0), []);
	assert.deepEqual(pickRandomItems(["u1", "u2"], -5), []);
	const all = pickRandomItems(["u1", "u2"], 10);
	assert.equal(all.length, 2);
	assert.deepEqual(new Set(all), new Set(["u1", "u2"]));
});

test("pickRandomItems honors deterministic rng for unbiased Fisher-Yates swaps", () => {
	// i=0 swaps 0('a') with 3('d') -> ['d','b','c','a']; i=1 swaps 1('b') with 3('a') -> ['d','a','c','b']
	const drawn = pickRandomItems(["a", "b", "c", "d"], 2, max => max - 1);
	assert.deepEqual(drawn, ["d", "a"]);
});

test("canManuallyClaimPromo respects AND/OR logic with checkin drops and goal triggers", () => {
	const checkinOnly: UserPromoTriggerProgress[] = [{ trigger: { type: "drop", claimMode: "checkin" }, label: "Enter during window", current: 0, target: 1, met: false }];
	assert.equal(canManuallyClaimPromo(checkinOnly, "all"), true);

	const checkinPlusUnmetGoal: UserPromoTriggerProgress[] = [
		{ trigger: { type: "drop", claimMode: "checkin" }, label: "Enter during window", current: 0, target: 1, met: false },
		{ trigger: { type: "action", action: "songs_played", target: 10 }, label: "10 Songs played", current: 4, target: 10, met: false },
	];
	assert.equal(canManuallyClaimPromo(checkinPlusUnmetGoal, "all"), false);
	assert.equal(canManuallyClaimPromo(checkinPlusUnmetGoal, "any"), true);

	const checkinPlusMetGoal: UserPromoTriggerProgress[] = [
		{ trigger: { type: "drop", claimMode: "checkin" }, label: "Enter during window", current: 0, target: 1, met: false },
		{ trigger: { type: "action", action: "songs_played", target: 10 }, label: "10 Songs played", current: 10, target: 10, met: true },
	];
	assert.equal(canManuallyClaimPromo(checkinPlusMetGoal, "all"), true);
	assert.equal(canManuallyClaimPromo([], "all"), false);
});

test("describeTrigger and PROMO_PRESETS reflect raffle giveaway wording", () => {
	assert.equal(describeTrigger({ type: "drop", claimMode: "checkin" }, "instant"), "Check in during window");
	assert.equal(describeTrigger({ type: "drop", claimMode: "checkin" }, "raffle"), "Enter during window");
	assert.equal(describeRuleList([{ type: "drop", claimMode: "checkin" }], "all", "raffle"), "Enter during window");

	const giveawayPreset = PROMO_PRESETS.find(p => p.id === "raffle-giveaway");
	assert.ok(giveawayPreset);
	assert.equal(giveawayPreset.data.mode, "raffle");
	assert.equal(giveawayPreset.data.unlimitedSlots, false);
	assert.equal(giveawayPreset.data.slots, 1);
});
