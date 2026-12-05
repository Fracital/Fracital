/**
 * Smart STomp ad-replacement & bullshit-blocker rules + stealth ad-SDK shims.
 *
 * Strategy:
 * - Non-replaceable garbage (popunders, trackers, anti-adblock snitches like Admiral,
 *   Taboola/Outbrain spam, autoplay video-ad waterfalls, and bid-auction bloat) is
 *   blocked outright in STomp's service worker (0 ms, never hits upstream).
 * - Replaceable display-ad SDKs (GPT, AdSense, Prebid, Amazon APS, publisher wrappers)
 *   are answered with empty `200 OK` in replace mode while our `hooks.init.post`
 *   stealth shims satisfy the page's APIs (`googletag`, `adsbygoogle`, `pbjs`, `apstag`),
 *   fire `slotRenderEnded` / `impressionViewable` so anti-adblockers stay asleep, and
 *   mark every declared slot (`data-rs="wxh"`) so `attachAdSwap` renders our RevIQ ad.
 * - When the user turns on Fracital's Ad Blocker extension, replaceable SDKs switch
 *   to `"block"` too and `attachAdSwap` tears down all RevIQ overlays.
 */
import type { RequestRule } from "@sysce/stomp";

const hostGlob = (host: string, path = "/*") => `http{s}?://{*.}?${host}${path}`;

/** Replaceable display-ad SDK script patterns: 200-shimmed in replace mode, blocked in adblock mode. */
export const REPLACEABLE_SDK_PATTERNS: readonly string[] = [
	hostGlob("securepubads.g.doubleclick.net", "/tag/js/gpt.js*"),
	hostGlob("securepubads.g.doubleclick.net", "/pagead/managed/js/gpt/*"),
	hostGlob("googletagservices.com", "/tag/js/gpt.js*"),
	hostGlob("pagead2.googlesyndication.com", "/pagead/js/adsbygoogle.js*"),
	hostGlob("amazon-adsystem.com", "/aax2/apstag.js*"),
	hostGlob("cdn.prebid.org"),
	hostGlob("pub.network"),
	hostGlob("ezodn.com"),
	hostGlob("ezojs.com"),
	hostGlob("s.nitropay.com"),
	hostGlob("scripts.mediavine.com"),
	hostGlob("ads.adthrive.com"),
	hostGlob("cdn.intergient.com"),
];

