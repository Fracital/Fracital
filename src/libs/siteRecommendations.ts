/**
 * On-device similar-site recommendations for the For You page (about:newtab?fyp).
 * Uses local browsing history, pinned quick links, and recent search queries to surface
 * fresh sites the user hasn't visited yet, with a short "Similar to …" reason.
 */
import type { HistoryVisit } from "./history-limits";
import { hostOf, recencyWeight } from "./omni/rank";
import type { SearchHistoryEntry } from "./omni/searchHistory";
import type { QuickLink } from "./quickLinks";

export interface CatalogSite {
	host: string;
	url: string;
	title: string;
	tagline: string;
	category: string;
	color: string;
	tags: readonly string[];
	/** Direct peer hosts that strongly imply interest in this site. */
	related?: readonly string[];
	/** Included in the cold-start mix when the browser has no browsing history yet. */
	starter?: boolean;
}

export interface RecommendedSite {
	host: string;
	url: string;
	title: string;
	tagline: string;
	color: string;
	/** Site name this recommendation was matched from (e.g. "YouTube"), when matched via a specific visit. */
	because?: string;
}

const CATALOG: readonly CatalogSite[] = [
	// Video & Streaming
	{ host: "youtube.com", url: "https://www.youtube.com", title: "YouTube", tagline: "Videos & creators", category: "video", color: "#ff0033", tags: ["video", "streaming", "creators", "music"], related: ["twitch.tv", "vimeo.com", "nebula.tv", "odysee.com"] },
	{ host: "twitch.tv", url: "https://www.twitch.tv", title: "Twitch", tagline: "Live gaming & streams", category: "video", color: "#9146ff", tags: ["video", "streaming", "gaming", "esports"], related: ["youtube.com", "kick.com", "speedrun.com", "discord.com"] },
	{ host: "nebula.tv", url: "https://nebula.tv", title: "Nebula", tagline: "Independent creator video", category: "video", color: "#22b8cf", tags: ["video", "creators", "science", "essays"], related: ["youtube.com", "vimeo.com", "ted.com"] },
	{ host: "vimeo.com", url: "https://vimeo.com", title: "Vimeo", tagline: "Short films & visual art", category: "video", color: "#1ab7ea", tags: ["video", "film", "design", "creators"], related: ["youtube.com", "letterboxd.com", "behance.net"] },
	{ host: "odysee.com", url: "https://odysee.com", title: "Odysee", tagline: "Open video platform", category: "video", color: "#ef1970", tags: ["video", "creators", "tech"], related: ["youtube.com", "twitch.tv"] },
	{ host: "kick.com", url: "https://kick.com", title: "Kick", tagline: "Live streaming", category: "video", color: "#53fc18", tags: ["video", "streaming", "gaming"], related: ["twitch.tv", "youtube.com"] },
	{ host: "letterboxd.com", url: "https://letterboxd.com", title: "Letterboxd", tagline: "Track & discover films", category: "video", color: "#00e054", tags: ["film", "reviews", "culture", "video"], related: ["imdb.com", "vimeo.com", "rateyourmusic.com"], starter: true },
	{ host: "imdb.com", url: "https://www.imdb.com", title: "IMDb", tagline: "Movies, TV & ratings", category: "video", color: "#f5c518", tags: ["film", "tv", "reviews"], related: ["letterboxd.com", "wikipedia.org", "tvtropes.org"] },
	{ host: "ted.com", url: "https://www.ted.com", title: "TED", tagline: "Ideas & talks", category: "video", color: "#e62b1e", tags: ["video", "science", "learning", "essays"], related: ["youtube.com", "nebula.tv", "khanacademy.org"] },

	// Browser Games & Gaming
	{ host: "poki.com", url: "https://poki.com", title: "Poki", tagline: "Instant browser games", category: "games", color: "#009cff", tags: ["browser-games", "gaming", "arcade"], related: ["crazygames.com", "coolmathgames.com", "itch.io", "krunk.io"] },
	{ host: "crazygames.com", url: "https://www.crazygames.com", title: "CrazyGames", tagline: "Free browser arcade", category: "games", color: "#6842ff", tags: ["browser-games", "gaming", "arcade"], related: ["poki.com", "coolmathgames.com", "itch.io", "newgrounds.com"], starter: true },
	{ host: "itch.io", url: "https://itch.io", title: "itch.io", tagline: "Indie web & download games", category: "games", color: "#fa5c5c", tags: ["indie-games", "browser-games", "gaming", "gamedev"], related: ["newgrounds.com", "poki.com", "crazygames.com", "steamdb.info"], starter: true },
	{ host: "newgrounds.com", url: "https://www.newgrounds.com", title: "Newgrounds", tagline: "Flash, indie games & art", category: "games", color: "#fda238", tags: ["browser-games", "indie-games", "animation", "art"], related: ["itch.io", "poki.com", "crazygames.com"] },
	{ host: "coolmathgames.com", url: "https://www.coolmathgames.com", title: "Coolmath Games", tagline: "Logic & puzzle web games", category: "games", color: "#ffbf00", tags: ["browser-games", "puzzles", "arcade"], related: ["poki.com", "crazygames.com", "tetr.io", "lichess.org"] },
	{ host: "tetr.io", url: "https://tetr.io", title: "TETR.IO", tagline: "Competitive stacker puzzle", category: "games", color: "#a855f7", tags: ["browser-games", "puzzles", "competitive", "arcade"], related: ["lichess.org", "monkeytype.com", "krunk.io", "poki.com"], starter: true },
	{ host: "lichess.org", url: "https://lichess.org", title: "Lichess", tagline: "Free open-source chess", category: "games", color: "#ffffff", tags: ["chess", "puzzles", "competitive", "browser-games"], related: ["chess.com", "tetr.io", "geoguessr.com"] },
	{ host: "chess.com", url: "https://www.chess.com", title: "Chess.com", tagline: "Play & learn chess", category: "games", color: "#81b64c", tags: ["chess", "puzzles", "competitive"], related: ["lichess.org", "tetr.io"] },
	{ host: "geoguessr.com", url: "https://www.geoguessr.com", title: "GeoGuessr", tagline: "World geography game", category: "games", color: "#563b9a", tags: ["browser-games", "geography", "puzzles", "fun"], related: ["neal.fun", "lichess.org", "atlasobscura.com"] },
	{ host: "speedrun.com", url: "https://www.speedrun.com", title: "Speedrun.com", tagline: "Game leaderboards & runs", category: "games", color: "#199c77", tags: ["gaming", "competitive", "esports"], related: ["twitch.tv", "howlongtobeat.com", "steamdb.info"] },
	{ host: "howlongtobeat.com", url: "https://howlongtobeat.com", title: "HowLongToBeat", tagline: "Game lengths & backlogs", category: "games", color: "#287fc2", tags: ["gaming", "reviews", "database"], related: ["steamdb.info", "ign.com", "pcgamer.com", "letterboxd.com"] },
	{ host: "steamdb.info", url: "https://steamdb.info", title: "SteamDB", tagline: "PC game charts & prices", category: "games", color: "#1b2838", tags: ["gaming", "pc", "deals", "database"], related: ["howlongtobeat.com", "pcgamer.com", "itch.io", "pcpartpicker.com"] },
	{ host: "pcgamer.com", url: "https://www.pcgamer.com", title: "PC Gamer", tagline: "PC gaming news & guides", category: "games", color: "#dc2626", tags: ["gaming", "pc", "news", "reviews"], related: ["ign.com", "steamdb.info", "howlongtobeat.com"] },
	{ host: "ign.com", url: "https://www.ign.com", title: "IGN", tagline: "Games, movies & wikis", category: "games", color: "#bf1313", tags: ["gaming", "reviews", "news", "film"], related: ["pcgamer.com", "howlongtobeat.com", "fandom.com"] },
	{ host: "minecraft.wiki", url: "https://minecraft.wiki", title: "Minecraft Wiki", tagline: "Crafting, mobs & updates", category: "games", color: "#52a535", tags: ["gaming", "wiki", "sandbox"], related: ["fandom.com", "roblox.com", "wikipedia.org"] },
	{ host: "krunk.io", url: "https://krunk.io", title: "Krunker", tagline: "Fast-paced browser FPS", category: "games", color: "#ffd95c", tags: ["browser-games", "fps", "competitive"], related: ["poki.com", "crazygames.com", "tetr.io"] },
	{ host: "roblox.fracit.al", url: "https://roblox.fracit.al", title: "Roblox", tagline: "Browser Roblox portal & 51k-game archive", category: "games", color: "#12141a", tags: ["browser-games", "gaming", "sandbox", "arcade"], related: ["krunk.io", "poki.com", "crazygames.com", "itch.io"], starter: true },

	// Music & Audio
	{ host: "soundcloud.com", url: "https://soundcloud.com", title: "SoundCloud", tagline: "Independent tracks & mixes", category: "music", color: "#ff5500", tags: ["music", "audio", "discovery", "indie"], related: ["bandcamp.com", "mixcloud.com", "last.fm", "spotify.com"] },
	{ host: "bandcamp.com", url: "https://bandcamp.com", title: "Bandcamp", tagline: "Direct-from-artist music", category: "music", color: "#1da0c3", tags: ["music", "indie", "discovery", "audio"], related: ["soundcloud.com", "rateyourmusic.com", "discogs.com", "pitchfork.com"], starter: true },
	{ host: "last.fm", url: "https://www.last.fm", title: "Last.fm", tagline: "Listening stats & similar artists", category: "music", color: "#d51007", tags: ["music", "discovery", "stats"], related: ["rateyourmusic.com", "spotify.com", "soundcloud.com", "discogs.com"] },
	{ host: "genius.com", url: "https://genius.com", title: "Genius", tagline: "Lyrics & song meanings", category: "music", color: "#ffff64", tags: ["music", "lyrics", "culture"], related: ["spotify.com", "soundcloud.com", "last.fm", "pitchfork.com"] },
	{ host: "rateyourmusic.com", url: "https://rateyourmusic.com", title: "Rate Your Music", tagline: "Album charts & genres", category: "music", color: "#3b82f6", tags: ["music", "reviews", "discovery", "database"], related: ["last.fm", "bandcamp.com", "discogs.com", "letterboxd.com"] },
	{ host: "discogs.com", url: "https://www.discogs.com", title: "Discogs", tagline: "Vinyl & music database", category: "music", color: "#333333", tags: ["music", "database", "vinyl"], related: ["bandcamp.com", "rateyourmusic.com", "last.fm"] },
	{ host: "radio.garden", url: "https://radio.garden", title: "Radio Garden", tagline: "Live radio across the globe", category: "music", color: "#10b981", tags: ["music", "audio", "fun", "geography"], related: ["everynoise.com", "window-swap.com", "mixcloud.com", "bandcamp.com"], starter: true },
	{ host: "everynoise.com", url: "https://everynoise.com", title: "Every Noise at Once", tagline: "Interactive music genre map", category: "music", color: "#ec4899", tags: ["music", "discovery", "fun"], related: ["rateyourmusic.com", "last.fm", "radio.garden", "bandcamp.com"] },
	{ host: "mixcloud.com", url: "https://www.mixcloud.com", title: "Mixcloud", tagline: "DJ sets & radio shows", category: "music", color: "#5000ff", tags: ["music", "audio", "radio"], related: ["soundcloud.com", "radio.garden", "bandcamp.com"] },
	{ host: "pitchfork.com", url: "https://pitchfork.com", title: "Pitchfork", tagline: "Music reviews & features", category: "music", color: "#ef4444", tags: ["music", "reviews", "news"], related: ["rateyourmusic.com", "bandcamp.com", "genius.com"] },

	// Coding & Developer Tools
	{ host: "github.com", url: "https://github.com", title: "GitHub", tagline: "Open-source code & projects", category: "dev", color: "#24292f", tags: ["code", "open-source", "dev", "tech"], related: ["gitlab.com", "stackoverflow.com", "developer.mozilla.org", "news.ycombinator.com"] },
	{ host: "developer.mozilla.org", url: "https://developer.mozilla.org", title: "MDN Web Docs", tagline: "Web APIs, HTML, CSS & JS", category: "dev", color: "#1b1b1b", tags: ["code", "webdev", "docs", "dev"], related: ["github.com", "codepen.io", "caniuse.com", "stackoverflow.com"] },
	{ host: "codepen.io", url: "https://codepen.io", title: "CodePen", tagline: "Front-end experiments & demos", category: "dev", color: "#1e1f26", tags: ["code", "webdev", "design", "dev"], related: ["developer.mozilla.org", "codesandbox.io", "github.com", "awwwards.com"] },
	{ host: "stackoverflow.com", url: "https://stackoverflow.com", title: "Stack Overflow", tagline: "Developer Q&A", category: "dev", color: "#f48024", tags: ["code", "dev", "docs"], related: ["github.com", "developer.mozilla.org", "dev.to", "regex101.com"] },
	{ host: "news.ycombinator.com", url: "https://news.ycombinator.com", title: "Hacker News", tagline: "Tech & startup discussions", category: "dev", color: "#ff6600", tags: ["tech", "code", "news", "community"], related: ["github.com", "lobste.rs", "arstechnica.com", "reddit.com"] },
	{ host: "lobste.rs", url: "https://lobste.rs", title: "Lobsters", tagline: "Computing & engineering links", category: "dev", color: "#ac130d", tags: ["code", "tech", "community"], related: ["news.ycombinator.com", "github.com", "dev.to"] },
	{ host: "dev.to", url: "https://dev.to", title: "DEV Community", tagline: "Programming posts & guides", category: "dev", color: "#0a0a0a", tags: ["code", "dev", "webdev", "community"], related: ["github.com", "stackoverflow.com", "roadmap.sh", "codepen.io"] },
	{ host: "roadmap.sh", url: "https://roadmap.sh", title: "roadmap.sh", tagline: "Developer learning paths", category: "dev", color: "#6366f1", tags: ["code", "learning", "dev"], related: ["developer.mozilla.org", "github.com", "leetcode.com", "dev.to"] },
	{ host: "caniuse.com", url: "https://caniuse.com", title: "Can I Use", tagline: "Browser feature support", category: "dev", color: "#db5600", tags: ["webdev", "code", "docs"], related: ["developer.mozilla.org", "codepen.io", "github.com"] },
	{ host: "regex101.com", url: "https://regex101.com", title: "regex101", tagline: "Interactive regex tester", category: "dev", color: "#2c5a8f", tags: ["code", "dev", "tools"], related: ["stackoverflow.com", "developer.mozilla.org", "github.com"] },
	{ host: "replit.com", url: "https://replit.com", title: "Replit", tagline: "Code & run in the browser", category: "dev", color: "#f26207", tags: ["code", "dev", "webdev", "tools"], related: ["codepen.io", "codesandbox.io", "github.com"] },
	{ host: "codesandbox.io", url: "https://codesandbox.io", title: "CodeSandbox", tagline: "Cloud web dev sandboxes", category: "dev", color: "#151515", tags: ["code", "webdev", "dev"], related: ["codepen.io", "replit.com", "github.com"] },
	{ host: "leetcode.com", url: "https://leetcode.com", title: "LeetCode", tagline: "Coding puzzles & practice", category: "dev", color: "#ffa116", tags: ["code", "puzzles", "learning"], related: ["roadmap.sh", "github.com", "stackoverflow.com"] },
	{ host: "gitlab.com", url: "https://gitlab.com", title: "GitLab", tagline: "Git repositories & DevOps", category: "dev", color: "#fc6d26", tags: ["code", "open-source", "dev"], related: ["github.com", "lobste.rs"] },

	// Design & Creative
	{ host: "figma.com", url: "https://www.figma.com", title: "Figma", tagline: "UI design & prototyping", category: "design", color: "#a259ff", tags: ["design", "ui", "tools", "creative"], related: ["dribbble.com", "excalidraw.com", "coolors.co", "fontshare.com"] },
	{ host: "dribbble.com", url: "https://dribbble.com", title: "Dribbble", tagline: "UI & visual design shots", category: "design", color: "#ea4c89", tags: ["design", "ui", "inspiration", "art"], related: ["behance.net", "figma.com", "awwwards.com", "pinterest.com"] },
	{ host: "behance.net", url: "https://www.behance.net", title: "Behance", tagline: "Creative portfolios", category: "design", color: "#1769ff", tags: ["design", "art", "inspiration", "creative"], related: ["dribbble.com", "awwwards.com", "vimeo.com", "figma.com"] },
	{ host: "awwwards.com", url: "https://www.awwwards.com", title: "Awwwards", tagline: "Web design inspiration", category: "design", color: "#222222", tags: ["design", "webdev", "ui", "inspiration"], related: ["dribbble.com", "codepen.io", "behance.net", "fontshare.com"] },
	{ host: "coolors.co", url: "https://coolors.co", title: "Coolors", tagline: "Color palette generator", category: "design", color: "#0066ff", tags: ["design", "tools", "ui", "creative"], related: ["figma.com", "fontshare.com", "dribbble.com", "unsplash.com"] },
	{ host: "unsplash.com", url: "https://unsplash.com", title: "Unsplash", tagline: "Free high-res photography", category: "design", color: "#111111", tags: ["design", "photography", "creative", "art"], related: ["pexels.com", "behance.net", "pinterest.com", "coolors.co"] },
	{ host: "pexels.com", url: "https://www.pexels.com", title: "Pexels", tagline: "Free stock photos & video", category: "design", color: "#05a081", tags: ["design", "photography", "video"], related: ["unsplash.com", "canva.com", "photopea.com"] },
	{ host: "excalidraw.com", url: "https://excalidraw.com", title: "Excalidraw", tagline: "Hand-drawn diagram board", category: "design", color: "#6965db", tags: ["design", "tools", "productivity", "creative"], related: ["tldraw.com", "figma.com", "notion.so"], starter: true },
	{ host: "photopea.com", url: "https://www.photopea.com", title: "Photopea", tagline: "Browser photo editor", category: "design", color: "#18a497", tags: ["design", "tools", "photography", "creative"], related: ["figma.com", "canva.com", "unsplash.com"] },
	{ host: "fontshare.com", url: "https://www.fontshare.com", title: "Fontshare", tagline: "Free quality fonts", category: "design", color: "#ff5c35", tags: ["design", "ui", "webdev", "tools"], related: ["figma.com", "coolors.co", "awwwards.com"] },

	// Knowledge, Study & Reading
	{ host: "wikipedia.org", url: "https://en.wikipedia.org", title: "Wikipedia", tagline: "The free encyclopedia", category: "knowledge", color: "#636466", tags: ["wiki", "knowledge", "reading", "learning"], related: ["archive.org", "britannica.com", "atlasobscura.com", "wikihow.com"], starter: true },
	{ host: "archive.org", url: "https://archive.org", title: "Internet Archive", tagline: "Wayback Machine, books & media", category: "knowledge", color: "#428bca", tags: ["knowledge", "history", "reading", "retro"], related: ["wikipedia.org", "gutenberg.org", "neocities.org"], starter: true },
	{ host: "wolframalpha.com", url: "https://www.wolframalpha.com", title: "Wolfram|Alpha", tagline: "Computational answers & math", category: "knowledge", color: "#dd1100", tags: ["math", "science", "learning", "tools"], related: ["desmos.com", "khanacademy.org", "wikipedia.org"] },
	{ host: "desmos.com", url: "https://www.desmos.com", title: "Desmos", tagline: "Graphing calculator & math", category: "knowledge", color: "#117a65", tags: ["math", "learning", "tools"], related: ["wolframalpha.com", "khanacademy.org"] },
	{ host: "khanacademy.org", url: "https://www.khanacademy.org", title: "Khan Academy", tagline: "Free courses & practice", category: "knowledge", color: "#14bf96", tags: ["learning", "math", "science"], related: ["desmos.com", "wolframalpha.com", "ted.com", "wikipedia.org"] },
	{ host: "wikihow.com", url: "https://www.wikihow.com", title: "wikiHow", tagline: "Step-by-step how-to guides", category: "knowledge", color: "#93b874", tags: ["knowledge", "guides", "wiki"], related: ["wikipedia.org", "quora.com"] },
	{ host: "gutenberg.org", url: "https://www.gutenberg.org", title: "Project Gutenberg", tagline: "Free public-domain ebooks", category: "knowledge", color: "#b91c1c", tags: ["reading", "books", "knowledge"], related: ["archive.org", "goodreads.com", "wikipedia.org"] },
	{ host: "goodreads.com", url: "https://www.goodreads.com", title: "Goodreads", tagline: "Book reviews & shelves", category: "knowledge", color: "#553b08", tags: ["reading", "books", "reviews"], related: ["gutenberg.org", "letterboxd.com", "substack.com"] },
	{ host: "substack.com", url: "https://substack.com", title: "Substack", tagline: "Independent newsletters", category: "knowledge", color: "#ff6719", tags: ["reading", "essays", "news", "culture"], related: ["medium.com", "pudding.cool", "theverge.com"] },

	// News & Tech
	{ host: "theverge.com", url: "https://www.theverge.com", title: "The Verge", tagline: "Tech, science & culture", category: "news", color: "#e1127a", tags: ["tech", "news", "reviews", "culture"], related: ["arstechnica.com", "wired.com", "engadget.com", "404media.co"] },
	{ host: "arstechnica.com", url: "https://arstechnica.com", title: "Ars Technica", tagline: "Deep-dive tech & science", category: "news", color: "#ff4e00", tags: ["tech", "science", "news"], related: ["theverge.com", "wired.com", "news.ycombinator.com", "404media.co"] },
	{ host: "wired.com", url: "https://www.wired.com", title: "WIRED", tagline: "Tech, ideas & culture", category: "news", color: "#111111", tags: ["tech", "science", "culture", "news"], related: ["theverge.com", "arstechnica.com", "pudding.cool"] },
	{ host: "404media.co", url: "https://www.404media.co", title: "404 Media", tagline: "Independent tech journalism", category: "news", color: "#00c853", tags: ["tech", "news", "internet"], related: ["arstechnica.com", "theverge.com", "news.ycombinator.com"] },
	{ host: "npr.org", url: "https://www.npr.org", title: "NPR", tagline: "News, audio & culture", category: "news", color: "#2c639b", tags: ["news", "audio", "culture"], related: ["apnews.com", "reuters.com", "bbc.com"] },
	{ host: "apnews.com", url: "https://apnews.com", title: "AP News", tagline: "World & breaking news", category: "news", color: "#ff322e", tags: ["news"], related: ["reuters.com", "npr.org", "bbc.com"] },

	// Anime, Manga & Pop Culture
	{ host: "anilist.co", url: "https://anilist.co", title: "AniList", tagline: "Track anime & manga", category: "anime", color: "#02a9ff", tags: ["anime", "manga", "database", "reviews"], related: ["myanimelist.net", "mangadex.org", "crunchyroll.com", "letterboxd.com"] },
	{ host: "myanimelist.net", url: "https://myanimelist.net", title: "MyAnimeList", tagline: "Anime & manga rankings", category: "anime", color: "#2e51a2", tags: ["anime", "manga", "database"], related: ["anilist.co", "mangadex.org", "crunchyroll.com"] },
	{ host: "mangadex.org", url: "https://mangadex.org", title: "MangaDex", tagline: "Read manga online", category: "anime", color: "#ff6740", tags: ["manga", "anime", "reading"], related: ["anilist.co", "myanimelist.net", "webtoons.com"] },
	{ host: "webtoons.com", url: "https://www.webtoons.com", title: "WEBTOON", tagline: "Digital comics & series", category: "anime", color: "#00d564", tags: ["manga", "comics", "reading", "art"], related: ["mangadex.org", "anilist.co", "newgrounds.com"] },
	{ host: "tvtropes.org", url: "https://tvtropes.org", title: "TV Tropes", tagline: "Storytelling & media rabbit hole", category: "anime", color: "#2563eb", tags: ["culture", "wiki", "film", "anime", "gaming"], related: ["wikipedia.org", "fandom.com", "knowyourmeme.com", "imdb.com"] },
	{ host: "knowyourmeme.com", url: "https://knowyourmeme.com", title: "Know Your Meme", tagline: "Internet culture encyclopedia", category: "anime", color: "#12133e", tags: ["internet", "culture", "wiki"], related: ["reddit.com", "tvtropes.org", "tumblr.com"] },

	// Social & Indie Web
	{ host: "reddit.com", url: "https://www.reddit.com", title: "Reddit", tagline: "Topic communities", category: "social", color: "#ff4500", tags: ["community", "internet", "news", "culture"], related: ["news.ycombinator.com", "lemmy.world", "bsky.app", "tvtropes.org"] },
	{ host: "bsky.app", url: "https://bsky.app", title: "Bluesky", tagline: "Open social feeds", category: "social", color: "#1185fe", tags: ["social", "community", "internet"], related: ["reddit.com", "tumblr.com", "neocities.org"] },
	{ host: "tumblr.com", url: "https://www.tumblr.com", title: "Tumblr", tagline: "Art, fandoms & microblogs", category: "social", color: "#001935", tags: ["social", "art", "culture", "fandom"], related: ["pinterest.com", "bsky.app", "neocities.org", "spacehey.com"] },
	{ host: "pinterest.com", url: "https://www.pinterest.com", title: "Pinterest", tagline: "Visual moodboards & ideas", category: "social", color: "#e60023", tags: ["inspiration", "art", "design", "social"], related: ["dribbble.com", "tumblr.com", "unsplash.com", "behance.net"] },
	{ host: "neocities.org", url: "https://neocities.org", title: "Neocities", tagline: "Creative indie websites", category: "social", color: "#e85d04", tags: ["internet", "retro", "webdev", "creative"], related: ["spacehey.com", "archive.org", "tumblr.com", "codepen.io"] },
	{ host: "lemmy.world", url: "https://lemmy.world", title: "Lemmy", tagline: "Federated link communities", category: "social", color: "#00bc8c", tags: ["community", "open-source", "internet"], related: ["reddit.com", "news.ycombinator.com", "bsky.app"] },

	// AI & Productivity
	{ host: "perplexity.ai", url: "https://www.perplexity.ai", title: "Perplexity", tagline: "AI answer engine with sources", category: "tools", color: "#20808d", tags: ["ai", "tools", "knowledge", "search"], related: ["chatgpt.com", "claude.ai", "wikipedia.org", "wolframalpha.com"] },
	{ host: "claude.ai", url: "https://claude.ai", title: "Claude", tagline: "AI writing & coding assistant", category: "tools", color: "#d97757", tags: ["ai", "tools", "code", "productivity"], related: ["chatgpt.com", "perplexity.ai", "huggingface.co"] },
	{ host: "huggingface.co", url: "https://huggingface.co", title: "Hugging Face", tagline: "Open AI models & demos", category: "tools", color: "#ffd21e", tags: ["ai", "code", "open-source", "tech"], related: ["github.com", "claude.ai", "chatgpt.com", "perplexity.ai"] },
	{ host: "tldraw.com", url: "https://www.tldraw.com", title: "tldraw", tagline: "Infinite canvas whiteboard", category: "tools", color: "#2f80ed", tags: ["tools", "design", "productivity"], related: ["excalidraw.com", "figma.com", "notion.so"] },
	{ host: "monkeytype.com", url: "https://monkeytype.com", title: "Monkeytype", tagline: "Minimalist typing test", category: "tools", color: "#e2b714", tags: ["tools", "puzzles", "competitive", "fun"], related: ["tetr.io", "lichess.org", "neal.fun"], starter: true },

	// Sports & Esports
	{ host: "espn.com", url: "https://www.espn.com", title: "ESPN", tagline: "Live scores & sports news", category: "sports", color: "#d00000", tags: ["sports", "news"], related: ["flashscore.com", "nba.com", "nfl.com"] },
	{ host: "flashscore.com", url: "https://www.flashscore.com", title: "Flashscore", tagline: "Real-time sports scores", category: "sports", color: "#ff0046", tags: ["sports", "stats"], related: ["espn.com", "transfermarkt.com", "nba.com"] },
	{ host: "liquipedia.net", url: "https://liquipedia.net", title: "Liquipedia", tagline: "Esports brackets & wikis", category: "sports", color: "#0b2e59", tags: ["esports", "gaming", "wiki", "competitive"], related: ["vlr.gg", "hltv.org", "twitch.tv", "speedrun.com"] },
	{ host: "vlr.gg", url: "https://www.vlr.gg", title: "VLR.gg", tagline: "VALORANT esports & stats", category: "sports", color: "#fa4454", tags: ["esports", "fps", "competitive"], related: ["liquipedia.net", "hltv.org", "twitch.tv"] },

	// Fun Web & Curiosity
	{ host: "neal.fun", url: "https://neal.fun", title: "Neal.fun", tagline: "Interactive web toys & games", category: "fun", color: "#22c55e", tags: ["fun", "browser-games", "interactive", "creative"], related: ["pudding.cool", "radio.garden", "geoguessr.com", "window-swap.com"], starter: true },
	{ host: "pudding.cool", url: "https://pudding.cool", title: "The Pudding", tagline: "Visual essays & data stories", category: "fun", color: "#6366f1", tags: ["essays", "culture", "music", "design", "fun"], related: ["neal.fun", "atlasobscura.com", "wired.com", "substack.com"] },
	{ host: "atlasobscura.com", url: "https://www.atlasobscura.com", title: "Atlas Obscura", tagline: "Unusual places & wonders", category: "fun", color: "#0ea5e9", tags: ["geography", "knowledge", "reading", "fun"], related: ["wikipedia.org", "geoguessr.com", "pudding.cool", "window-swap.com"] },
	{ host: "window-swap.com", url: "https://www.window-swap.com", title: "WindowSwap", tagline: "Views from windows worldwide", category: "fun", color: "#f97316", tags: ["fun", "geography", "chill"], related: ["radio.garden", "neal.fun", "atlasobscura.com"] },
	{ host: "flightradar24.com", url: "https://www.flightradar24.com", title: "Flightradar24", tagline: "Live global flight tracker", category: "fun", color: "#f59e0b", tags: ["geography", "interactive", "fun"], related: ["earth.nullschool.net", "radio.garden", "geoguessr.com"] },

	// Hardware & Deals
	{ host: "pcpartpicker.com", url: "https://pcpartpicker.com", title: "PCPartPicker", tagline: "PC builds & part prices", category: "shopping", color: "#2b6cb0", tags: ["pc", "hardware", "deals", "gaming"], related: ["steamdb.info", "slickdeals.net", "arstechnica.com"] },
	{ host: "slickdeals.net", url: "https://slickdeals.net", title: "Slickdeals", tagline: "Community-voted deals", category: "shopping", color: "#0072bc", tags: ["deals", "shopping"], related: ["camelcamelcamel.com", "pcpartpicker.com", "amazon.com"] },
	{ host: "camelcamelcamel.com", url: "https://camelcamelcamel.com", title: "camelcamelcamel", tagline: "Amazon price history tracker", category: "shopping", color: "#16a34a", tags: ["deals", "shopping", "tools"], related: ["slickdeals.net", "amazon.com", "pcpartpicker.com"] },
];

