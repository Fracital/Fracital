/*
 * fracital_legal.c - Standalone server-rendered legal (/privacy, /tos, /terms)
 * and blog (/blog, /blog/<slug>) pages on direct Fracital hosts only.
 *
 * Never serves on decoy/cloak hosts (returns 0 so decoy routing stays intact).
 * Matches src/server/legal.ts and src/server/blog.ts.
 */
#define _POSIX_C_SOURCE 200809L

#include "fracital_api.h"
#include "module_internal.h"

#include <ctype.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

/* ---- Dynamic string buffer (local to this TU) ---- */

typedef struct lg_sb {
	char *data;
	size_t len;
	size_t cap;
	int oom;
} lg_sb;

static void lg_sb_init(lg_sb *sb, size_t init_cap) {
	sb->len = 0;
	sb->cap = init_cap > 64 ? init_cap : 512;
	sb->data = malloc(sb->cap);
	sb->oom = (sb->data == NULL);
	if (sb->data) sb->data[0] = '\0';
}

static void lg_sb_free(lg_sb *sb) {
	free(sb->data);
	sb->data = NULL;
	sb->len = 0;
	sb->cap = 0;
}

static int lg_sb_reserve(lg_sb *sb, size_t extra) {
	if (sb->oom) return -1;
	size_t need = sb->len + extra + 1;
	if (need <= sb->cap) return 0;
	size_t ncap = sb->cap ? sb->cap : 512;
	while (ncap < need) ncap *= 2;
	char *nd = realloc(sb->data, ncap);
	if (!nd) {
		sb->oom = 1;
		return -1;
	}
	sb->data = nd;
	sb->cap = ncap;
	return 0;
}

static void lg_sb_append_n(lg_sb *sb, const char *s, size_t n) {
	if (!s || n == 0 || lg_sb_reserve(sb, n) != 0) return;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
}

static void lg_sb_append(lg_sb *sb, const char *s) {
	if (s) lg_sb_append_n(sb, s, strlen(s));
}

static void lg_sb_append_arr(lg_sb *sb, const char *const *parts, size_t count) {
	for (size_t i = 0; i < count; i++) {
		lg_sb_append(sb, parts[i]);
	}
}

static void lg_sb_append_html_esc_n(lg_sb *sb, const char *s, size_t n) {
	if (!s || n == 0) return;
	size_t start = 0;
	for (size_t i = 0; i < n; i++) {
		const char *rep = NULL;
		switch (s[i]) {
		case '&': rep = "&amp;"; break;
		case '<': rep = "&lt;"; break;
		case '>': rep = "&gt;"; break;
		case '"': rep = "&quot;"; break;
		case '\'': rep = "&#39;"; break;
		default: break;
		}
		if (rep) {
			if (i > start) lg_sb_append_n(sb, s + start, i - start);
			lg_sb_append(sb, rep);
			start = i + 1;
		}
	}
	if (n > start) lg_sb_append_n(sb, s + start, n - start);
}

static void lg_sb_append_html_esc(lg_sb *sb, const char *s) {
	if (s) lg_sb_append_html_esc_n(sb, s, strlen(s));
}

static const char *lg_cell(const hw_app_pg_result *res, size_t row, size_t col) {
	if (!res || row >= res->row_count || col >= res->col_count) return "";
	const char *v = res->rows[row].cols[col];
	return v ? v : "";
}

/* Direct-host / cloak safety guard uses shared fb_is_direct_host() from feature_entry.c. */

/* ---- Standalone HTML shell, CSS, and Legal Copy (matches src/server/legal.ts) ---- */

static const char *const k_legal_style[] = {
	":root{color-scheme:dark;--bg:#1a1a1d;--fg:#e8e8ea;--muted:#a3a3ab;--line:#ffffff1f;--link:#8ab4ff}\n",
	"@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#fafafa;--fg:#1d1d20;--muted:#5d5d66;--line:#0000001a;--link:#1f5fd6}}\n",
	"*{box-sizing:border-box}\n",
	"body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif}\n",
	"main{max-width:760px;margin:0 auto;padding:40px 20px 64px}\n",
	"nav{display:flex;gap:16px;flex-wrap:wrap;align-items:center;margin-bottom:32px;font-size:15px}\n",
	"nav .brand{font-weight:800;letter-spacing:.02em;margin-right:auto;color:var(--fg);text-decoration:none}\n",
	"h1{font-size:34px;line-height:1.2;margin:0 0 6px}\n",
	".meta{color:var(--muted);margin:0 0 28px;font-size:14px}\n",
	"h2{font-size:20px;margin:34px 0 8px;padding-top:18px;border-top:1px solid var(--line)}\n",
	"h3{font-size:16px;margin:20px 0 4px}\n",
	"ul{padding-left:22px}li{margin:4px 0}\n",
	"a{color:var(--link)}\n",
	"footer{margin-top:48px;color:var(--muted);font-size:14px}\n",
	".post{padding:18px 0;border-top:1px solid var(--line)}.post h2{border:0;margin:0 0 4px;padding:0}.post .meta{margin:0 0 6px}\n",
	".badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:700;background:var(--line);color:var(--fg);margin-right:6px}\n",
	".badge.privacy{background:#3987e533}.badge.terms{background:#d9592633}.badge.devlog{background:#199e7033}\n",
	"pre{overflow:auto;padding:12px;border-radius:10px;background:var(--line)}code{font-size:.92em}img{max-width:100%}blockquote{margin:0;padding-left:14px;border-left:3px solid var(--line);color:var(--muted)}\n",
	".back{margin-top:32px}\n",
};

