/**
 * Shared client + server builder for the minimal RevIQ ad frame HTML.
 *
 * Pure browser-safe TypeScript (zero Node imports) so worker-backed shadow ad
 * frames (`mountDirectAdShadow`) can generate their own HTML in memory with
 * zero network round-trip and without depending on a server-side `/_/v` route.
 */

/**
 * The hostname the tag is keyed by: lowercase, no port, no leading `www.`.
 * Returns "" for anything that is not a plain DNS name, which also keeps a
 * hostile Host header out of the markup.
 */
export function adHostname(rawHostHeader: string): string {
	const host = rawHostHeader.split(",")[0].trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
	const hostname = host.startsWith("www.") ? host.slice(4) : host;
	if (!hostname || hostname.length > 253) return "";
	const labels = hostname.split(".");
	if (labels.length < 2) return "";
	if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return "";
	// A numeric last label is an IP address, not a site.
	if (/^\d+$/.test(labels[labels.length - 1])) return "";
	return hostname;
}

export interface AdFrameOptions {
	rewardedUnit?: string | null;
	slot?: string | null;
	slots?: readonly string[] | null;
	maxWidth?: number | null;
	frameTag?: string | null;
}

/**
 * Minimal HTML page loaded inside a worker-backed ad frame:
 * - default (corner): RevIQ rewarded + video slot, auto-shown inside this small viewport;
 * - rewarded (`slot: "rewarded"` or `frameTag: "rewarded"`): holds rewarded offers and
 *   exposes `rewarded-ready` / `show-rewarded` / `refresh-rewarded` / `rewarded-granted` /
 *   `rewarded-closed` / `rewarded-cleared` over the host bridge;
 * - slot (`slot: "<name>"`): single RevIQ `data-ad` slot;
 * - slots (`slots: ["a","b"]`): vertical stack of RevIQ slots sharing one js.rev.iq / GPT instance.
 */
