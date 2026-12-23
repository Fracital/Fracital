export interface LyricWord {
	/** Start time in seconds. */
	time: number;
	/** End time in seconds when explicitly known (from trailing tag or provider duration). */
	end?: number;
	/** Word or syllable text (preserves trailing whitespace so syllables within a word join seamlessly). */
	text: string;
	/** True for background vocals (e.g., Apple Music / TTML). */
	background?: boolean;
}

export interface LyricLine {
	/** Start time in seconds, or null for unsynced lyrics. */
	time: number | null;
	/** End time in seconds when known (from trailing ELRC tag or provider duration). */
	end?: number;
	text: string;
	/** Word or syllable timestamps for karaoke-style sync, when available. */
	words?: LyricWord[];
	/** Set when blank lines in the source separate this line from the previous one (a verse/section break). */
	breakBefore?: boolean;
}

export interface ParsedLyrics {
	synced: boolean;
	/** True when at least one line carries word- or syllable-level timing. */
	wordSynced?: boolean;
	lines: LyricLine[];
}

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const META_TAG = /^\[([a-zA-Z#]+):(.*)\]$/;
const WORD_TAG = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;
const WORD_TAG_CAPTURE = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;

const toSeconds = (min: string, sec: string, frac?: string) => {
	const fraction = frac ? Number(frac) / 10 ** frac.length : 0;
	return Number(min) * 60 + Number(sec) + fraction;
};

/** Parses inline Enhanced LRC `<mm:ss.xx>` tags from a single-timestamp line body. */
const parseWordTags = (body: string, lineTime: number): { words: LyricWord[]; end?: number } | null => {
	WORD_TAG_CAPTURE.lastIndex = 0;
	const tags: { index: number; endIndex: number; time: number }[] = [];
	let match: RegExpExecArray | null;
	while ((match = WORD_TAG_CAPTURE.exec(body)) !== null) {
		tags.push({ index: match.index, endIndex: WORD_TAG_CAPTURE.lastIndex, time: toSeconds(match[1], match[2], match[3]) });
	}
	if (tags.length === 0) return null;

	const rawWords: LyricWord[] = [];
	const leading = body
		.slice(0, tags[0].index)
		.replace(/[ \t]+/g, " ")
		.replace(/^ /, "");
	if (leading.trim()) {
		rawWords.push({ time: lineTime, text: leading });
	}

	let lineEnd: number | undefined;
	for (let i = 0; i < tags.length; i++) {
		const tag = tags[i];
		const nextStart = i + 1 < tags.length ? tags[i + 1].index : body.length;
		const segment = body.slice(tag.endIndex, nextStart).replace(/[ \t]+/g, " ");
		const isLast = i === tags.length - 1;
		if (!segment.trim()) {
			if (isLast && rawWords.length > 0) {
				rawWords[rawWords.length - 1].end = tag.time;
				lineEnd = tag.time;
			}
			continue;
		}
		const normalized = rawWords.length === 0 ? segment.replace(/^ /, "") : segment;
		rawWords.push({ time: tag.time, text: isLast ? normalized.replace(/ +$/, "") : normalized });
	}

	if (rawWords.length === 0) return null;
	for (let i = 0; i < rawWords.length - 1; i++) {
		if (rawWords[i].end === undefined) rawWords[i].end = rawWords[i + 1].time;
	}
	return lineEnd !== undefined ? { words: rawWords, end: lineEnd } : { words: rawWords };
};

/** Parses LRC (including multi-timestamp and enhanced word tags) or falls back to plain-text lyrics. */
export const parseLrc = (raw: string): ParsedLyrics => {
	const synced: LyricLine[] = [];
	const plain: LyricLine[] = [];
	let offset = 0;
	let syncedBreak = false;
	let plainBreak = false;

	for (const rawLine of raw.replace(/\r\n?/g, "\n").split("\n")) {
		const line = rawLine.trim();
		if (!line) {
			syncedBreak = plainBreak = true;
			continue;
		}

		const meta = line.match(META_TAG);
		if (meta && !/^\d/.test(meta[1])) {
			// Positive offset means lyrics should appear earlier.
			if (meta[1].toLowerCase() === "offset") offset = Number(meta[2]) / 1000 || 0;
			continue;
		}

		const times: number[] = [];
		let lastIndex = 0;
		TIME_TAG.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = TIME_TAG.exec(line)) && match.index === lastIndex) {
			times.push(toSeconds(match[1], match[2], match[3]));
			lastIndex = TIME_TAG.lastIndex;
		}

		const body = line.slice(lastIndex);
		const text = body.replace(WORD_TAG, "").replace(/\s+/g, " ").trim();
		if (times.length > 0) {
			const wordData = times.length === 1 ? parseWordTags(body, times[0]) : null;
			for (const time of times) {
				const entry: LyricLine = syncedBreak ? { time, text, breakBefore: true } : { time, text };
				if (wordData) {
					entry.words = wordData.words;
					if (wordData.end !== undefined) entry.end = wordData.end;
				}
				synced.push(entry);
			}
			syncedBreak = false;
		} else {
			plain.push(plainBreak ? { time: null, text, breakBefore: true } : { time: null, text });
			plainBreak = false;
		}
	}

	const lines =
		synced.length > 0
			? synced
					.map(l => {
						const shifted: LyricLine = { ...l, time: Math.max(0, (l.time as number) - offset) };
						if (l.end !== undefined) shifted.end = Math.max(0, l.end - offset);
						if (l.words) {
							shifted.words = l.words.map(w => {
								const nextWord: LyricWord = {
									...w,
									time: Math.max(0, w.time - offset),
								};
								if (w.end !== undefined) nextWord.end = Math.max(0, w.end - offset);
								return nextWord;
							});
						}
						return shifted;
					})
					.sort((a, b) => (a.time as number) - (b.time as number))
			: plain;
	// Blank lines before the first lyric aren't a break between sections.
	if (lines[0]?.breakBefore) delete lines[0].breakBefore;
	const wordSynced = synced.length > 0 && lines.some(l => !!l.words?.length);
	return wordSynced ? { synced: true, wordSynced: true, lines } : { synced: synced.length > 0, lines };
};

const SRT_TIMING = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?/;
const SUBTITLE_MARKUP = /<[^>]*>|\{\\[^}]*\}/g;
// Silences at least this long (seconds) between cues get an empty "♪" line.
const MIN_SRT_GAP = 3;