static const char *const k_legal_tos[] = {
	"\n<p>These terms are an agreement between you and Fracital about your use of Fracital: the website at fracit.al, our other sites that run the same service, and everything you can do there. By using Fracital you agree to these terms and to our <a href=\"/privacy\">Privacy Policy</a>. If you don't agree, please don't use Fracital.</p>\n\n",
	"<h2>1. Who can use Fracital</h2>\n",
	"<p>You must be at least 13 years old, or older if the law where you live sets a higher minimum age for using online services without a parent's consent. If you're under 18, you need permission from a parent or guardian, and they agree to these terms for you.</p>\n\n",
	"<h2>2. What Fracital is</h2>\n",
	"<p>Fracital is a free, ad-supported workspace in your browser. It includes a web proxy that loads other websites through our servers, browser games, a music player, a file manager and text editor, and optional accounts that sync your settings and library and connect services like Last.fm, ListenBrainz and Discord.</p>\n\n",
	"<h2>3. Your account</h2>\n<ul>\n",
	"<li>You can use much of Fracital without an account. If you create one, give accurate information and keep your sign-in methods secure. You're responsible for what happens on your account.</li>\n",
	"<li>Signing in with Google, Discord, GitHub, Microsoft, Last.fm or Terbium is also covered by that service's own terms.</li>\n",
	"<li>We may suspend or close accounts that break these terms or put Fracital or its users at risk.</li>\n",
	"</ul>\n\n",
	"<h2>4. Acceptable use</h2>\n<p>Don't use Fracital, including its proxy, to:</p>\n<ul>\n",
	"<li>break any law or anyone else's rights, including copyright;</li>\n",
	"<li>attack, overload, scan or break into any website, network or service, ours included;</li>\n",
	"<li>send spam, spread malware, phish, or scrape websites at scale;</li>\n",
	"<li>harass, threaten or exploit anyone, or share content that sexualizes minors;</li>\n",
	"<li>get around Fracital's own limits, security or ads in ways we haven't offered, or resell Fracital.</li>\n",
	"</ul>\n<p>You're responsible for following the rules of any network or device you use Fracital on, such as a school's or employer's.</p>\n\n",
	"<h2>5. Other websites, games and music</h2>\n",
	"<p>Websites you open through the proxy, games, music and other third-party content belong to their owners, and their terms apply. Fracital doesn't control that content, isn't affiliated with those services unless we say so, and isn't responsible for it. Music in Fracital is for personal listening only; don't record, download or redistribute it.</p>\n\n",
	"<h2>6. Content you add</h2>\n",
	"<p>You keep ownership of what you add to Fracital, such as your profile, artist pages and uploaded media, saved music and game saves. You give us permission to store, copy, display and transmit it as needed to run Fracital and show it where you choose to share it. Only add content you have the right to share. We may remove content that breaks these terms.</p>\n\n",
	"<h2>7. Copyright complaints</h2>\n",
	"<p>If you believe something on Fracital infringes your copyright, email <a href=\"mailto:contact@fracit.al\">contact@fracit.al</a> with the content's location, the work you own, your contact details, and a statement that you have a good-faith belief its use isn't authorized. We'll remove infringing material and close the accounts of repeat infringers.</p>\n\n",
	"<h2>8. Ads and premium</h2>\n",
	"<p>Fracital is free and paid for by ads, which our ad partners provide (see the <a href=\"/privacy#ads\">Privacy Policy</a>). We may offer ad-free premium accounts; we decide who gets premium and may change or end it.</p>\n\n",
	"<h2>9. Changes to Fracital</h2>\n",
	"<p>We may add, change or remove features, or stop offering Fracital, at any time. We don't promise that Fracital or any feature will always be available.</p>\n\n",
	"<h2>10. Disclaimer</h2>\n",
	"<p>Fracital is provided \"as is\" and \"as available\", without warranties of any kind, express or implied, including fitness for a particular purpose, accuracy and non-infringement, to the fullest extent the law allows.</p>\n\n",
	"<h2>11. Limitation of liability</h2>\n",
	"<p>To the fullest extent the law allows, Fracital and the people who run it aren't liable for indirect, incidental, special, consequential or punitive damages, or for lost data, profits or goodwill, arising from your use of Fracital or third-party content. Our total liability for any claim is limited to the greater of what you paid us in the 12 months before the claim or US$10.</p>\n\n",
	"<h2>12. Ending</h2>\n",
	"<p>You can stop using Fracital at any time, and you can delete your account from your account page (see the <a href=\"/privacy#rights\">Privacy Policy</a>). We may suspend, end your access or delete your account if you break these terms; if we delete it, you can still download your data for 30 days. Sections 5 through 11 continue to apply after that.</p>\n\n",
	"<h2>13. Changes to these terms</h2>\n",
	"<p>We may update these terms. We'll post the new version here with a new effective date, and for significant changes we'll try to give notice in Fracital. If you keep using Fracital after a change, you accept the new terms.</p>\n\n",
	"<h2>14. Contact</h2>\n",
	"<p>Questions about these terms: <a href=\"mailto:contact@fracit.al\">contact@fracit.al</a>.</p>\n",
};

static const char *const k_legal_privacy[] = {
	"\n<p>This policy explains what Fracital collects when you use it (the website at fracit.al, our other sites that run the same service, and our Discord bot), how we use it, who we share it with, and the choices you have. See also our <a href=\"/tos\">Terms of Service</a>.</p>\n\n",
	"<h2>1. What we collect</h2>\n<h3>When you create or use an account</h3>\n<ul>\n",
	"<li><strong>Profile:</strong> your display name, email address, username and profile picture.</li>\n",
	"<li><strong>Sign-in:</strong> your password, stored only as a secure hash; passkeys, of which we store only the public key; and, if you sign in with Google, Discord, GitHub, Microsoft or Terbium, your account ID there and the access tokens that keep the connection working.</li>\n",
	"<li><strong>Music services you connect:</strong> for Last.fm, your username and session key; for ListenBrainz, your username and the user token you paste in. With them we read your listening library and send the songs you play (scrobbles), \"now playing\" and likes to that service.</li>\n",
	"<li><strong>What you save:</strong> your settings, saved songs, albums and artists, game save backups, anything you put on an artist page, including uploaded media, and, if you turn it on, your browsing history backup (see below).</li>\n",
	"<li><strong>Sessions:</strong> when you sign in, the IP address and browser information of that session, used to keep your account secure.</li>\n",
	"</ul>\n<h3>Discord</h3>\n<ul>\n",
	"<li>If you connect Discord, we store your Discord account ID so we can match you.</li>\n",
	"<li><strong>On Discord:</strong> our Discord bot sees what Discord shares with bots about members of the servers it's in: online status, activities (such as the game you're playing or what you're listening to) and the voice channel you're in. We keep this in memory only while the bot is running; it isn't saved to our database. We show yours only to you, on your account page, and only if your Discord account is connected. You can turn this off on your account page.</li>\n",
	"<li><strong>Discord status:</strong> if you turn on showing your Fracital music as your Discord status, we use the permission you grant Discord to set it, and we send Discord the song you're playing.</li>\n",
	"</ul>\n<h3>When you use Fracital, with or without an account</h3>\n<ul>\n",
	"<li id=\"history\"><strong>Browsing history:</strong> Fracital keeps a history of the sites you open through it in your browser, where you can search and clear it. It isn't sent to us unless you turn on <em>history backup</em> on your account page (off by default). With it on, the history on each device you sign in on is saved to your account and kept the same across them; turning it off deletes the backup, and deleting a visit or clearing history removes it from the backup too. <strong>We never sell your history, and we don't read it:</strong> a backup is only ever read back by your own signed-in devices. It isn't used for ads, statistics, moderation or anything else, and it never appears in our admin tools.</li>\n",
	"<li><strong>Proxy:</strong> pages you open through the proxy pass through our servers so they can load. We don't log the sites you visit on our servers.</li>\n",
	"<li><strong>Plays:</strong> when you play a song, we record the song, the artist, the time, a random ID stored in your browser, and your account if you're signed in. We use this for play counts and artists' statistics, which only ever show totals, never who played what.</li>\n",
	"<li><strong>Technical logs:</strong> our servers and our network and security provider (Cloudflare) keep short-lived logs, such as IP addresses, times and errors, to run Fracital and protect it from abuse.</li>\n",
	"<li><strong>On your device:</strong> files you add, your settings and other preferences, your browsing history, and songs waiting to be scrobbled are stored in your browser. They stay on your device unless you sign in to sync your settings or turn on history backup.</li>\n",
	"</ul>\n\n",
	"<h2 id=\"cookies\">2. Cookies and similar storage</h2>\n<ul>\n",
	"<li><strong>Essential:</strong> cookies that keep you signed in, protect sign-ins in progress, and hold the key used to encrypt the app's requests; and, if you leave \"Stay signed in across sites\" on, a cookie on our sign-in site that signs you in on our other sites.</li>\n",
	"<li><strong>Preferences:</strong> browser storage for your settings and choices.</li>\n",
	"<li><strong>Advertising:</strong> cookies and identifiers set by our ad partners (see below).</li>\n",
	"</ul>\n\n",
	"<h2 id=\"ads\">3. Ads</h2>\n",
	"<p>Fracital shows ads from RevIQ, which runs Google Ad Manager and auctions among other ad companies. These partners may use cookies, device identifiers, your IP address and information about the page to show ads, limit how often you see them, measure them and prevent fraud, and some may personalize ads to your interests. Where the law requires it, you'll be asked for consent. You can control personalized ads through <a href=\"https://adssettings.google.com\" rel=\"noopener\">Google's ad settings</a>, <a href=\"https://optout.aboutads.info\" rel=\"noopener\">aboutads.info</a> or <a href=\"https://www.youronlinechoices.eu\" rel=\"noopener\">youronlinechoices.eu</a>. Premium accounts don't see ads.</p>\n\n",
	"<h2>4. How we use information</h2>\n<ul>\n",
	"<li>to run Fracital and its features, including sign-in, sync, your library, scrobbling and Discord features;</li>\n",
	"<li>to keep accounts and Fracital secure and to stop abuse and enforce our terms;</li>\n",
	"<li>to send emails you ask for, such as verification and password resets;</li>\n",
	"<li>to show ads that pay for Fracital;</li>\n",
	"<li>to understand how Fracital is used and to fix problems.</li>\n",
	"</ul>\n\n",
	"<h2>5. Who we share it with</h2>\n<ul>\n",
	"<li><strong>Services you connect,</strong> as needed for what you asked: sign-in providers, Last.fm, ListenBrainz and Discord.</li>\n",
	"<li><strong>Providers that run Fracital for us:</strong> hosting, database, Cloudflare and email delivery. They may use your information only to provide their service.</li>\n",
	"<li><strong>Ad partners,</strong> as described above.</li>\n",
	"<li><strong>Music and media sources,</strong> such as Deezer and YouTube. When you play or look up music, we request that song or artist from them.</li>\n",
	"<li><strong>When the law requires it,</strong> or to protect the rights, safety and security of our users, the public or Fracital.</li>\n",
	"</ul>\n",
	"<p>We don't sell your account information or your browsing history backup, and we don't share a history backup with anyone: only your own signed-in devices read it.</p>\n\n",
	"<h2>6. How long we keep it</h2>\n",
	"<p>We keep your account information until your account is deleted. Then we keep one copy of your data for 30 days so you can download it (we email you the link), after which it's erased for good; plays recorded with your account are kept only as anonymous totals. Sign-in sessions expire after 30 days without use. Discord activity isn't stored. Library data we fetch from connected services is cached for up to 30 minutes, and technical logs are kept briefly. A history backup is kept while backup is on and deleted when you turn it off or delete your account. Information in your browser stays until you clear it.</p>\n\n",
	"<h2 id=\"rights\">7. Your choices and rights</h2>\n<ul>\n",
	"<li>You can see and change your profile, disconnect services, and turn off \"On Discord\", your Discord status and cross-site sign-in on your account page.</li>\n",
	"<li>You can delete your account on your account page; we email you a code to confirm it's you. Deleting it removes your profile, saved music, playlists, settings and game backups, disconnects every service you connected (so you can connect them again to a new account), and keeps your past plays only as anonymous totals. We email you a link to download a copy of your data, which works for 30 days; then the copy is erased for good. If your account has no email address, email <a href=\"mailto:contact@fracit.al\">contact@fracit.al</a> with your username.</li>\n",
	"<li>We may delete accounts that break our <a href=\"/tos\">Terms of Service</a>. The same applies: you're emailed a link to download your data, kept for 30 days.</li>\n",
	"<li>Depending on where you live, you may have rights to access, correct, delete, move or object to the use of your information, and to complain to a data protection authority. To use them, email <a href=\"mailto:contact@fracit.al\">contact@fracit.al</a>. We won't treat you differently for using them.</li>\n",
	"</ul>\n\n",
	"<h2>8. Children</h2>\n",
	"<p>Fracital isn't directed to children under 13, and we don't knowingly collect personal information from them. If you think a child under 13 has given us personal information, email <a href=\"mailto:contact@fracit.al\">contact@fracit.al</a> and we'll delete it.</p>\n\n",
	"<h2>9. Security</h2>\n",
	"<p>We use encryption in transit (HTTPS), store passwords only as hashes, and limit who can access our systems. No service is perfectly secure, so we can't guarantee the security of your information.</p>\n\n",
	"<h2>10. Where it's processed</h2>\n",
	"<p>Fracital and its providers may process your information in countries other than yours, including the United States, where data protection laws may differ.</p>\n\n",
	"<h2>11. Changes to this policy</h2>\n",
	"<p>We'll post any changes here with a new effective date, and for significant changes we'll try to give notice in Fracital.</p>\n\n",
	"<h2>12. Contact</h2>\n",
	"<p>Questions or requests about your privacy: <a href=\"mailto:contact@fracit.al\">contact@fracit.al</a>.</p>\n",
};

