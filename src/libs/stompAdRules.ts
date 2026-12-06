/**
 * Pure STomp ad-replacement rules, synthetic SDK JS shims, and slot-kind mapping.
 * Kept free of browser/Vite-define dependencies so it is unit-testable in Node
 * and avoids circular imports with `stompEngine.ts` / `stompAds.ts`.
 */
import type { AdSlotKind, RequestRule } from "@sysce/stomp";
import type { RevSlotKind } from "./adSwapMatch";

const JS_CT = "application/javascript; charset=utf-8";
const hostGlob = (host: string, path = "/*") => `http{s}?://{*.}?${host}${path}`;

/** Lightweight GPT shim served directly by STomp's SW when a page requests gpt.js. */
export const GPT_SHIM_JS = `(function(){
var w=window;if(w.__frGpt)return;w.__frGpt=1;
try{w.canRunAds=true;w.isAdBlockActive=false;w.adblock=false;}catch(e){}
var slotsById=Object.create(null),allSlots=[],pubListeners=Object.create(null);
function emit(t,ev){var a=pubListeners[t];if(!a)return;for(var i=0;i<a.length;i++){try{a[i](ev);}catch(e){}}}
function firstSize(raw){
	if(Array.isArray(raw)){
		if(typeof raw[0]==="number"&&typeof raw[1]==="number")return [raw[0],raw[1]];
		for(var i=0;i<raw.length;i++){if(Array.isArray(raw[i])&&typeof raw[i][0]==="number"&&typeof raw[i][1]==="number")return raw[i];}
	}
	return [300,250];
}
function makeSlot(path,sizes,divId){
	var sz=firstSize(sizes),tg=Object.create(null);
	var s={
		_size:sz,_divId:divId,
		addService:function(){return s;},defineSizeMapping:function(){return s;},
		setTargeting:function(k,v){tg[k]=v;return s;},
		clearTargeting:function(k){if(k)delete tg[k];else tg=Object.create(null);return s;},
		getTargeting:function(k){return tg[k]||[];},getTargetingKeys:function(){return Object.keys(tg);},
		setCollapseEmptyDiv:function(){return s;},setForceSafeFrame:function(){return s;},
		setSafeFrameConfig:function(){return s;},setClickUrl:function(){return s;},
		setCategoryExclusion:function(){return s;},
		getSlotElementId:function(){return divId||"";},getAdUnitPath:function(){return path||"";},
		getSizes:function(){return [{getWidth:function(){return sz[0];},getHeight:function(){return sz[1];}}];},
		getResponseInformation:function(){return {advertiserId:1,campaignId:1,creativeId:1,lineItemId:1,sourceAgnosticCreativeId:1,sourceAgnosticLineItemId:1};}
	};
	if(divId)slotsById[divId]=s;
	allSlots.push(s);
	return s;
}
function render(s){
	if(!s)return;
	setTimeout(function(){
		emit("slotRenderEnded",{slot:s,isEmpty:false,size:s._size,serviceName:"publisher_ads",advertiserId:1,campaignId:1,creativeId:1,lineItemId:1});
		emit("slotOnload",{slot:s,serviceName:"publisher_ads"});
		emit("impressionViewable",{slot:s,serviceName:"publisher_ads"});
	},30);
}
var pubads={
	addEventListener:function(t,fn){if(typeof fn==="function")(pubListeners[t]=pubListeners[t]||[]).push(fn);return pubads;},
	removeEventListener:function(t,fn){var a=pubListeners[t];if(a){var i=a.indexOf(fn);if(i>=0)a.splice(i,1);}return pubads;},
	enableSingleRequest:function(){return true;},enableAsyncRendering:function(){return true;},
	collapseEmptyDivs:function(){return true;},disableInitialLoad:function(){return pubads;},
	isInitialLoadDisabled:function(){return false;},setTargeting:function(){return pubads;},
	clearTargeting:function(){return pubads;},setPrivacySettings:function(){return pubads;},
	setRequestNonPersonalizedAds:function(){return pubads;},setCentering:function(){return pubads;},
	setForceSafeFrame:function(){return pubads;},setSafeFrameConfig:function(){return pubads;},
	setPublisherProvidedId:function(){return pubads;},setCookieOptions:function(){return pubads;},
	updateCorrelator:function(){return pubads;},getSlots:function(){return allSlots.slice();},
	refresh:function(list){var arr=list&&list.length?list:allSlots;for(var i=0;i<arr.length;i++)render(arr[i]);return pubads;},
	clear:function(){return true;}
};
var gt=w.googletag||{},prev=Array.isArray(gt.cmd)?gt.cmd.slice():[];
var run=function(fn){if(typeof fn==="function")setTimeout(function(){try{fn();}catch(e){}},0);};
gt.apiReady=true;gt.pubadsReady=true;
gt.cmd={push:function(){for(var i=0;i<arguments.length;i++)run(arguments[i]);return 0;}};
gt.pubads=function(){return pubads;};gt.companionAds=function(){return pubads;};gt.content=function(){return pubads;};
gt.defineSlot=function(p,sz,id){return makeSlot(p,sz,id);};
gt.defineOutOfPageSlot=function(p,id){return makeSlot(p,[300,250],id);};
gt.enableServices=function(){};
gt.display=function(x){var s=typeof x==="string"?slotsById[x]:x;if(s)render(s);};
gt.destroySlots=function(){allSlots.length=0;slotsById=Object.create(null);return true;};
gt.sizeMapping=function(){var m=[],b={addSize:function(v,s){m.push([v,s]);return b;},build:function(){return m;}};return b;};
gt.setAdIframeTitle=function(){};
gt.enums={OutOfPageFormat:{INTERSTITIAL:5,TOP_ANCHOR:2,BOTTOM_ANCHOR:3,REWARDED:4}};
w.googletag=gt;
for(var i=0;i<prev.length;i++)run(prev[i]);
})();`;