export function renderAdFrameHtml(rawHostHeader: string, options?: AdFrameOptions): string {
	const hostname = adHostname(rawHostHeader) || "fracit.al";
	const rewardedUnit = options?.rewardedUnit?.trim() || "";
	const rawSlot = options?.slot?.trim() || "";
	const slot = /^[a-z0-9-]+$/i.test(rawSlot) ? rawSlot : "";
	const slots = (options?.slots ?? [])
		.map(s => s.trim())
		.filter(s => /^[a-z0-9-]+$/i.test(s))
		.slice(0, 8);
	const hasSlots = slots.length > 0;
	const maxWidth = Number.isFinite(options?.maxWidth) && (options?.maxWidth ?? 0) > 0 ? Math.min(1200, Math.round(options!.maxWidth!)) : 0;
	const rawTag = options?.frameTag?.trim() || "";
	const frameTag = /^[a-z0-9_-]{1,32}$/i.test(rawTag) ? rawTag : "";
	const rewardedOnly = slot === "rewarded" || frameTag === "rewarded";
	const cornerMode = !slot && !hasSlots && !rewardedOnly;

	const bodySlot = rewardedOnly
		? `<button data-av-rewarded="true" aria-hidden="true" tabindex="-1" style="position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none"></button>`
		: hasSlots
			? slots.map(s => `<div data-ad="${s}"${s === "video" ? ' data-ad-size="400x225"' : ""}></div>`).join("")
			: slot
				? `<div data-ad="${slot}"${slot === "video" ? ' data-ad-size="400x225"' : ""}></div>`
				: `<div data-ad="video" data-ad-size="400x225"></div>`;
	const revScript = `<script src="https://js.rev.iq/${hostname}" async onerror="window.__frRevErr&&window.__frRevErr()"></script>`;

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="color-scheme" content="dark" />
<meta name="robots" content="noindex, nofollow" />
<base target="_blank" />
<link rel="preconnect" href="https://js.rev.iq" crossorigin />
<link rel="preconnect" href="https://securepubads.g.doubleclick.net" crossorigin />
<title></title>
<style>
html,body{margin:0;padding:0;width:100%;height:100%;overflow:${hasSlots ? "hidden auto" : "hidden"};color-scheme:dark;background:transparent;color:#e5e5e5;font-family:system-ui,-apple-system,sans-serif;scrollbar-width:none}
body::-webkit-scrollbar{display:none}
#v-wrap{position:relative;width:100%;${hasSlots ? "min-height:100%;display:flex;flex-direction:column;align-items:center;gap:8px" : "height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;border-radius:10px"}}
#v-wrap>div{${hasSlots ? "width:100%;display:flex;justify-content:center;overflow:hidden" : "width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden"}}
#v-wrap iframe,#v-wrap video{max-width:100%;${hasSlots ? "" : "max-height:100%"}}
[data-dev-placeholder]{display:none!important}
</style>
<script>(function(){
window.__reviqRewardedGate=true;
window.__frAdSlotWatched=true;
var TAG=${JSON.stringify(frameTag)};
var SLOT=${JSON.stringify(slot || (hasSlots ? slots[0] : ""))};
var MAX_W=${maxWidth};
var CORNER=${JSON.stringify(cornerMode)};
var REWARDED_ONLY=${JSON.stringify(rewardedOnly)};
var emit=function(state,extra){
var payload=Object.assign({__frAd:true,state:state,tag:TAG},extra||{});
try{if(typeof window.__frAdBridge==="function"){window.__frAdBridge(payload);return;}}catch(e){}
try{var target=window.top&&window.top!==window?window.top:window.parent;if(target&&target!==window)target.postMessage(payload,"*");}catch(e){}
};
var add=EventTarget.prototype.addEventListener;
EventTarget.prototype.addEventListener=function(type,fn,opts){
if(type==="click"&&this instanceof Element&&this.hasAttribute("data-google-rewarded")&&this.getAttribute("data-av-rewarded")!=="true")return;
return add.call(this,type,fn,opts);
};
var muteMedia=function(root){
if(REWARDED_ONLY)return;
try{
var els=(root||document).querySelectorAll("video,audio");
for(var i=0;i<els.length;i++){
if(!els[i].dataset.frUserAudio){els[i].muted=true;els[i].setAttribute("muted","");}
}
}catch(e){}
};
var activeSlot=null,heldSlot=null,heldEntry=null,visTimer=0,shownAt=0,earned=0,notifiedPlay=false,emptyRetries=0,creativeRetries=0;
var stopVisPoll=function(){
if(visTimer){clearInterval(visTimer);visTimer=0;}
};
var adOnScreen=function(){
try{
var els=document.querySelectorAll("iframe,ins[id^='gpt_unit_']");
for(var i=0;i<els.length;i++){
var r=els[i].getBoundingClientRect?els[i].getBoundingClientRect():null;
var w=r?r.width:els[i].offsetWidth||0;
var h=r?r.height:els[i].offsetHeight||0;
if(w>=200&&h>=200)return true;
}
}catch(e){}
return false;
};
var startVisPoll=function(){
stopVisPoll();
visTimer=setInterval(function(){
if(!activeSlot){stopVisPoll();return;}
emit("rewarded-visible",{visible:adOnScreen()});
},450);
};
var markPlaying=function(kind){
if(notifiedPlay)return;
notifiedPlay=true;
try{var w=document.getElementById("v-wrap");if(w)w.classList.add("fr-live");}catch(e){}
emit("playing",{kind:kind||"video"});
};
var hasOnlyBrokenBanner=function(root){
try{
var docs=[],queue=[{node:root,depth:0}],seen=[root],crossOrigin=false,visibleFrame=false;
for(var q=0;q<queue.length&&docs.length<16;q++){
var item=queue[q];
var frames=item.node&&item.node.querySelectorAll?item.node.querySelectorAll("iframe"):[];
for(var i=0;i<frames.length;i++){
var f=frames[i];
var fr=f.getBoundingClientRect?f.getBoundingClientRect():null;
var isVis=!!(fr&&fr.width>=100&&fr.height>=40);
if(isVis)visibleFrame=true;
try{var cd=f.contentDocument;if(cd&&seen.indexOf(cd)===-1){seen.push(cd);docs.push(cd);if(item.depth<4)queue.push({node:cd,depth:item.depth+1});}}catch(e){if(isVis)crossOrigin=true;}
}
}
if(crossOrigin)return false;
var brokenBanner=false,painted=false,textChars=0;
var chromeRe=/advertisement|ads by|ad options|send feedback|why this ad\\??|seen this ad multiple times|not interested in this ad|ad was inappropriate|ad covered content|stop seeing this ad|thanks\\.?\\s*feedback improves google ads|report this ad|open/gi;
for(var d=0;d<docs.length;d++){
var doc=docs[d];
if(!doc||!doc.body)continue;
var view=doc.defaultView;
var imgs=doc.querySelectorAll("img");
for(var k=0;k<imgs.length;k++){
var im=imgs[k];
if(!im.complete)continue;
if((im.naturalWidth>=80&&im.naturalHeight>=40)||(im.naturalWidth>=48&&im.naturalHeight>=48)){painted=true;continue;}
if(im.naturalWidth===0){
var aw=Number(im.getAttribute("width")||0),ah=Number(im.getAttribute("height")||0);
var alt=String(im.getAttribute("alt")||"");
var r=im.getBoundingClientRect();
if(aw>=100||ah>=50||/advert/i.test(alt)||(r.width>=100&&r.height>=40))brokenBanner=true;
}
}
if(!painted){
var media=doc.querySelectorAll("canvas,video,svg");
for(var m=0;m<media.length;m++){
var mr=media[m].getBoundingClientRect();
if(mr.width>=80&&mr.height>=40){painted=true;break;}
}
}
if(!painted&&view&&typeof view.getComputedStyle==="function"){
var els=doc.querySelectorAll("div,a,span,section");
for(var b=0;b<els.length&&b<40;b++){
var br=els[b].getBoundingClientRect();
if(br.width<80||br.height<40)continue;
var bg=view.getComputedStyle(els[b]).backgroundImage;
if(bg&&bg!=="none"){painted=true;break;}
}
}
var txt=(doc.body.innerText||"").replace(chromeRe,"").replace(/\\s+/g," ").trim();
textChars+=txt.length;
}
if(painted||textChars>=24)return false;
return brokenBanner||visibleFrame;
}catch(e){return false;}
};
window.__frRevErr=function(){
emit("empty",{reason:"rev-error"});
};
if(REWARDED_ONLY){
window.addEventListener("message",function(ev){
var cmd=ev&&ev.data&&ev.data.__frAdCmd;
if(!cmd||!heldEntry)return;
if(cmd==="show-rewarded"){
try{
var opened=heldEntry.show();
if(opened===false)emit("rewarded-closed",{seconds:0});
else startVisPoll();
}catch(err){emit("rewarded-closed",{seconds:0});}
}else if(cmd==="refresh-rewarded"){
heldEntry.refresh();
}
});
}
var triggerRewarded=function(e,pubads){
if(!e||e.__cornerShown||typeof e.makeRewardedVisible!=="function")return;
e.__cornerShown=true;
if(REWARDED_ONLY){
var rawShow=e.makeRewardedVisible;
e.makeRewardedVisible=function(){return true;};
heldSlot=e.slot||null;
heldEntry={
show:function(){
activeSlot=e.slot||null;
shownAt=Date.now();
earned=0;
return rawShow.call(e)!==false;
},
refresh:function(){
try{if(pubads&&typeof pubads.refresh==="function")pubads.refresh([e.slot]);}catch(err){}
}
};
emit("rewarded-ready");
return;
}
if(!CORNER){e.makeRewardedVisible=function(){return true;};return;}
activeSlot=e.slot||null;
shownAt=Date.now();
earned=0;
emit("ready",{kind:"rewarded"});
try{
e.makeRewardedVisible();
markPlaying("rewarded");
muteMedia(document);
}catch(err){emit("error",{message:String(err)});}
};
var g=(window.googletag=window.googletag||{});
g.cmd=g.cmd||[];
g.cmd.push(function(){
var p=window.googletag.pubads(),on=p.addEventListener,origDestroy=window.googletag.destroySlots;
if(REWARDED_ONLY&&typeof origDestroy==="function"){
window.googletag.destroySlots=function(slots){
if(heldSlot&&(!slots||slots.indexOf(heldSlot)!==-1)){
heldSlot=null;heldEntry=null;activeSlot=null;stopVisPoll();
emit("rewarded-cleared");
}
return origDestroy.apply(this,arguments);
};
}
p.addEventListener=function(type,fn){
if(type==="rewardedSlotReady"&&typeof fn==="function"){
return on.call(this,type,function(e){triggerRewarded(e,p);return fn.apply(this,arguments);});
}
return on.apply(this,arguments);
};
on.call(p,"rewardedSlotReady",function(e){triggerRewarded(e,p);});
on.call(p,"rewardedSlotGranted",function(e){
if(activeSlot&&e.slot!==activeSlot)return;
earned=Math.max(1,Math.round((Date.now()-shownAt)/1000));
emit(REWARDED_ONLY?"rewarded-granted":"granted",{seconds:earned});
});
on.call(p,"rewardedSlotClosed",function(e){
if(activeSlot&&e.slot!==activeSlot)return;
stopVisPoll();
activeSlot=null;
notifiedPlay=false;
emit(REWARDED_ONLY?"rewarded-closed":"closed",{seconds:earned});
});
on.call(p,"slotRenderEnded",function(e){
if(!e||!e.slot||REWARDED_ONLY)return;
if(SLOT&&!CORNER){
var sw=document.getElementById("v-wrap");
var sid=typeof e.slot.getSlotElementId==="function"?e.slot.getSlotElementId():"";
var st=sid?document.getElementById(sid):null;
if(!sw||!st||!sw.contains(st))return;
}
var w=Array.isArray(e.size)?e.size[0]:0;
var tooWide=MAX_W>0&&w>MAX_W+40;
if(e.isEmpty||tooWide){
if(SLOT&&!REWARDED_ONLY&&!CORNER&&!notifiedPlay){
if(tooWide){
emit("empty",{reason:"too-wide"});
}else if(SLOT==="video"&&document.querySelector("#v-wrap video,#v-wrap iframe")){
return;
}else{
var maxEmpty=SLOT==="left-rail-2"?1:2;
if(emptyRetries<maxEmpty){
emptyRetries++;
setTimeout(function(){try{if(!notifiedPlay)p.refresh([e.slot]);}catch(err){}},SLOT==="left-rail-2"?2000:2500);
}else{
emit("empty",{reason:"unfilled"});
}
}
}
return;
}
emptyRetries=0;
markPlaying("slot");
muteMedia(document);
if(SLOT&&SLOT!=="video"&&!REWARDED_ONLY&&!CORNER&&creativeRetries<2){
setTimeout(function(){
if(creativeRetries>=2)return;
var wrap=document.getElementById("v-wrap");
if(wrap&&hasOnlyBrokenBanner(wrap)){
creativeRetries++;
try{p.refresh([e.slot]);}catch(err){}
}
},4200);
}
});
var unit=${JSON.stringify(rewardedUnit)};
if(unit&&(CORNER||REWARDED_ONLY)){
try{
var own=g.defineOutOfPageSlot(unit,g.enums.OutOfPageFormat.REWARDED);
if(own){
own.addService(p);
g.enableServices();
g.display(own);
if(p.isInitialLoadDisabled())p.refresh([own]);
}
}catch(err){}
}
});
document.addEventListener("click",function(e){
var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;
if(!a)return;
var href=a.getAttribute("href")||"";
if(!href||href.charAt(0)==="#"||/^javascript:/i.test(href))return;
if((typeof window.__frAdBridge==="function"||(window.parent&&window.parent!==window))&&/^https?:/i.test(a.href)){
e.preventDefault();
emit("open",{url:a.href});
return;
}
a.setAttribute("target","_blank");
a.setAttribute("rel","noopener");
},true);
document.addEventListener("DOMContentLoaded",function(){
if(REWARDED_ONLY)return;
var host=document.getElementById("v-wrap");
if(!host)return;
var moTimer=0,mo=null,disconnectTimer=0;
var stopObserver=function(){
if(moTimer){clearTimeout(moTimer);moTimer=0;}
if(disconnectTimer){clearTimeout(disconnectTimer);disconnectTimer=0;}
if(mo){mo.disconnect();mo=null;}
};
var checkTooWide=function(){
if(!(MAX_W>0&&SLOT))return false;
var frames=host.querySelectorAll("iframe");
for(var i=0;i<frames.length;i++){
if(frames[i].offsetWidth>MAX_W+40){emit("empty",{reason:"too-wide"});stopObserver();return true;}
}
return false;
};
var scan=function(){
moTimer=0;
muteMedia(host);
if(checkTooWide())return;
if(!notifiedPlay){
var f=host.querySelector("video,iframe");
if(f&&f.offsetWidth>40&&f.offsetHeight>40){
var blocked=false;
try{
var txt=(f.contentDocument&&f.contentDocument.body&&f.contentDocument.body.innerText)||"";
if(/anonymous proxy/i.test(txt))blocked=true;
}catch(e){}
if(blocked){emit("empty",{reason:"proxy-detected"});stopObserver();return;}
markPlaying(SLOT?"slot":"video");
if(MAX_W>0&&SLOT){
if(!disconnectTimer)disconnectTimer=setTimeout(function(){checkTooWide();stopObserver();},1500);
}else{
stopObserver();
}
}
}
};
mo=new MutationObserver(function(){
if(!moTimer)moTimer=setTimeout(scan,250);
});
mo.observe(host,{childList:true,subtree:true,attributes:true,attributeFilter:["width","style"]});
if(SLOT&&!REWARDED_ONLY&&!CORNER){
setTimeout(function(){
stopObserver();
if(!notifiedPlay)emit("empty",{reason:"timeout"});
},SLOT==="video"?30000:22000);
}else{
setTimeout(stopObserver,20000);
}
});
})();</script>
${revScript}
</head>
<body><div id="v-wrap">${bodySlot}</div></body>
</html>`;
}