static int lg_canonical_seo_host(const hw_app_http_req *req, char *out, size_t out_cap) {
	if (!req || !out || out_cap < 16) return -1;
	const char *raw = fb_http_get_header(req, "x-forwarded-host");
	if (!raw || !raw[0]) raw = req->host;
	if (!raw || !raw[0]) raw = fb_http_get_header(req, "host");
	if (!raw || !raw[0]) return -1;
	while (*raw == ' ' || *raw == '\t') raw++;
	char tmp[256];
	size_t n = 0;
	while (raw[n] && raw[n] != ',' && raw[n] != ':' && n + 1 < sizeof(tmp)) {
		tmp[n] = (char)tolower((unsigned char)raw[n]);
		n++;
	}
	while (n > 0 && (tmp[n - 1] == ' ' || tmp[n - 1] == '\t' || tmp[n - 1] == '.')) n--;
	tmp[n] = '\0';
	const char *h = tmp;
	if (strncmp(h, "www.", 4) == 0) h += 4;
	if (strcmp(h, "fracit.al") == 0 || strcmp(h, "fracital.xyz") == 0) {
		int w = snprintf(out, out_cap, "%s", h);
		return (w > 0 && (size_t)w < out_cap) ? 0 : -1;
	}
	return -1;
}

static void lg_sb_append_json_esc(lg_sb *sb, const char *s) {
	if (!s) return;
	for (const char *p = s; *p; p++) {
		unsigned char c = (unsigned char)*p;
		switch (c) {
		case '"': lg_sb_append(sb, "\\\""); break;
		case '\\': lg_sb_append(sb, "\\\\"); break;
		case '\n': lg_sb_append(sb, "\\n"); break;
		case '\r': lg_sb_append(sb, "\\r"); break;
		case '\t': lg_sb_append(sb, "\\t"); break;
		case '<': lg_sb_append(sb, "\\u003c"); break;
		case '>': lg_sb_append(sb, "\\u003e"); break;
		default:
			if (c < 0x20) {
				char esc[8];
				snprintf(esc, sizeof(esc), "\\u%04x", c);
				lg_sb_append(sb, esc);
			} else {
				lg_sb_append_n(sb, p, 1);
			}
			break;
		}
	}
}