/** Lightweight AdSense shim served when a page requests adsbygoogle.js. */
export const ADSENSE_SHIM_JS = `(function(){
var w=window;if(w.__frAs)return;w.__frAs=1;
try{w.canRunAds=true;w.isAdBlockActive=false;w.adblock=false;}catch(e){}
var arr=Array.isArray(w.adsbygoogle)?w.adsbygoogle:[];
function claim(){
	var ins=document.querySelectorAll("ins.adsbygoogle:not([data-adsbygoogle-status])");
	for(var i=0;i<ins.length;i++){ins[i].setAttribute("data-adsbygoogle-status","done");break;}
}
arr.loaded=true;
arr.push=function(){setTimeout(claim,0);return arr.length;};
w.adsbygoogle=arr;
claim();
})();`;

/** Lightweight Prebid.js shim so header-bidding pages proceed cleanly to googletag.display(). */
export const PREBID_SHIM_JS = `(function(){
var w=window;if(w.__frPb)return;w.__frPb=1;
var pb=w.pbjs||{},prev=(Array.isArray(pb.que)?pb.que:[]).concat(Array.isArray(pb.cmd)?pb.cmd:[]);
var run=function(fn){if(typeof fn==="function")setTimeout(function(){try{fn();}catch(e){}},0);};
pb.libLoaded=true;pb.installedModules=["gptPreAuction"];pb.adUnits=pb.adUnits||[];
pb.que={push:function(){for(var i=0;i<arguments.length;i++)run(arguments[i]);return 0;}};
pb.cmd=pb.que;
pb.addAdUnits=function(u){if(Array.isArray(u))pb.adUnits=pb.adUnits.concat(u);else if(u)pb.adUnits.push(u);};
pb.removeAdUnit=function(){};
pb.requestBids=function(o){if(o&&typeof o.bidsBackHandler==="function")setTimeout(function(){try{o.bidsBackHandler({});}catch(e){}},0);};
pb.setTargetingForGPTAsync=function(){};pb.setConfig=function(){};pb.getConfig=function(){return {};};
pb.onEvent=function(){};pb.offEvent=function(){};
pb.getBidResponses=function(){return {};};pb.getHighestCpmBids=function(){return [];};
w.pbjs=pb;
for(var i=0;i<prev.length;i++)run(prev[i]);
})();`;

/** Lightweight Amazon APS shim so apstag.fetchBids() resolves immediately. */
export const APSTAG_SHIM_JS = `(function(){
var w=window;if(w.__frAps)return;w.__frAps=1;
var aps=w.apstag||{};
aps.init=function(){};
aps.fetchBids=function(_opts,cb){if(typeof cb==="function")setTimeout(function(){try{cb([]);}catch(e){}},0);};
aps.setDisplayBids=function(){};aps.targetingKeys=function(){return [];};
w.apstag=aps;
})();`;

export const REPLACEABLE_SDK_RULES: readonly { url: string; body: string }[] = [
	{ url: hostGlob("securepubads.g.doubleclick.net", "/tag/js/gpt.js*"), body: GPT_SHIM_JS },
	{ url: hostGlob("securepubads.g.doubleclick.net", "/pagead/managed/js/gpt/*"), body: GPT_SHIM_JS },
	{ url: hostGlob("googletagservices.com", "/tag/js/gpt.js*"), body: GPT_SHIM_JS },
	{ url: hostGlob("pagead2.googlesyndication.com", "/pagead/js/adsbygoogle.js*"), body: ADSENSE_SHIM_JS },
	{ url: hostGlob("amazon-adsystem.com", "/aax2/apstag.js*"), body: APSTAG_SHIM_JS },
	{ url: hostGlob("cdn.prebid.org"), body: PREBID_SHIM_JS },
];

/**
 * Builds STomp RequestRule entries for replaceable display-ad SDKs.
 * In replace mode, rules win over uBlock and return lightweight JS shims;
 * in full adblock mode, no rules are added so uBlock blocks everything.
 */
export function buildStompAdRules(adblockEnabled: boolean): RequestRule[] {
	if (adblockEnabled) return [];
	return REPLACEABLE_SDK_RULES.map(({ url, body }) => ({
		match: { url },
		action: { status: 200, contentType: JS_CT, body },
	}));
}

/** Maps a STomp IAB AdSlotKind to our configured RevIQ slot family. */
export function mapStompSlotKind(kind: AdSlotKind): RevSlotKind {
	switch (kind) {
		case "leaderboard":
		case "billboard":
		case "mobile-banner":
			return "leaderboard";
		case "half-page":
		case "skyscraper":
			return "skyscraper";
		case "medium-rect":
		case "large-rect":
			return "box";
	}
}