/** Extra hostname → tags for popular sites that aren't in the recommendation output list themselves. */
const EXTRA_HOST_SIGNALS: Record<string, { label: string; tags: readonly string[]; peers?: readonly string[] }> = {
	"google.com": { label: "Google", tags: ["search"] },
	"duckduckgo.com": { label: "DuckDuckGo", tags: ["search"] },
	"roblox.com": { label: "Roblox", tags: ["gaming", "browser-games", "sandbox"], peers: ["itch.io", "poki.com", "crazygames.com", "minecraft.wiki"] },
	"spotify.com": { label: "Spotify", tags: ["music", "audio", "discovery"], peers: ["last.fm", "bandcamp.com", "rateyourmusic.com", "genius.com", "everynoise.com"] },
	"open.spotify.com": { label: "Spotify", tags: ["music", "audio", "discovery"], peers: ["last.fm", "bandcamp.com", "rateyourmusic.com", "genius.com", "everynoise.com"] },
	"music.apple.com": { label: "Apple Music", tags: ["music", "audio"], peers: ["last.fm", "rateyourmusic.com", "genius.com", "pitchfork.com"] },
	"discord.com": { label: "Discord", tags: ["community", "gaming", "social"], peers: ["twitch.tv", "reddit.com", "bsky.app"] },
	"x.com": { label: "X", tags: ["social", "news", "internet"], peers: ["bsky.app", "reddit.com", "tumblr.com"] },
	"twitter.com": { label: "Twitter", tags: ["social", "news", "internet"], peers: ["bsky.app", "reddit.com", "tumblr.com"] },
	"instagram.com": { label: "Instagram", tags: ["social", "photography", "art"], peers: ["pinterest.com", "unsplash.com", "tumblr.com", "behance.net"] },
	"tiktok.com": { label: "TikTok", tags: ["video", "creators", "culture"], peers: ["youtube.com", "twitch.tv", "knowyourmeme.com"] },
	"netflix.com": { label: "Netflix", tags: ["film", "tv", "video"], peers: ["letterboxd.com", "imdb.com", "tvtropes.org"] },
	"crunchyroll.com": { label: "Crunchyroll", tags: ["anime", "video"], peers: ["anilist.co", "myanimelist.net", "mangadex.org", "webtoons.com"] },
	"chatgpt.com": { label: "ChatGPT", tags: ["ai", "tools", "productivity"], peers: ["claude.ai", "perplexity.ai", "huggingface.co"] },
	"amazon.com": { label: "Amazon", tags: ["shopping", "deals"], peers: ["camelcamelcamel.com", "slickdeals.net", "pcpartpicker.com"] },
	"steampowered.com": { label: "Steam", tags: ["gaming", "pc"], peers: ["steamdb.info", "howlongtobeat.com", "itch.io", "pcgamer.com"] },
	"store.steampowered.com": { label: "Steam", tags: ["gaming", "pc"], peers: ["steamdb.info", "howlongtobeat.com", "itch.io", "pcgamer.com"] },
	"fandom.com": { label: "Fandom", tags: ["wiki", "gaming", "anime", "culture"], peers: ["tvtropes.org", "minecraft.wiki", "wikipedia.org"] },
	"canva.com": { label: "Canva", tags: ["design", "creative", "tools"], peers: ["figma.com", "coolors.co", "unsplash.com", "photopea.com"] },
	"notion.so": { label: "Notion", tags: ["productivity", "tools"], peers: ["excalidraw.com", "tldraw.com", "claude.ai"] },
	"nba.com": { label: "NBA", tags: ["sports"], peers: ["espn.com", "flashscore.com"] },
	"nfl.com": { label: "NFL", tags: ["sports"], peers: ["espn.com", "flashscore.com"] },
	"hltv.org": { label: "HLTV", tags: ["esports", "fps", "competitive"], peers: ["liquipedia.net", "vlr.gg", "twitch.tv"] },
};