static void append_legal_shell_seo(lg_sb *sb,
                                   const char *title,
                                   const char *description,
                                   const char *heading,
                                   const char *meta_html,
                                   const char *body_html,
                                   const char *canonical_host,
                                   const char *canonical_path,
                                   const char *og_type,
                                   const char *robots,
                                   const char *schema_type,
                                   const char *date_iso) {
	const char *host = (canonical_host && canonical_host[0]) ? canonical_host : "fracit.al";
	const char *path = (canonical_path && canonical_path[0]) ? canonical_path : "/";
	const char *r_val = (robots && robots[0]) ? robots : "index, follow";
	const char *og_t = (og_type && og_type[0]) ? og_type : "website";
	const char *sc_t = (schema_type && schema_type[0]) ? schema_type : "WebPage";

	lg_sb_append(sb,
	             "<!doctype html>\n"
	             "<html lang=\"en\"><head><meta charset=\"utf-8\">"
	             "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n"
	             "<meta name=\"robots\" content=\"");
	lg_sb_append_html_esc(sb, r_val);
	lg_sb_append(sb, "\">\n<title>");
	lg_sb_append_html_esc(sb, title);
	lg_sb_append(sb, " \xc2\xb7 Fracital</title>\n<meta name=\"description\" content=\"");
	lg_sb_append_html_esc(sb, description);
	lg_sb_append(sb, "\">\n");

	if (canonical_host && canonical_host[0] && canonical_path && canonical_path[0]) {
		lg_sb_append(sb, "<link rel=\"canonical\" href=\"https://");
		lg_sb_append_html_esc(sb, host);
		lg_sb_append_html_esc(sb, path);
		lg_sb_append(sb, "\">\n<meta property=\"og:type\" content=\"");
		lg_sb_append_html_esc(sb, og_t);
		lg_sb_append(sb, "\">\n<meta property=\"og:site_name\" content=\"Fracital\">\n"
		                 "<meta property=\"og:title\" content=\"");
		lg_sb_append_html_esc(sb, title);
		lg_sb_append(sb, " \xc2\xb7 Fracital\">\n<meta property=\"og:description\" content=\"");
		lg_sb_append_html_esc(sb, description);
		lg_sb_append(sb, "\">\n<meta property=\"og:url\" content=\"https://");
		lg_sb_append_html_esc(sb, host);
		lg_sb_append_html_esc(sb, path);
		lg_sb_append(sb, "\">\n<meta property=\"og:image\" content=\"https://");
		lg_sb_append_html_esc(sb, host);
		lg_sb_append(sb, "/icon.svg\">\n<meta name=\"twitter:card\" content=\"summary\">\n"
		                 "<meta name=\"twitter:title\" content=\"");
		lg_sb_append_html_esc(sb, title);
		lg_sb_append(sb, " \xc2\xb7 Fracital\">\n<meta name=\"twitter:description\" content=\"");
		lg_sb_append_html_esc(sb, description);
		lg_sb_append(sb, "\">\n<script type=\"application/ld+json\">"
		                 "{\"@context\":\"https://schema.org\",\"@type\":\"");
		lg_sb_append_json_esc(sb, sc_t);
		lg_sb_append(sb, "\",\"headline\":\"");
		lg_sb_append_json_esc(sb, title);
		lg_sb_append(sb, "\",\"name\":\"");
		lg_sb_append_json_esc(sb, title);
		lg_sb_append(sb, "\",\"description\":\"");
		lg_sb_append_json_esc(sb, description);
		lg_sb_append(sb, "\",\"url\":\"https://");
		lg_sb_append_json_esc(sb, host);
		lg_sb_append_json_esc(sb, path);
		lg_sb_append(sb, "\",\"publisher\":{\"@type\":\"Organization\",\"name\":\"Fracital\",\"url\":\"https://");
		lg_sb_append_json_esc(sb, host);
		lg_sb_append(sb, "/\"}");
		if (date_iso && date_iso[0]) {
			lg_sb_append(sb, ",\"datePublished\":\"");
			lg_sb_append_json_esc(sb, date_iso);
			lg_sb_append(sb, "\"");
		}
		lg_sb_append(sb, "}</script>\n");
	}

	lg_sb_append(sb, "<link rel=\"icon\" type=\"image/svg+xml\" href=\"/icon.svg\">\n<style>");
	lg_sb_append_arr(sb, k_legal_style, sizeof(k_legal_style) / sizeof(k_legal_style[0]));
	lg_sb_append(sb, "</style></head>\n<body><main>\n"
	                 "<nav><a class=\"brand\" href=\"/\">Fracital</a>"
	                 "<a href=\"/blog\">Blog</a>"
	                 "<a href=\"/tos\">Terms</a>"
	                 "<a href=\"/privacy\">Privacy</a></nav>\n<h1>");
	lg_sb_append_html_esc(sb, heading);
	lg_sb_append(sb, "</h1>\n");
	if (meta_html && meta_html[0]) {
		lg_sb_append(sb, "<p class=\"meta\">");
		lg_sb_append(sb, meta_html);
		lg_sb_append(sb, "</p>\n");
	}
	if (body_html) lg_sb_append(sb, body_html);
	lg_sb_append(sb,
	             "\n<footer>\xc2\xa9 Fracital 2026 \xc2\xb7 "
	             "<a href=\"/blog\">Blog</a> \xc2\xb7 "
	             "<a href=\"/tos\">Terms</a> \xc2\xb7 "
	             "<a href=\"/privacy\">Privacy</a> \xc2\xb7 "
	             "<a href=\"mailto:contact@fracit.al\">contact@fracit.al</a></footer>\n"
	             "</main></body></html>");
}

static int send_html_response(hw_app_http_resp *resp, int status, int is_head,
                              int cache_300, const lg_sb *sb) {
	if (sb->oom) {
		fb_http_set_html(resp, 500, "<h1>Internal Server Error</h1>");
		if (is_head) fb_http_set_body(resp, "", 0);
		return 1;
	}
	if (cache_300) {
		fb_http_add_header(resp, "Cache-Control: public, max-age=300");
	}
	if (is_head) {
		resp->status = status;
		snprintf(resp->content_type, sizeof(resp->content_type), "text/html; charset=utf-8");
		fb_http_set_body(resp, "", 0);
	} else {
		fb_http_set_html(resp, status, sb->data ? sb->data : "");
	}
	return 1;
}

/* ---- Built-in static blog posts (from content/blog/) ---- */

typedef struct static_blog_post {
	const char *slug;
	const char *title;
	const char *kind;
	const char *date;
	const char *summary;
	const char *body_md;
} static_blog_post;

static const static_blog_post k_static_posts[] = {
	{
		.slug = "history-backup",
		.title = "Privacy Policy update: optional history backup",
		.kind = "privacy",
		.date = "2026-11-17T12:00:00Z",
		.summary = "History backup is new and off by default. Turn it on to keep your browsing history the same on every device you sign in on. We never sell or read it.",
		.body_md =
			"Fracital has kept a browsing history for a few days now: the sites you open through it, listed on the History page where you can search and clear them. Until today that history only ever lived in your browser.\n\n"
			"## What's new\n\n"
			"You can now **back up your history to your Fracital account**. It's a switch on your account page, under _History backup_, and it is **off until you turn it on**.\n\n"
			"With it on:\n\n"
			"- The history on every device you sign in on is saved to your account and merged, so each device shows the same list.\n"
			"- Deleting a visit or clearing history on one device removes it from the backup and from your other devices.\n"
			"- Free accounts keep up to 5,000 visits; Premium keeps up to 20,000.\n"
			"- Turning the switch off deletes the backup. Your local history stays.\n\n"
			"## What we do with it\n\n"
			"Nothing, except show it back to you. **We never sell your history, and we don't read it.** A backup is only ever read by your own signed-in devices. It isn't used for ads, statistics, moderation or anything else, and it never appears in our admin tools. Deleting your account deletes it.\n\n"
			"## The policy\n\n"
			"The [Privacy Policy](/privacy#history) now says all of this in its \"Browsing history\" item, and the \"Proxy\" item has been reworded: pages you open still pass through our servers to load, and we still don't log which sites you visit there.\n\n"
			"Questions go to [contact@fracit.al](mailto:contact@fracit.al).",
	},
	{
		.slug = "november-dev-log",
		.title = "Dev log: profiles and banners",
		.kind = "devlog",
		.date = "2026-11-17T12:00:00Z",
		.summary = "Profile banners get a crop tool and a fixed shape, and the profile shows what you've been playing this week.",
		.body_md =
			"A round-up of what landed this week.\n\n"
			"## Profiles\n\n"
			"- **Banners are one shape now, 2.5:1.** When you pick an image you get a crop tool: drag the frame, zoom, and the result is rendered at 1200\xc3\x97" "480 before upload, so any photo works. GIFs keep their animation; the frame you choose is saved and applied when the banner is shown.\n"
			"- **Size caps by plan.** Banners are up to 4 MB, or 15 MB with Premium, for stills and GIFs alike.\n"
			"- **Listening now shows more.** The song you're playing comes with how many times you've streamed it this week, and a list of what else you played in the last seven days. Both only show when you share your listening.\n"
			"- Smaller things: the profile picture no longer has a fill behind it (transparent pictures keep their shape), the social icons are smaller, and the follower counts sit on one row with them.\n\n"
			"## Coming with this post\n\n"
			"History backup, described in the [Privacy Policy update](/blog/history-backup).",
	},
};