/** Non-replaceable popunders, trackers, anti-adblockers, video-ad waterfalls, and bid auctions: always blocked. */
export const BULLSHIT_BLOCK_PATTERNS: readonly string[] = [
	// Anti-adblock walls & snitch scripts (Admiral / BlockAdBlock / FundingChoices)
	hostGlob("yetiminis.com"),
	hostGlob("getadmiral.com"),
	hostGlob("admiral.com"),
	hostGlob("blockadblock.com"),
	hostGlob("fuckadblock.com"),
	hostGlob("fundingchoicesmessages.google.com"),
	hostGlob("error-report.com"),
	hostGlob("btloader.com"),
	// Popunders & redirect spam
	hostGlob("popads.net"),
	hostGlob("popcash.net"),
	hostGlob("propellerads.com"),
	hostGlob("adsterra.com"),
	hostGlob("highrevenueformat.com"),
	hostGlob("exoclick.com"),
	hostGlob("juicyads.com"),
	hostGlob("trafficjunky.com"),
	hostGlob("hilltopads.net"),
	hostGlob("onclickalgo.com"),
	hostGlob("monetag.com"),
	hostGlob("acscdn.com"),
	hostGlob("tsyndicate.com"),
	hostGlob("realsrv.com"),
	hostGlob("adcash.com"),
	hostGlob("mgid.com"),
	hostGlob("revcontent.com"),
	// Native spam widgets & autoplay video-ad waterfalls
	hostGlob("taboola.com"),
	hostGlob("outbrain.com"),
	hostGlob("zergnet.com"),
	hostGlob("connatix.com"),
	hostGlob("primis.tech"),
	hostGlob("anyclip.com"),
	hostGlob("aniview.com"),
	hostGlob("brid.tv"),
	hostGlob("imasdk.googleapis.com"),
	// YouTube first-party video-ad endpoints & tracking
	hostGlob("youtube.com", "/pagead/*"),
	hostGlob("youtube.com", "/ptracking*"),
	hostGlob("youtube.com", "/api/stats/ads*"),
	hostGlob("youtube.com", "/get_midroll_info*"),
	hostGlob("youtube.com", "/pcs/activeview*"),
	hostGlob("youtube.com", "/youtubei/v1/ad_break*"),
	hostGlob("googleads.g.doubleclick.net"),
	hostGlob("static.doubleclick.net"),
	hostGlob("pagead2.googlesyndication.com", "/pagead/gen_204*"),
	hostGlob("pagead2.googlesyndication.com", "/pcs/*"),
	// Ad-auction / bid / viewability / telemetry bloat
	hostGlob("doubleclick.net", "/gampad/*"),
	hostGlob("doubleclick.net", "/pcs/*"),
	hostGlob("pubads.g.doubleclick.net"),
	hostGlob("googlesyndication.com", "/safeframe/*"),
	hostGlob("googleadservices.com"),
	hostGlob("adservice.google.com"),
	hostGlob("2mdn.net"),
	hostGlob("adnxs.com"),
	hostGlob("rubiconproject.com"),
	hostGlob("pubmatic.com"),
	hostGlob("openx.net"),
	hostGlob("casalemedia.com"),
	hostGlob("criteo.com"),
	hostGlob("criteo.net"),
	hostGlob("moatads.com"),
	hostGlob("doubleverify.com"),
	hostGlob("adsafeprotected.com"),
	hostGlob("scorecardresearch.com"),
	hostGlob("quantserve.com"),
	hostGlob("chartbeat.com"),
	hostGlob("hotjar.com"),
	hostGlob("fullstory.com"),
	hostGlob("mouseflow.com"),
	hostGlob("clarity.ms"),
	hostGlob("smartadserver.com"),
	hostGlob("3lift.com"),
	hostGlob("undertone.com"),
	hostGlob("gumgum.com"),
	hostGlob("creativecdn.com"),
	hostGlob("dotomi.com"),
	hostGlob("contextweb.com"),
	hostGlob("presage.io"),
	hostGlob("postrelease.com"),
	hostGlob("trustedstack.com"),
	hostGlob("amazon-adsystem.com", "/ecm*"),
];

/** Builds STomp RequestRule entries for either smart replace mode or full adblock mode. */
export function buildStompAdRules(adblockEnabled: boolean): RequestRule[] {
	const sdkAction = adblockEnabled ? ("block" as const) : ({ status: 200 } as const);
	const rules: RequestRule[] = [];
	for (const url of REPLACEABLE_SDK_PATTERNS) {
		rules.push({ match: { url }, action: sdkAction });
	}
	for (const url of BULLSHIT_BLOCK_PATTERNS) {
		rules.push({ match: { url }, action: "block" });
	}
	return rules;
}

/**
 * Runs via STomp `hooks.init.post` inside every top-level proxied document before page scripts execute.
 * Installs lightweight stealth shims for GPT (`googletag`), AdSense (`adsbygoogle`), Prebid (`pbjs`),
 * and Amazon APS (`apstag`), marks every declared ad container with `data-rs="wxh"`, and emits
 * `CustomEvent("__rs")` so `attachAdSwap` mounts our RevIQ creative immediately.
 */
