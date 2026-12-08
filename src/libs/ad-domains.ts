/**
 * Ad-network hostnames allowed to ride holyWisp's transparent HTTP/S streams
 * (Wisp v2 extension 0xE5, stream type 0x04). Shared between the server
 * (RELAY_OPTIONS.transparentDomains in src/server/relay-gate.ts) and the
 * dedicated STomp ad controller (src/libs/stompAds.ts).
 *
 * Normal user browsing tabs never configure transparentDomains and stay
 * end-to-end encrypted over Epoxy TCP/UDP streams.
 */
export const AD_TRANSPARENT_DOMAINS: string[] = [
	// RevIQ core, CMP, and fraud telemetry
	"rev.iq",
	"*.rev.iq",
	"*.r9x.in",
	"gvl.inth.app",
	"user.consent.rocks",
	"*.escalated.io",
	// Google Ad Manager, GPT, IMA video, SafeFrame, SODAR active view
	"*.doubleclick.net",
	"googlesyndication.com",
	"*.googlesyndication.com",
	"*.googleadservices.com",
	"*.googletagservices.com",
	"*.adtrafficquality.google",
	"imasdk.googleapis.com",
	"*.2mdn.net",
	// RevIQ Prebid bidders and ID sync hosts
	"*.risecodes.com",
	"*.onlinemediasolutions.com",
	"*.pubx.ai",
	"*.pubmatic.com",
	"*.openx.net",
	"*.adnxs.com",
	"*.adnxs-simple.com",
	"*.3lift.com",
	"*.criteo.com",
	"*.criteo.net",
	"*.rlcdn.com",
	"id5-sync.com",
	"*.id5-sync.com",
	"*.adsrvr.org",
	"*.media.net",
	"*.gumgum.com",
	"*.inmobi.com",
	"*.missena.io",
	"*.sparteo.com",
	"*.smilewanted.com",
	"*.trustedstack.com",
	"*.richaudience.com",
	"*.nexx360.io",
	"*.omni-dex.io",
	"*.servenobids.com",
	"*.yellowblue.io",
	"*.dotomi.com",
	"*.cootlogix.com",
	"*.marphezis.com",
	"*.bbvms.com",
	"bids.ws",
	"*.bids.ws",
	"*.genieesspv.jp",
	"*.gssprt.jp",
	"*.iionads.com",
	"*.apester.com",
	// Major ad creative & SSP CDNs (prevents broken <img alt="Advertisement"> creatives in 0xE5 mode)
	"*.amazon-adsystem.com",
	"*.rubiconproject.com",
	"*.casalemedia.com",
	"*.indexww.com",
	"*.flashtalking.com",
	"*.adform.net",
	"*.serving-sys.com",
	"*.sharethrough.com",
	"*.smartadserver.com",
	"*.yieldmo.com",
	"*.kargo.com",
	"*.adroll.com",
	"*.stackadapt.com",
];