/** Keyword signals extracted from any visited title, hostname, or search query. */
const KEYWORD_TAGS: readonly [RegExp, readonly string[]][] = [
	[/\b(game|games|gaming|play|arcade|fps|rpg|minecraft|roblox|fortnite|valorant|steam|zelda|mario)\b/i, ["gaming", "browser-games"]],
	[/\b(indie|godot|unity|gamedev|pixel art|flash)\b/i, ["indie-games", "gamedev"]],
	[/\b(chess|puzzle|sudoku|wordle|tetris|typing)\b/i, ["puzzles", "browser-games"]],
	[/\b(music|song|album|lyrics|spotify|band|playlist|beats|vinyl|lofi|lo-fi|radio)\b/i, ["music", "discovery"]],
	[/\b(anime|manga|manhwa|webtoon|episode|crunchyroll|shonen|isekai)\b/i, ["anime", "manga"]],
	[/\b(code|coding|programming|javascript|typescript|python|rust|react|css|html|git|api|linux|dev)\b/i, ["code", "webdev", "dev"]],
	[/\b(design|figma|palette|font|ui|ux|illustration|photoshop|wallpaper|photo)\b/i, ["design", "creative"]],
	[/\b(math|algebra|calculus|physics|chemistry|homework|study|essay|history|wiki|science)\b/i, ["learning", "knowledge", "math"]],
	[/\b(movie|film|cinema|trailer|series|show|episode|review)\b/i, ["film", "reviews"]],
	[/\b(video|stream|vlog|podcast|channel)\b/i, ["video", "creators"]],
	[/\b(news|tech|ai|chatgpt|llm|gpu|pc build|hardware)\b/i, ["tech", "ai", "news"]],
	[/\b(nba|nfl|soccer|football|esports|score|match|tournament)\b/i, ["sports", "esports"]],
	[/\b(deal|price|cheap|coupon|shop|buy)\b/i, ["deals", "shopping"]],
];