/* ---- Safe Markdown -> HTML renderer ---- */

static int is_safe_href(const char *href, size_t len) {
	while (len > 0 && isspace((unsigned char)href[0])) {
		href++;
		len--;
	}
	while (len > 0 && isspace((unsigned char)href[len - 1])) {
		len--;
	}
	if (len == 0) return 0;
	if (href[0] == '/' || href[0] == '#') return 1;
	if (len >= 8 && strncasecmp(href, "https://", 8) == 0) return 1;
	if (len >= 7 && strncasecmp(href, "http://", 7) == 0) return 1;
	if (len >= 7 && strncasecmp(href, "mailto:", 7) == 0) return 1;
	return 0;
}

static int is_word_char(char c) {
	unsigned char u = (unsigned char)c;
	return isalnum(u) != 0 || u >= 0x80;
}

static void render_inline(lg_sb *sb, const char *s, size_t len, int depth) {
	size_t i = 0;
	while (i < len) {
		/* Inline code: `...` */
		if (s[i] == '`') {
			const char *close = memchr(s + i + 1, '`', len - i - 1);
			if (close) {
				size_t inner = (size_t)(close - (s + i + 1));
				lg_sb_append(sb, "<code>");
				lg_sb_append_html_esc_n(sb, s + i + 1, inner);
				lg_sb_append(sb, "</code>");
				i += inner + 2;
				continue;
			}
		}

		/* Link: [text](href) */
		if (s[i] == '[' && depth < 4) {
			const char *rb = NULL;
			for (size_t j = i + 1; j < len; j++) {
				if (s[j] == '\n') break;
				if (s[j] == ']') {
					rb = s + j;
					break;
				}
			}
			if (rb && (size_t)(rb - s) + 1 < len && rb[1] == '(') {
				const char *lp = rb + 2;
				const char *rp = memchr(lp, ')', len - (size_t)(lp - s));
				if (rp) {
					size_t txt_len = (size_t)(rb - (s + i + 1));
					size_t href_len = (size_t)(rp - lp);
					const char *href = lp;
					while (href_len > 0 && isspace((unsigned char)href[0])) {
						href++;
						href_len--;
					}
					while (href_len > 0 && isspace((unsigned char)href[href_len - 1])) {
						href_len--;
					}
					if (is_safe_href(href, href_len)) {
						lg_sb_append(sb, "<a href=\"");
						lg_sb_append_html_esc_n(sb, href, href_len);
						lg_sb_append(sb, "\">");
						render_inline(sb, s + i + 1, txt_len, depth + 1);
						lg_sb_append(sb, "</a>");
					} else {
						render_inline(sb, s + i + 1, txt_len, depth + 1);
					}
					i = (size_t)(rp - s) + 1;
					continue;
				}
			}
		}

		/* Bold: **...** */
		if (i + 1 < len && s[i] == '*' && s[i + 1] == '*' && depth < 4) {
			const char *close = NULL;
			for (size_t j = i + 2; j + 1 < len; j++) {
				if (s[j] == '*' && s[j + 1] == '*') {
					close = s + j;
					break;
				}
			}
			if (close && close > s + i + 2 && !isspace((unsigned char)s[i + 2])) {
				lg_sb_append(sb, "<strong>");
				render_inline(sb, s + i + 2, (size_t)(close - (s + i + 2)), depth + 1);
				lg_sb_append(sb, "</strong>");
				i = (size_t)(close - s) + 2;
				continue;
			}
		}

		/* Italic: *...* or _..._ */
		if ((s[i] == '*' || s[i] == '_') && depth < 4) {
			char marker = s[i];
			int ok_open = (i + 1 < len && !isspace((unsigned char)s[i + 1]) && s[i + 1] != marker);
			if (marker == '_' && i > 0 && is_word_char(s[i - 1])) ok_open = 0;
			if (ok_open) {
				const char *close = NULL;
				for (size_t j = i + 1; j < len; j++) {
					if (s[j] == marker && !isspace((unsigned char)s[j - 1])) {
						if (marker == '_' && j + 1 < len && is_word_char(s[j + 1])) continue;
						close = s + j;
						break;
					}
				}
				if (close && close > s + i + 1) {
					lg_sb_append(sb, "<em>");
					render_inline(sb, s + i + 1, (size_t)(close - (s + i + 1)), depth + 1);
					lg_sb_append(sb, "</em>");
					i = (size_t)(close - s) + 1;
					continue;
				}
			}
		}

		lg_sb_append_html_esc_n(sb, s + i, 1);
		i++;
	}
}

static size_t md_next_line(const char *md, size_t pos, size_t md_len,
                           const char **line_out, size_t *line_len_out) {
	const char *start = md + pos;
	const char *nl = memchr(start, '\n', md_len - pos);
	size_t raw_len = nl ? (size_t)(nl - start) : (md_len - pos);
	size_t clean_len = raw_len;
	if (clean_len > 0 && start[clean_len - 1] == '\r') clean_len--;
	*line_out = start;
	*line_len_out = clean_len;
	return nl ? (pos + raw_len + 1) : md_len;
}

static int md_is_blank(const char *line, size_t len) {
	for (size_t i = 0; i < len; i++) {
		if (!isspace((unsigned char)line[i])) return 0;
	}
	return 1;
}

static int md_heading_level(const char *line, size_t len, size_t *text_off) {
	size_t lvl = 0;
	while (lvl < 6 && lvl < len && line[lvl] == '#') lvl++;
	if (lvl >= 1 && lvl <= 6 && lvl < len && line[lvl] == ' ') {
		size_t off = lvl + 1;
		while (off < len && line[off] == ' ') off++;
		*text_off = off;
		return (int)lvl;
	}
	return 0;
}

static int md_is_ul_item(const char *line, size_t len, size_t *text_off) {
	size_t i = 0;
	while (i < 3 && i < len && line[i] == ' ') i++;
	if (i + 1 < len && (line[i] == '-' || line[i] == '*') && line[i + 1] == ' ') {
		*text_off = i + 2;
		return 1;
	}
	return 0;
}

static int md_is_ol_item(const char *line, size_t len, size_t *text_off) {
	size_t i = 0;
	while (i < 3 && i < len && line[i] == ' ') i++;
	size_t dstart = i;
	while (i < len && isdigit((unsigned char)line[i])) i++;
	if (i > dstart && i + 1 < len && (line[i] == '.' || line[i] == ')') && line[i + 1] == ' ') {
		*text_off = i + 2;
		return 1;
	}
	return 0;
}