const hmsToSeconds = (hours: string | undefined, min: string, sec: string, frac?: string) => Number(hours ?? 0) * 3600 + toSeconds(min, sec, frac);

/** Parses SRT subtitles into synced lyrics, falling back to plain text when no cues are found. */
export const parseSrt = (raw: string): ParsedLyrics => {
	const cues: { start: number; end: number; text: string[] }[] = [];
	const rows = raw
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map(row => row.trim());

	// Walk line by line rather than by blank-line blocks so files without blank lines between cues still parse.
	rows.forEach((row, i) => {
		const m = row.match(SRT_TIMING);
		if (m) {
			cues.push({ start: hmsToSeconds(m[1], m[2], m[3], m[4]), end: hmsToSeconds(m[5], m[6], m[7], m[8]), text: [] });
			return;
		}
		const isCueNumber = /^\d+$/.test(row) && SRT_TIMING.test(rows[i + 1] ?? "");
		if (row && !isCueNumber && cues.length) cues[cues.length - 1].text.push(row);
	});

	if (cues.length === 0) return parseLrc(raw);

	const sorted = cues.map(cue => ({ ...cue, text: cue.text.join(" ").replace(SUBTITLE_MARKUP, "").replace(/\s+/g, " ").trim() })).sort((a, b) => a.start - b.start);
	const lines: LyricLine[] = [];
	sorted.forEach((cue, i) => {
		lines.push({ time: cue.start, text: cue.text });
		const next = sorted[i + 1];
		if (next && cue.text && cue.end > cue.start && next.start - cue.end >= MIN_SRT_GAP) lines.push({ time: cue.end, text: "" });
	});
	return { synced: true, lines };
};

export type LyricFormat = "lrc" | "srt" | "txt";

export const LYRIC_FORMATS: readonly LyricFormat[] = ["lrc", "srt", "txt"];

export const lyricFormatOf = (fileName: string): LyricFormat | null => {
	const ext = fileName.split(".").pop()?.toLowerCase();
	return LYRIC_FORMATS.find(format => format === ext) ?? null;
};

/** Parses lyrics according to their file format. TXT files may still contain LRC timestamps. */
export const parseLyrics = (raw: string, format: LyricFormat): ParsedLyrics => (format === "srt" ? parseSrt(raw) : parseLrc(raw));

const pad = (n: number) => String(n).padStart(2, "0");

const lrcStamp = (seconds: number) => {
	const centis = Math.round(seconds * 100);
	return `[${pad(Math.floor(centis / 6000))}:${pad(Math.floor((centis % 6000) / 100))}.${pad(centis % 100)}]`;
};

const elrcStamp = (seconds: number) => {
	const centis = Math.round(seconds * 100);
	return `<${pad(Math.floor(centis / 6000))}:${pad(Math.floor((centis % 6000) / 100))}.${pad(centis % 100)}>`;
};

/** Serializes lyrics back to LRC / Enhanced LRC (or plain text when unsynced), keeping section breaks as blank lines. */
export const toLrc = ({ synced, lines }: ParsedLyrics): string =>
	`${lines
		.map((line, i) => {
			const prefix = `${line.breakBefore && i > 0 ? "\n" : ""}${synced && line.time !== null ? lrcStamp(line.time) : ""}`;
			if (synced && line.time !== null && line.words?.length) {
				const last = line.words[line.words.length - 1];
				const trailing = last.end !== undefined && last.end > last.time ? elrcStamp(last.end) : "";
				return `${prefix}${line.words.map(w => `${elrcStamp(w.time)}${w.text}`).join("")}${trailing}`;
			}
			return `${prefix}${line.text}`;
		})
		.join("\n")}\n`;

/** Normalized 0..1 karaoke fill progress for a word/syllable at `time`. */
export const wordProgress = (word: LyricWord, fallbackEnd: number, time: number): number => {
	const start = word.time;
	const end = word.end !== undefined && word.end > start ? word.end : fallbackEnd;
	if (time <= start) return 0;
	if (end <= start) return 1;
	if (time >= end) return 1;
	return (time - start) / (end - start);
};

/** Groups consecutive syllables that have no trailing whitespace into atomic word clusters so lines never wrap mid-word. */
export const groupLyricWords = (words: LyricWord[]): LyricWord[][] => {
	const groups: LyricWord[][] = [];
	let current: LyricWord[] = [];
	for (const word of words) {
		current.push(word);
		if (/\s$/.test(word.text)) {
			groups.push(current);
			current = [];
		}
	}
	if (current.length > 0) groups.push(current);
	return groups;
};

/** Index of the line that should be highlighted at `time`, or -1 before the first line. */
export const activeLineIndex = (lines: LyricLine[], time: number): number => {
	let lo = 0;
	let hi = lines.length - 1;
	let result = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const lineTime = lines[mid].time;
		if (lineTime !== null && lineTime <= time) {
			result = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return result;
};
