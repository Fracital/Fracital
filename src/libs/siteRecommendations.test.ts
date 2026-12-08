import assert from "node:assert/strict";
import test from "node:test";
import { recommendSites } from "./siteRecommendations";

const now = new Date("2026-12-06T12:00:00Z").getTime();

test("recommendSites suggests similar unvisited sites and excludes visited, pinned, and open hosts", () => {
	const picks = recommendSites({
		visits: [
			{ id: "1", url: "https://github.com/vercel/next.js", title: "Next.js", at: now - 1000 },
			{ id: "2", url: "https://www.youtube.com/watch?v=abc", title: "Video", at: now - 2000 },
		],
		pinned: [{ title: "Twitch", icon: "default", color: "#9146ff", href: "https://twitch.tv" }],
		openUrls: ["https://codepen.io"],
		now,
	});

	assert.ok(picks.length > 4);
	const hosts = picks.map(p => p.host);
	assert.ok(!hosts.includes("github.com"));
	assert.ok(!hosts.includes("youtube.com"));
	assert.ok(!hosts.includes("twitch.tv"));
	assert.ok(!hosts.includes("codepen.io"));
	assert.ok(hosts.some(h => ["developer.mozilla.org", "stackoverflow.com", "news.ycombinator.com", "gitlab.com"].includes(h)));
	assert.ok(picks.some(p => p.because === "GitHub" || p.because === "YouTube"));
});

test("recommendSites extracts topic keywords from uncataloged sites and search history", () => {
	const picks = recommendSites({
		visits: [{ id: "1", url: "https://example-blog.org/best-anime-episodes", title: "Top Anime & Manga Guide", at: now - 5000 }],
		searches: [{ query: "best indie games to play", key: "best indie games to play", count: 3, lastAt: now - 1000 }],
		now,
	});

	const hosts = picks.map(p => p.host);
	assert.ok(hosts.some(h => ["anilist.co", "myanimelist.net", "mangadex.org"].includes(h)));
	assert.ok(hosts.some(h => ["itch.io", "poki.com", "crazygames.com"].includes(h)));
});

test("recommendSites returns curated starter picks when there is no history", () => {
	const picks = recommendSites({ visits: [], pinned: [], openUrls: [], now });
	assert.ok(picks.length >= 6);
	assert.ok(picks.every(p => !p.because));
});