static void render_markdown_html(lg_sb *sb, const char *md) {
	if (!md || !md[0]) return;
	size_t md_len = strlen(md);
	size_t pos = 0;
	while (pos < md_len) {
		const char *line = NULL;
		size_t len = 0;
		size_t next = md_next_line(md, pos, md_len, &line, &len);
		if (md_is_blank(line, len)) {
			pos = next;
			continue;
		}

		/* Fenced code block ``` */
		if (len >= 3 && line[0] == '`' && line[1] == '`' && line[2] == '`') {
			lg_sb_append(sb, "<pre><code>");
			pos = next;
			int first = 1;
			while (pos < md_len) {
				const char *cl = NULL;
				size_t clen = 0;
				size_t cnext = md_next_line(md, pos, md_len, &cl, &clen);
				if (clen >= 3 && cl[0] == '`' && cl[1] == '`' && cl[2] == '`') {
					pos = cnext;
					break;
				}
				if (!first) lg_sb_append(sb, "\n");
				lg_sb_append_html_esc_n(sb, cl, clen);
				first = 0;
				pos = cnext;
			}
			lg_sb_append(sb, "</code></pre>\n");
			continue;
		}

		/* Headings */
		size_t h_off = 0;
		int h_lvl = md_heading_level(line, len, &h_off);
		if (h_lvl > 0) {
			char open_tag[16], close_tag[16];
			snprintf(open_tag, sizeof(open_tag), "<h%d>", h_lvl);
			snprintf(close_tag, sizeof(close_tag), "</h%d>\n", h_lvl);
			lg_sb_append(sb, open_tag);
			render_inline(sb, line + h_off, len - h_off, 0);
			lg_sb_append(sb, close_tag);
			pos = next;
			continue;
		}

		/* Unordered list */
		size_t li_off = 0;
		if (md_is_ul_item(line, len, &li_off)) {
			lg_sb_append(sb, "<ul>\n");
			while (pos < md_len) {
				const char *ll = NULL;
				size_t llen = 0;
				size_t lnext = md_next_line(md, pos, md_len, &ll, &llen);
				size_t loff = 0;
				if (!md_is_ul_item(ll, llen, &loff)) break;
				lg_sb_append(sb, "<li>");
				render_inline(sb, ll + loff, llen - loff, 0);
				lg_sb_append(sb, "</li>\n");
				pos = lnext;
			}
			lg_sb_append(sb, "</ul>\n");
			continue;
		}

		/* Ordered list */
		if (md_is_ol_item(line, len, &li_off)) {
			lg_sb_append(sb, "<ol>\n");
			while (pos < md_len) {
				const char *ll = NULL;
				size_t llen = 0;
				size_t lnext = md_next_line(md, pos, md_len, &ll, &llen);
				size_t loff = 0;
				if (!md_is_ol_item(ll, llen, &loff)) break;
				lg_sb_append(sb, "<li>");
				render_inline(sb, ll + loff, llen - loff, 0);
				lg_sb_append(sb, "</li>\n");
				pos = lnext;
			}
			lg_sb_append(sb, "</ol>\n");
			continue;
		}

		/* Blockquote */
		if (line[0] == '>') {
			lg_sb_append(sb, "<blockquote><p>");
			int first = 1;
			while (pos < md_len) {
				const char *ql = NULL;
				size_t qlen = 0;
				size_t qnext = md_next_line(md, pos, md_len, &ql, &qlen);
				if (qlen == 0 || ql[0] != '>') break;
				size_t qoff = 1;
				if (qoff < qlen && ql[qoff] == ' ') qoff++;
				if (!first) lg_sb_append(sb, " ");
				render_inline(sb, ql + qoff, qlen - qoff, 0);
				first = 0;
				pos = qnext;
			}
			lg_sb_append(sb, "</p></blockquote>\n");
			continue;
		}

		/* Paragraph */
		lg_sb_append(sb, "<p>");
		int first = 1;
		while (pos < md_len) {
			const char *pl = NULL;
			size_t plen = 0;
			size_t pnext = md_next_line(md, pos, md_len, &pl, &plen);
			size_t dummy = 0;
			if (md_is_blank(pl, plen)) {
				pos = pnext;
				break;
			}
			if (!first && (md_heading_level(pl, plen, &dummy) > 0 ||
			               md_is_ul_item(pl, plen, &dummy) ||
			               md_is_ol_item(pl, plen, &dummy) ||
			               pl[0] == '>' ||
			               (plen >= 3 && pl[0] == '`' && pl[1] == '`' && pl[2] == '`'))) {
				break;
			}
			if (!first) lg_sb_append(sb, " ");
			render_inline(sb, pl, plen, 0);
			first = 0;
			pos = pnext;
		}
		lg_sb_append(sb, "</p>\n");
	}
}

/* ---- Blog helpers & handlers ---- */

static int is_valid_blog_slug(const char *s) {
	if (!s || !s[0]) return 0;
	size_t n = strlen(s);
	if (n == 0 || n > 80) return 0;
	for (size_t i = 0; i < n; i++) {
		char c = s[i];
		if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) return 0;
	}
	return 1;
}

static const char *normalize_kind_class(const char *kind) {
	if (kind && strcmp(kind, "terms") == 0) return "terms";
	if (kind && strcmp(kind, "privacy") == 0) return "privacy";
	return "devlog";
}

static const char *kind_label(const char *kind_cls) {
	if (strcmp(kind_cls, "terms") == 0) return "Terms update";
	if (strcmp(kind_cls, "privacy") == 0) return "Privacy update";
	return "Dev log";
}

static void append_badge(lg_sb *sb, const char *kind) {
	const char *cls = normalize_kind_class(kind);
	lg_sb_append(sb, "<span class=\"badge ");
	lg_sb_append(sb, cls);
	lg_sb_append(sb, "\">");
	lg_sb_append(sb, kind_label(cls));
	lg_sb_append(sb, "</span>");
}

static void append_date_text(lg_sb *sb, const char *iso) {
	static const char *const k_months[12] = {
		"January", "February", "March", "April", "May", "June",
		"July", "August", "September", "October", "November", "December"
	};
	int y = 0, m = 0, d = 0;
	if (iso && sscanf(iso, "%4d-%2d-%2d", &y, &m, &d) == 3 &&
	    m >= 1 && m <= 12 && d >= 1 && d <= 31) {
		char buf[64];
		snprintf(buf, sizeof(buf), "%s %d, %d", k_months[m - 1], d, y);
		lg_sb_append(sb, buf);
	} else if (iso && iso[0]) {
		lg_sb_append_html_esc(sb, iso);
	}
}

typedef struct blog_entry {
	char *slug;
	char *title;
	char *kind;
	char *summary;
	char *body_md;
	char *date;
	char sort_date[32];
} blog_entry;

static void make_sort_date(const char *iso, char *out, size_t cap) {
	if (!iso) {
		out[0] = '\0';
		return;
	}
	size_t i = 0;
	for (; i + 1 < cap && iso[i]; i++) {
		char c = iso[i];
		if (i == 10 && c == ' ') c = 'T';
		out[i] = c;
	}
	out[i] = '\0';
}

static int cmp_blog_desc(const void *a, const void *b) {
	const blog_entry *ea = (const blog_entry *)a;
	const blog_entry *eb = (const blog_entry *)b;
	return strcmp(eb->sort_date, ea->sort_date);
}

static void free_blog_entries(blog_entry *arr, size_t n) {
	if (!arr) return;
	for (size_t i = 0; i < n; i++) {
		free(arr[i].slug);
		free(arr[i].title);
		free(arr[i].kind);
		free(arr[i].summary);
		free(arr[i].body_md);
		free(arr[i].date);
	}
	free(arr);
}