const CATALOG_BY_HOST = new Map<string, CatalogSite>(CATALOG.map(s => [s.host, s]));

const normalizeHost = (raw: string): string => {
	const h = hostOf(raw)
		.toLowerCase()
		.replace(/^www\./, "");
	return h;
};

/** Matches subdomains like `en.wikipedia.org` → `wikipedia.org` or `old.reddit.com` → `reddit.com`. */
const matchCatalogHost = (host: string): string | null => {
	if (CATALOG_BY_HOST.has(host) || EXTRA_HOST_SIGNALS[host]) return host;
	const parts = host.split(".");
	for (let i = 1; i < parts.length - 1; i++) {
		const suffix = parts.slice(i).join(".");
		if (CATALOG_BY_HOST.has(suffix) || EXTRA_HOST_SIGNALS[suffix]) return suffix;
	}
	return null;
};

const daySeed = (now: number) => Math.floor(now / 86_400_000);

const seededJitter = (text: string, seed: number): number => {
	let h = seed >>> 0;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 2654435761);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

export interface RecommendInput {
	visits: readonly HistoryVisit[];
	pinned?: readonly QuickLink[];
	openUrls?: Iterable<string>;
	searches?: readonly SearchHistoryEntry[];
	limit?: number;
	now?: number;
}