export const AD_SHIM_HOOK_SOURCE = `
try{
var ctx=arguments[0];
if(!ctx||!ctx.isTop||ctx.nested||ctx.kind!=="document")return;
var w=ctx.window||this||globalThis;
if(w.__rsInit)return;
w.__rsInit=1;

// Anti-adblock canary globals expected by common detection scripts.
try{w.canRunAds=true;w.isAdBlockActive=false;w.adblock=false;}catch(e){}

var STD=[[728,90],[970,250],[970,90],[300,600],[300,250],[336,280],[320,100],[320,50],[160,600],[120,600],[468,60],[250,250]];
function pickSize(raw){
	var list=[];
	if(Array.isArray(raw)){
		if(typeof raw[0]==="number"&&typeof raw[1]==="number")list.push([raw[0],raw[1]]);
		else for(var i=0;i<raw.length;i++){
			var s=raw[i];
			if(Array.isArray(s)&&typeof s[0]==="number"&&typeof s[1]==="number")list.push([s[0],s[1]]);
		}
	}
	for(var j=0;j<STD.length;j++){
		for(var k=0;k<list.length;k++){
			if(list[k][0]===STD[j][0]&&list[k][1]===STD[j][1])return list[k];
		}
	}
	for(var m=0;m<list.length;m++){
		if(list[m][0]>=120&&list[m][1]>=50)return list[m];
	}
	return [300,250];
}

function markEl(el,size){
	if(!el||!el.setAttribute)return;
	var sz=size||[300,250];
	el.setAttribute("data-rs",sz[0]+"x"+sz[1]);
	// Do NOT force display/minHeight here: attachAdSwap checks adblock/premium live and only
	// reveals slots it actually fills with a RevIQ creative, preventing blank empty holes.
	try{w.dispatchEvent(new CustomEvent("__rs",{detail:{w:sz[0],h:sz[1]}}));}catch(e){}
}

// 1. Google Publisher Tag (googletag) shim
var slotsById=Object.create(null);
var allSlots=[];
var pubListeners=Object.create(null);
function emitPub(type,ev){
	var arr=pubListeners[type];
	if(!arr)return;
	for(var i=0;i<arr.length;i++){try{arr[i](ev);}catch(e){}}
}
function makeSlot(path,sizes,divId){
	var size=pickSize(sizes);
	var targeting=Object.create(null);
	var slot={
		_path:path,_sizes:sizes,_size:size,_divId:divId,
		addService:function(){return slot;},
		defineSizeMapping:function(){return slot;},
		setTargeting:function(k,v){targeting[k]=v;return slot;},
		clearTargeting:function(k){if(k)delete targeting[k];else targeting=Object.create(null);return slot;},
		getTargeting:function(k){return targeting[k]||[];},
		getTargetingKeys:function(){return Object.keys(targeting);},
		setCollapseEmptyDiv:function(){return slot;},
		setForceSafeFrame:function(){return slot;},
		setSafeFrameConfig:function(){return slot;},
		setClickUrl:function(){return slot;},
		setCategoryExclusion:function(){return slot;},
		getSlotElementId:function(){return divId||"";},
		getAdUnitPath:function(){return path||"";},
		getSizes:function(){return [{getWidth:function(){return size[0];},getHeight:function(){return size[1];}}];},
		getResponseInformation:function(){return {advertiserId:1,campaignId:1,creativeId:1,lineItemId:1,sourceAgnosticCreativeId:1,sourceAgnosticLineItemId:1};}
	};
	if(divId)slotsById[divId]=slot;
	allSlots.push(slot);
	return slot;
}
function renderSlot(slot){
	if(!slot)return;
	var el=slot._divId&&w.document?w.document.getElementById(slot._divId):null;
	if(el)markEl(el,slot._size);
	setTimeout(function(){
		emitPub("slotRenderEnded",{slot:slot,isEmpty:false,size:slot._size,serviceName:"publisher_ads",advertiserId:1,campaignId:1,creativeId:1,lineItemId:1});
		emitPub("slotOnload",{slot:slot,serviceName:"publisher_ads"});
		emitPub("impressionViewable",{slot:slot,serviceName:"publisher_ads"});
	},30);
}
var pubadsObj={
	addEventListener:function(t,fn){if(typeof fn==="function")(pubListeners[t]=pubListeners[t]||[]).push(fn);return pubadsObj;},
	removeEventListener:function(t,fn){var a=pubListeners[t];if(a){var i=a.indexOf(fn);if(i>=0)a.splice(i,1);}return pubadsObj;},
	enableSingleRequest:function(){return true;},
	enableAsyncRendering:function(){return true;},
	collapseEmptyDivs:function(){return true;},
	disableInitialLoad:function(){return pubadsObj;},
	isInitialLoadDisabled:function(){return false;},
	setTargeting:function(){return pubadsObj;},
	clearTargeting:function(){return pubadsObj;},
	setPrivacySettings:function(){return pubadsObj;},
	setRequestNonPersonalizedAds:function(){return pubadsObj;},
	setCentering:function(){return pubadsObj;},
	setForceSafeFrame:function(){return pubadsObj;},
	setSafeFrameConfig:function(){return pubadsObj;},
	setPublisherProvidedId:function(){return pubadsObj;},
	setCookieOptions:function(){return pubadsObj;},
	updateCorrelator:function(){return pubadsObj;},
	getSlots:function(){return allSlots.slice();},
	refresh:function(list){var arr=list&&list.length?list:allSlots;for(var i=0;i<arr.length;i++)renderSlot(arr[i]);return pubadsObj;},
	clear:function(){return true;}
};
var gt=w.googletag||{};
var prevCmd=Array.isArray(gt.cmd)?gt.cmd.slice():[];
var runCmd=function(fn){if(typeof fn==="function")setTimeout(function(){try{fn();}catch(e){}},0);};
gt.apiReady=true;
gt.pubadsReady=true;
gt.cmd={push:function(){for(var i=0;i<arguments.length;i++)runCmd(arguments[i]);return 0;}};
gt.pubads=function(){return pubadsObj;};
gt.companionAds=function(){return pubadsObj;};
gt.content=function(){return pubadsObj;};
gt.defineSlot=function(path,sizes,divId){return makeSlot(path,sizes,divId);};
gt.defineOutOfPageSlot=function(path,divId){return makeSlot(path,[300,250],divId);};
gt.enableServices=function(){};
gt.display=function(divOrSlot){
	var slot=typeof divOrSlot==="string"?slotsById[divOrSlot]:divOrSlot;
	if(!slot&&typeof divOrSlot==="string"){
		var el=w.document&&w.document.getElementById(divOrSlot);
		if(el)markEl(el,[300,250]);
		return;
	}
	renderSlot(slot);
};
gt.destroySlots=function(){allSlots.length=0;slotsById=Object.create(null);return true;};
gt.sizeMapping=function(){var m=[];var b={addSize:function(v,s){m.push([v,s]);return b;},build:function(){return m;}};return b;};
gt.setAdIframeTitle=function(){};
gt.enums={OutOfPageFormat:{INTERSTITIAL:5,TOP_ANCHOR:2,BOTTOM_ANCHOR:3,REWARDED:4}};
w.googletag=gt;
for(var ci=0;ci<prevCmd.length;ci++)runCmd(prevCmd[ci]);

// 2. Google AdSense (adsbygoogle) shim
var adsArr=Array.isArray(w.adsbygoogle)?w.adsbygoogle:[];
function claimNextAdsense(){
	if(!w.document)return;
	var ins=w.document.querySelectorAll("ins.adsbygoogle:not([data-adsbygoogle-status])");
	for(var i=0;i<ins.length;i++){
		var el=ins[i];
		el.setAttribute("data-adsbygoogle-status","done");
		var r=el.getBoundingClientRect();
		var sw=parseInt(el.style.width,10)||Math.round(r.width)||300;
		var sh=parseInt(el.style.height,10)||Math.round(r.height)||250;
		markEl(el,[sw>=120?sw:300,sh>=50?sh:250]);
		break;
	}
}
adsArr.loaded=true;
adsArr.push=function(){setTimeout(claimNextAdsense,0);return adsArr.length;};
w.adsbygoogle=adsArr;

// 3. Prebid.js (pbjs) shim — resolves bids immediately so pages proceed to googletag.display()
var pb=w.pbjs||{};
var prevPbQue=(Array.isArray(pb.que)?pb.que:[]).concat(Array.isArray(pb.cmd)?pb.cmd:[]);
var pbRun=function(fn){if(typeof fn==="function")setTimeout(function(){try{fn();}catch(e){}},0);};
pb.libLoaded=true;
pb.installedModules=["gptPreAuction"];
pb.adUnits=pb.adUnits||[];
pb.que={push:function(){for(var i=0;i<arguments.length;i++)pbRun(arguments[i]);return 0;}};
pb.cmd=pb.que;
pb.addAdUnits=function(u){if(Array.isArray(u))pb.adUnits=pb.adUnits.concat(u);else if(u)pb.adUnits.push(u);};
pb.removeAdUnit=function(){};
pb.requestBids=function(o){if(o&&typeof o.bidsBackHandler==="function")setTimeout(function(){try{o.bidsBackHandler({});}catch(e){}},0);};
pb.setTargetingForGPTAsync=function(){};
pb.setConfig=function(){};
pb.getConfig=function(){return {};};
pb.onEvent=function(){};
pb.offEvent=function(){};
pb.getBidResponses=function(){return {};};
pb.getHighestCpmBids=function(){return [];};
w.pbjs=pb;
for(var pi=0;pi<prevPbQue.length;pi++)pbRun(prevPbQue[pi]);

// 4. Amazon APS (apstag) shim — resolves fetchBids immediately
var aps=w.apstag||{};
aps.init=function(){};
aps.fetchBids=function(opts,cb){
	if(opts&&Array.isArray(opts.slots)){
		for(var i=0;i<opts.slots.length;i++){
			var s=opts.slots[i];
			if(s&&s.slotID&&!slotsById[s.slotID])makeSlot(s.slotName||s.slotID,s.sizes,s.slotID);
		}
	}
	if(typeof cb==="function")setTimeout(function(){try{cb([]);}catch(e){}},0);
};
aps.setDisplayBids=function(){};
aps.targetingKeys=function(){return [];};
w.apstag=aps;

// 5. YouTube video-ad blocker + sidebar/banner RevIQ display slot replacer
var host="";
try{host=(ctx.origin?new URL(ctx.origin).hostname:"")||(w.location&&w.location.hostname)||"";}catch(e){}
if(/(^|\.)youtube\.com$/i.test(host)){
	var stripYt=function(o){
		if(!o||typeof o!=="object")return o;
		try{
			if(o.adPlacements)o.adPlacements=[];
			if(o.playerAds)o.playerAds=[];
			if(o.adSlots)o.adSlots=[];
			if(o.adBreakHeartbeatParams)delete o.adBreakHeartbeatParams;
			if(o.auxiliaryUi&&o.auxiliaryUi.messageRenderers&&o.auxiliaryUi.messageRenderers.enforcementMessageViewModel){
				delete o.auxiliaryUi.messageRenderers.enforcementMessageViewModel;
			}
		}catch(e){}
		return o;
	};
	var _ytpr=stripYt(w.ytInitialPlayerResponse);
	try{
		Object.defineProperty(w,"ytInitialPlayerResponse",{
			configurable:true,
			get:function(){return _ytpr;},
			set:function(v){_ytpr=stripYt(v);}
		});
	}catch(e){}

	// Strip adPlacements/playerAds/adSlots from SPA /youtubei/v1/player and /next responses
	if(typeof w.fetch==="function"){
		var origFetch=w.fetch;
		w.fetch=function(input,init){
			var url=typeof input==="string"?input:(input&&input.url)||"";
			var p=origFetch.apply(this,arguments);
			if(url.indexOf("/youtubei/v1/player")===-1&&url.indexOf("/youtubei/v1/next")===-1)return p;
			return p.then(function(res){
				try{
					var ct=(res.headers&&res.headers.get("content-type"))||"";
					if(ct.indexOf("json")===-1)return res;
					return res.clone().json().then(function(data){
						stripYt(data);
						if(data&&data.playerResponse)stripYt(data.playerResponse);
						var hdrs=new Headers(res.headers);
						hdrs.delete("content-length");
						return new Response(JSON.stringify(data),{status:res.status,statusText:res.statusText,headers:hdrs});
					}).catch(function(){return res;});
				}catch(e){return res;}
			});
		};
	}

	// Safety net: instantly skip/mute any stitched ad that slips past player JSON stripping,
	// restoring the user's mute state once the real video resumes. Uses a class-only
	// MutationObserver on #movie_player instead of a permanent 400ms poll.
	var savedMuted=null;
	var adSkipTimer=0;
	var kickYtAd=function(){
		try{
			var d=w.document;
			if(!d)return;
			var player=d.querySelector(".html5-video-player.ad-showing");
			if(player){
				var v=player.querySelector("video");
				if(v){
					if(savedMuted===null)savedMuted=v.muted;
					v.muted=true;
					if(isFinite(v.duration)&&v.duration>0&&v.currentTime<v.duration-0.1){
						v.currentTime=v.duration;
					}
				}
				var btn=player.querySelector(".ytp-skip-ad-button,.ytp-ad-skip-button,.ytp-ad-skip-button-modern,.ytp-ad-overlay-close-button");
				if(btn&&typeof btn.click==="function")btn.click();
				if(!adSkipTimer)adSkipTimer=w.setInterval(kickYtAd,250);
			}else{
				if(adSkipTimer){w.clearInterval(adSkipTimer);adSkipTimer=0;}
				if(savedMuted!==null){
					var mv=d.querySelector(".html5-video-player video");
					if(mv)mv.muted=savedMuted;
					savedMuted=null;
				}
			}
		}catch(e){}
	};
	var markYtSlots=function(){
		try{
			var d=w.document;
			if(!d)return;
			var side=d.getElementById("player-ads");
			if(side&&!side.getAttribute("data-rs")){
				markEl(side,[300,250]);
			}
			var mast=d.getElementById("masthead-ad");
			if(mast&&!mast.getAttribute("data-rs")){
				markEl(mast,[728,90]);
			}
			var slots=d.querySelectorAll("ytd-ad-slot-renderer:not([data-rs]),ytd-companion-slot-renderer:not([data-rs])");
			for(var i=0;i<slots.length&&i<2;i++){
				markEl(slots[i],[300,250]);
			}
		}catch(e){}
	};
	var watchedPlayer=null;
	var watchPlayer=function(){
		try{
			var d=w.document;
			var mp=d&&(d.getElementById("movie_player")||d.querySelector(".html5-video-player"));
			if(!mp||mp===watchedPlayer)return;
			watchedPlayer=mp;
			new w.MutationObserver(kickYtAd).observe(mp,{attributes:true,attributeFilter:["class"]});
			kickYtAd();
		}catch(e){}
	};
	var bootYtDom=function(){
		watchPlayer();
		markYtSlots();
		w.setTimeout(function(){watchPlayer();markYtSlots();},1500);
		w.setTimeout(function(){watchPlayer();markYtSlots();},4000);
	};
	if(w.document&&w.document.readyState==="loading"){
		w.addEventListener("DOMContentLoaded",bootYtDom,{once:true});
	}else{
		setTimeout(bootYtDom,0);
	}
	w.addEventListener("yt-navigate-finish",function(){setTimeout(function(){watchPlayer();markYtSlots();},500);});
}
}catch(e){}
`;