static char *lg_strdup(const char *s) {
	if (!s) s = "";
	size_t n = strlen(s) + 1;
	char *p = malloc(n);
	if (p) memcpy(p, s, n);
	return p;
}

static void lg_sb_append_lastmod_date(lg_sb *sb, const char *iso) {
	if (iso && strlen(iso) >= 10 &&
	    isdigit((unsigned char)iso[0]) && isdigit((unsigned char)iso[1]) &&
	    isdigit((unsigned char)iso[2]) && isdigit((unsigned char)iso[3]) &&
	    iso[4] == '-' && isdigit((unsigned char)iso[5]) && isdigit((unsigned char)iso[6]) &&
	    iso[7] == '-' && isdigit((unsigned char)iso[8]) && isdigit((unsigned char)iso[9])) {
		lg_sb_append(sb, "<lastmod>");
		lg_sb_append_n(sb, iso, 10);
		lg_sb_append(sb, "</lastmod>");
	}
}

static size_t collect_blog_entries(fb_mod_state *st, blog_entry **out_entries) {
	*out_entries = NULL;
	hw_app_pg_result res;
	memset(&res, 0, sizeof(res));
	int has_db = (st && st->host &&
	              fb_pg_exec(st->host,
	                         "SELECT slug, title, kind, summary, body_md, "
	                         "COALESCE(published_at::text, updated_at::text) "
	                         "FROM fracital_blog_posts "
	                         "WHERE published_at IS NOT NULL "
	                         "ORDER BY published_at DESC",
	                         0, NULL, &res) == 0);

	size_t static_n = sizeof(k_static_posts) / sizeof(k_static_posts[0]);
	size_t max_n = (has_db ? res.row_count : 0) + static_n;
	blog_entry *entries = calloc(max_n > 0 ? max_n : 1, sizeof(blog_entry));
	size_t count = 0;

	if (entries && has_db) {
		for (size_t i = 0; i < res.row_count; i++) {
			const char *sl = lg_cell(&res, i, 0);
			if (!sl[0]) continue;
			blog_entry *e = &entries[count++];
			e->slug = lg_strdup(sl);
			e->title = lg_strdup(lg_cell(&res, i, 1));
			e->kind = lg_strdup(lg_cell(&res, i, 2));
			e->summary = lg_strdup(lg_cell(&res, i, 3));
			e->body_md = lg_strdup(lg_cell(&res, i, 4));
			e->date = lg_strdup(lg_cell(&res, i, 5));
			make_sort_date(e->date, e->sort_date, sizeof(e->sort_date));
		}
	}
	if (has_db) fb_pg_result_free(&res);

	if (entries) {
		for (size_t s = 0; s < static_n; s++) {
			int seen = 0;
			for (size_t j = 0; j < count; j++) {
				if (entries[j].slug && strcmp(entries[j].slug, k_static_posts[s].slug) == 0) {
					seen = 1;
					break;
				}
			}
			if (seen) continue;
			blog_entry *e = &entries[count++];
			e->slug = lg_strdup(k_static_posts[s].slug);
			e->title = lg_strdup(k_static_posts[s].title);
			e->kind = lg_strdup(k_static_posts[s].kind);
			e->summary = lg_strdup(k_static_posts[s].summary);
			e->body_md = lg_strdup(k_static_posts[s].body_md);
			e->date = lg_strdup(k_static_posts[s].date);
			make_sort_date(e->date, e->sort_date, sizeof(e->sort_date));
		}
		if (count > 1) qsort(entries, count, sizeof(blog_entry), cmp_blog_desc);
	}
	*out_entries = entries;
	return count;
}

static int handle_sitemap_xml(fb_mod_state *st, const char *seo_host, int is_head,
                              hw_app_http_resp *resp) {
	blog_entry *entries = NULL;
	size_t count = collect_blog_entries(st, &entries);

	lg_sb xml;
	lg_sb_init(&xml, 2048);
	lg_sb_append(&xml,
	             "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
	             "<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n");
	lg_sb_append(&xml, "  <url><loc>https://");
	lg_sb_append_html_esc(&xml, seo_host);
	lg_sb_append(&xml, "/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n");
	lg_sb_append(&xml, "  <url><loc>https://");
	lg_sb_append_html_esc(&xml, seo_host);
	lg_sb_append(&xml, "/blog</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>\n");
	for (size_t i = 0; i < count; i++) {
		if (!entries[i].slug || !entries[i].slug[0]) continue;
		lg_sb_append(&xml, "  <url><loc>https://");
		lg_sb_append_html_esc(&xml, seo_host);
		lg_sb_append(&xml, "/blog/");
		lg_sb_append_html_esc(&xml, entries[i].slug);
		lg_sb_append(&xml, "</loc>");
		lg_sb_append_lastmod_date(&xml, entries[i].date);
		lg_sb_append(&xml, "<changefreq>monthly</changefreq><priority>0.6</priority></url>\n");
	}
	lg_sb_append(&xml, "  <url><loc>https://");
	lg_sb_append_html_esc(&xml, seo_host);
	lg_sb_append(&xml, "/tos</loc><lastmod>2026-11-17</lastmod><changefreq>yearly</changefreq><priority>0.3</priority></url>\n");
	lg_sb_append(&xml, "  <url><loc>https://");
	lg_sb_append_html_esc(&xml, seo_host);
	lg_sb_append(&xml, "/privacy</loc><lastmod>2026-11-17</lastmod><changefreq>yearly</changefreq><priority>0.3</priority></url>\n");
	lg_sb_append(&xml, "</urlset>\n");

	free_blog_entries(entries, count);

	if (xml.oom) {
		lg_sb_free(&xml);
		fb_http_set_json(resp, 500, "{\"error\":\"oom\"}");
		return 1;
	}
	fb_http_add_header(resp, "Cache-Control: public, max-age=3600");
	resp->status = 200;
	snprintf(resp->content_type, sizeof(resp->content_type), "application/xml; charset=utf-8");
	if (is_head) {
		fb_http_set_body(resp, "", 0);
	} else {
		fb_http_set_body(resp, xml.data ? xml.data : "", xml.len);
	}
	lg_sb_free(&xml);
	return 1;
}

static int handle_blog_index(fb_mod_state *st, const char *seo_host, int is_head, hw_app_http_resp *resp) {
	blog_entry *entries = NULL;
	size_t count = collect_blog_entries(st, &entries);

	lg_sb body;
	lg_sb_init(&body, 2048);
	if (count == 0) {
		lg_sb_append(&body, "<p>Nothing here yet.</p>");
	} else {
		for (size_t i = 0; i < count; i++) {
			const blog_entry *e = &entries[i];
			lg_sb_append(&body, "<article class=\"post\"><h2><a href=\"/blog/");
			lg_sb_append_html_esc(&body, e->slug ? e->slug : "");
			lg_sb_append(&body, "\">");
			lg_sb_append_html_esc(&body, e->title ? e->title : "");
			lg_sb_append(&body, "</a></h2><p class=\"meta\">");
			append_badge(&body, e->kind);
			lg_sb_append(&body, " ");
			append_date_text(&body, e->date);
			lg_sb_append(&body, "</p>");
			if (e->summary && e->summary[0]) {
				lg_sb_append(&body, "<p>");
				lg_sb_append_html_esc(&body, e->summary);
				lg_sb_append(&body, "</p>");
			}
			lg_sb_append(&body, "</article>");
		}
	}

	lg_sb page;
	lg_sb_init(&page, 4096);
	append_legal_shell_seo(&page,
	                       "Blog",
	                       "Fracital's dev log, and what changed in the Terms of Service and Privacy Policy.",
	                       "Blog",
	                       "Dev logs, and what changed in the Terms and the Privacy Policy.",
	                       body.data,
	                       seo_host,
	                       "/blog",
	                       "website",
	                       seo_host[0] ? "index, follow" : "noindex, nofollow",
	                       "Blog",
	                       NULL);
	lg_sb_free(&body);
	free_blog_entries(entries, count);

	int rc = send_html_response(resp, 200, is_head, 1, &page);
	lg_sb_free(&page);
	return rc;
}