/**
 * Recommends similar sites the user hasn't visited yet based on browsing history,
 * pinned quick links, and search queries. Falls back to curated starter picks on cold start.
 */
export function recommendSites({ visits, pinned = [], openUrls = [], searches = [], limit = 12, now = Date.now() }: RecommendInput): RecommendedSite[] {
	const excludedHosts = new Set<string>();
	for (const u of openUrls) {
		const h = normalizeHost(u);
		if (h) {
			excludedHosts.add(h);
			const matched = matchCatalogHost(h);
			if (matched) excludedHosts.add(matched);
		}
	}
	for (const l of pinned) {
		if (!/^https?:\/\//i.test(l.href)) continue;
		const h = normalizeHost(l.href);
		excludedHosts.add(h);
		const matched = matchCatalogHost(h);
		if (matched) excludedHosts.add(matched);
	}

	// Accumulate interest signals: direct peer boosts, tag weights, and best seed label per host/tag.
	const peerScores = new Map<string, { score: number; seedLabel: string; seedWeight: number }>();
	const tagScores = new Map<string, { score: number; seedLabel?: string; seedWeight: number }>();

	const bumpPeer = (peerHost: string, weight: number, seedLabel: string) => {
		const cur = peerScores.get(peerHost);
		if (!cur) peerScores.set(peerHost, { score: weight, seedLabel, seedWeight: weight });
		else {
			cur.score += weight;
			if (weight > cur.seedWeight) {
				cur.seedLabel = seedLabel;
				cur.seedWeight = weight;
			}
		}
	};

	const bumpTag = (tag: string, weight: number, seedLabel?: string) => {
		const cur = tagScores.get(tag);
		if (!cur) tagScores.set(tag, { score: weight, seedLabel, seedWeight: seedLabel ? weight : 0 });
		else {
			cur.score += weight;
			if (seedLabel && weight > cur.seedWeight) {
				cur.seedLabel = seedLabel;
				cur.seedWeight = weight;
			}
		}
	};

	const applyHostSignal = (rawUrl: string, rawTitle: string, weight: number) => {
		const h = normalizeHost(rawUrl);
		if (!h) return;
		excludedHosts.add(h);
		const matched = matchCatalogHost(h);
		if (matched) excludedHosts.add(matched);

		const cat = matched ? CATALOG_BY_HOST.get(matched) : undefined;
		const extra = matched ? EXTRA_HOST_SIGNALS[matched] : undefined;
		const seedLabel = cat?.title ?? extra?.label ?? undefined;

		if (cat) {
			for (const t of cat.tags) bumpTag(t, weight, seedLabel);
			for (const p of cat.related ?? []) bumpPeer(p, weight * 2.4, cat.title);
		} else if (extra) {
			for (const t of extra.tags) bumpTag(t, weight, seedLabel);
			for (const p of extra.peers ?? []) bumpPeer(p, weight * 2.4, extra.label);
		}

		// Also inspect hostname + title words so uncataloged sites still inform recommendations.
		const hay = `${h.replace(/[.-]/g, " ")} ${rawTitle}`;
		for (const [re, tags] of KEYWORD_TAGS) {
			if (re.test(hay)) {
				for (const t of tags) bumpTag(t, weight * 0.65, seedLabel);
			}
		}
	};

	// Aggregate visits per matched host so one busy day doesn't drown out everything else.
	const hostWeights = new Map<string, { url: string; title: string; weight: number }>();
	for (const v of visits) {
		if (!/^https?:\/\//i.test(v.url)) continue;
		const h = normalizeHost(v.url);
		const key = matchCatalogHost(h) ?? h;
		const w = recencyWeight(Math.max(0, now - v.at));
		const cur = hostWeights.get(key);
		if (!cur) hostWeights.set(key, { url: v.url, title: v.title, weight: w });
		else cur.weight = Math.min(8, cur.weight + w * 0.55);
	}
	for (const { url, title, weight } of hostWeights.values()) {
		applyHostSignal(url, title, weight);
	}

	// Pinned quick links act as weaker background interest hints (so users with light history still get personalized picks).
	for (const link of pinned) {
		if (!/^https?:\/\//i.test(link.href)) continue;
		applyHostSignal(link.href, link.title, 0.75);
	}

	// Local search queries boost matching topics.
	for (const s of searches.slice(0, 25)) {
		const w = Math.min(3, s.count) * (0.4 + recencyWeight(Math.max(0, now - s.lastAt))) * 0.5;
		for (const [re, tags] of KEYWORD_TAGS) {
			if (re.test(s.query)) {
				for (const t of tags) bumpTag(t, w);
			}
		}
	}

	const seed = daySeed(now);
	const hasSignals = peerScores.size > 0 || tagScores.size > 0;

	const scored: { site: CatalogSite; score: number; because?: string }[] = [];
	for (const site of CATALOG) {
		if (excludedHosts.has(site.host)) continue;

		let score = 0;
		let because: string | undefined;

		const peer = peerScores.get(site.host);
		if (peer) {
			score += peer.score;
			because = peer.seedLabel;
		}

		let bestTagWeight = 0;
		for (const t of site.tags) {
			const ts = tagScores.get(t);
			if (!ts) continue;
			score += ts.score * 0.7;
			if (!because && ts.seedLabel && ts.seedWeight > bestTagWeight) {
				bestTagWeight = ts.seedWeight;
				because = ts.seedLabel;
			}
		}

		if (score > 0) {
			// Tiny daily jitter keeps ordering fresh across days without breaking strong matches.
			score += seededJitter(site.host, seed) * 0.35;
			scored.push({ site, score, because });
		}
	}

	scored.sort((a, b) => b.score - a.score);

	// Cap per category to keep the shelf varied unless there aren't enough candidates.
	const picked: RecommendedSite[] = [];
	const pickedHosts = new Set<string>();
	const perCategory = new Map<string, number>();

	const tryAdd = (site: CatalogSite, because?: string, maxPerCat = 3) => {
		if (pickedHosts.has(site.host) || excludedHosts.has(site.host)) return false;
		const count = perCategory.get(site.category) ?? 0;
		if (count >= maxPerCat) return false;
		pickedHosts.add(site.host);
		perCategory.set(site.category, count + 1);
		picked.push({ host: site.host, url: site.url, title: site.title, tagline: site.tagline, color: site.color, because });
		return true;
	};

	for (const item of scored) {
		if (picked.length >= limit) break;
		tryAdd(item.site, item.because, 3);
	}

	// Second pass without category cap if user has narrow interests and we still have strong matches.
	if (picked.length < limit) {
		for (const item of scored) {
			if (picked.length >= limit) break;
			tryAdd(item.site, item.because, 99);
		}
	}

	// Cold-start or sparse history: pad with daily-shuffled starter discoveries.
	if (picked.length < Math.min(limit, hasSignals ? 6 : 10)) {
		const starters = CATALOG.filter(s => s.starter && !excludedHosts.has(s.host) && !pickedHosts.has(s.host)).sort((a, b) => seededJitter(b.host, seed) - seededJitter(a.host, seed));
		for (const site of starters) {
			if (picked.length >= Math.min(limit, hasSignals ? 6 : 10)) break;
			tryAdd(site, undefined, 2);
		}
	}

	return picked.slice(0, limit);
}

/** Brand color hint for a known host, or a deterministic tasteful hue from the hostname. */
export function brandColorForHost(host: string): string {
	const clean = host.toLowerCase().replace(/^www\./, "");
	const matched = matchCatalogHost(clean);
	if (matched) {
		const cat = CATALOG_BY_HOST.get(matched);
		if (cat) return cat.color;
	}
	const PALETTE = ["#3b82f6", "#8b5cf6", "#ec4899", "#f43f5e", "#f97316", "#eab308", "#10b981", "#06b6d4", "#6366f1"];
	let hash = 0;
	for (let i = 0; i < clean.length; i++) hash = (hash * 31 + clean.charCodeAt(i)) | 0;
	return PALETTE[Math.abs(hash) % PALETTE.length];
}