static int handle_blog_post(fb_mod_state *st, const char *seo_host, const char *slug,
                            int is_head, hw_app_http_resp *resp) {
	if (!is_valid_blog_slug(slug)) {
		lg_sb page;
		lg_sb_init(&page, 2048);
		append_legal_shell_seo(&page,
		                       "Not found",
		                       "No such post.",
		                       "No such post",
		                       "",
		                       "<p>There's nothing at that address. <a href=\"/blog\">All posts</a>.</p>",
		                       NULL,
		                       NULL,
		                       "website",
		                       "noindex, follow",
		                       "WebPage",
		                       NULL);
		int rc = send_html_response(resp, 404, is_head, 0, &page);
		lg_sb_free(&page);
		return rc;
	}

	const char *title = NULL;
	const char *kind = NULL;
	const char *summary = NULL;
	const char *body_md = NULL;
	const char *date = NULL;

	hw_app_pg_result res;
	memset(&res, 0, sizeof(res));
	int found_db = 0;
	if (st && st->host) {
		const char *p[1] = { slug };
		if (fb_pg_exec(st->host,
		               "SELECT slug, title, kind, summary, body_md, "
		               "COALESCE(published_at::text, updated_at::text) "
		               "FROM fracital_blog_posts "
		               "WHERE slug = $1 AND published_at IS NOT NULL LIMIT 1",
		               1, p, &res) == 0 && res.row_count > 0) {
			found_db = 1;
			title = lg_cell(&res, 0, 1);
			kind = lg_cell(&res, 0, 2);
			summary = lg_cell(&res, 0, 3);
			body_md = lg_cell(&res, 0, 4);
			date = lg_cell(&res, 0, 5);
		} else {
			fb_pg_result_free(&res);
		}
	}

	if (!found_db) {
		size_t static_n = sizeof(k_static_posts) / sizeof(k_static_posts[0]);
		for (size_t i = 0; i < static_n; i++) {
			if (strcmp(slug, k_static_posts[i].slug) == 0) {
				title = k_static_posts[i].title;
				kind = k_static_posts[i].kind;
				summary = k_static_posts[i].summary;
				body_md = k_static_posts[i].body_md;
				date = k_static_posts[i].date;
				break;
			}
		}
	}

	if (!title) {
		lg_sb page;
		lg_sb_init(&page, 2048);
		append_legal_shell_seo(&page,
		                       "Not found",
		                       "No such post.",
		                       "No such post",
		                       "",
		                       "<p>There's nothing at that address. <a href=\"/blog\">All posts</a>.</p>",
		                       NULL,
		                       NULL,
		                       "website",
		                       "noindex, follow",
		                       "WebPage",
		                       NULL);
		int rc = send_html_response(resp, 404, is_head, 0, &page);
		lg_sb_free(&page);
		return rc;
	}

	lg_sb meta;
	lg_sb_init(&meta, 128);
	append_badge(&meta, kind);
	lg_sb_append(&meta, " ");
	append_date_text(&meta, date);

	lg_sb body;
	lg_sb_init(&body, 2048);
	render_markdown_html(&body, body_md);
	lg_sb_append(&body, "<p class=\"back\"><a href=\"/blog\">\xe2\x86\x90 All posts</a></p>");

	char canon_path[128];
	snprintf(canon_path, sizeof(canon_path), "/blog/%s", slug);

	lg_sb page;
	lg_sb_init(&page, 4096);
	append_legal_shell_seo(&page,
	                       title,
	                       (summary && summary[0]) ? summary : title,
	                       title,
	                       meta.data,
	                       body.data,
	                       seo_host,
	                       canon_path,
	                       "article",
	                       seo_host[0] ? "index, follow" : "noindex, nofollow",
	                       "BlogPosting",
	                       date);

	lg_sb_free(&meta);
	lg_sb_free(&body);
	if (found_db) fb_pg_result_free(&res);

	int rc = send_html_response(resp, 200, is_head, 1, &page);
	lg_sb_free(&page);
	return rc;
}

/* ---- HTTP entry point ---- */

int fb_legal_on_http(fb_mod_state *st, const hw_app_http_req *req, hw_app_http_resp *resp) {
	if (!st || !req || !resp || !req->path || !req->method) return 0;

	int is_get = (strcasecmp(req->method, "GET") == 0);
	int is_head = (strcasecmp(req->method, "HEAD") == 0);
	if (!is_get && !is_head) return 0;

	const char *path = req->path;
	int is_sitemap = (strcmp(path, "/sitemap.xml") == 0);
	int is_privacy = (strcmp(path, "/privacy") == 0);
	int is_tos = (strcmp(path, "/tos") == 0);
	int is_terms = (strcmp(path, "/terms") == 0);
	int is_blog = (strcmp(path, "/blog") == 0);
	int is_blog_post = (strncmp(path, "/blog/", 6) == 0 && path[6] != '\0' && strchr(path + 6, '/') == NULL);

	if (!is_sitemap && !is_privacy && !is_tos && !is_terms && !is_blog && !is_blog_post) return 0;

	/* Critical cloak invariant: never reveal Fracital on decoy/unknown hosts. */
	if (!fb_is_direct_host(req)) return 0;

	char seo_host[64] = "";
	int has_seo_host = (lg_canonical_seo_host(req, seo_host, sizeof(seo_host)) == 0);

	if (is_sitemap) {
		if (!has_seo_host) return 0;
		return handle_sitemap_xml(st, seo_host, is_head, resp);
	}

	if (is_terms) {
		resp->status = 301;
		fb_http_add_header(resp, "Location: /tos");
		fb_http_set_body(resp, "", 0);
		return 1;
	}

	if (is_privacy || is_tos) {
		lg_sb body;
		lg_sb_init(&body, is_privacy ? 8192 : 6144);
		if (is_privacy) {
			lg_sb_append_arr(&body, k_legal_privacy, sizeof(k_legal_privacy) / sizeof(k_legal_privacy[0]));
		} else {
			lg_sb_append_arr(&body, k_legal_tos, sizeof(k_legal_tos) / sizeof(k_legal_tos[0]));
		}

		lg_sb page;
		lg_sb_init(&page, 12288);
		append_legal_shell_seo(&page,
		                       is_privacy ? "Privacy Policy" : "Terms of Service",
		                       is_privacy ? "Fracital's Privacy Policy." : "Fracital's Terms of Service.",
		                       is_privacy ? "Privacy Policy" : "Terms of Service",
		                       "Effective November 17, 2026",
		                       body.data,
		                       has_seo_host ? seo_host : NULL,
		                       is_privacy ? "/privacy" : "/tos",
		                       "website",
		                       has_seo_host ? "index, follow" : "noindex, nofollow",
		                       "WebPage",
		                       "2026-11-17T00:00:00Z");
		lg_sb_free(&body);

		int rc = send_html_response(resp, 200, is_head, 1, &page);
		lg_sb_free(&page);
		return rc;
	}

	if (is_blog) return handle_blog_index(st, has_seo_host ? seo_host : "", is_head, resp);
	return handle_blog_post(st, has_seo_host ? seo_host : "", path + 6, is_head, resp);
}
