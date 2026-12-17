#!/usr/bin/env node
/**
 * Builds svg/grid.svg, svg/index.html, and svg/pkg/grid.svg from a list of
 * cloak domains.
 *
 * Each bare domain is resolved to its per-domain decoy embed path using
 * embedPath() from src/server/cloak-endpoints.ts, so opening grid.svg shows
 * the real decoy site of whichever backend domain wins /api/ping (including
 * its real tab title and favicon), and pressing Ctrl+E opens the app inside
 * the decoy's closed shadow root.
 *
 * Usage:
 *   node svg/encode.mjs
 *   SVG_MIRROR_DOMAINS="grovelandlibraryfriends.org,coopsa.org" node svg/encode.mjs
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { embedPath } from "../src/server/cloak-endpoints.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

export const DEFAULT_MIRROR_DOMAINS = ["grovelandlibraryfriends.org", "northcountyliteracyfoundation.org", "thrivelearningcommunity.org", "mindfullifecommunity.org", "welllifehealth.org", "coopsa.org"];

// Fallback decoy metadata for CI runners that do not have CLOAKS_DIR on disk.
const KNOWN_DECOY_META = {
	"grovelandlibraryfriends.org": {
		title: "Supporting Literacy & Public Library Services in Groveland | Friends of the Groveland Public Library",
		icon: "/favicon.svg",
	},
	"northcountyliteracyfoundation.org": {
		title: "Opening Doors Through Literacy Education | North County Literacy Foundation",
		icon: "/favicon.svg",
	},
	"thrivelearningcommunity.org": {
		title: "Adult Education, Literacy & Workforce Training | Thrive Learning Community",
		icon: "/favicon.svg",
	},
	"mindfullifecommunity.org": {
		title: "Evidence-Based Mindfulness Education & Wellness Programs | Mindful Life Community",
		icon: "/favicon.svg",
	},
	"welllifehealth.org": {
		title: "Functional & Integrative Medicine in Portland, OR | WellLife Integrative Health",
		icon: "/favicon.svg",
	},
	"coopsa.org": {
		title: "Coopsa Community Health Cooperative | Prevention Belongs to Everyone",
		icon: "/favicon.svg",
	},
};

function decodeHtmlEntities(str) {
	return str
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'");
}

function resolveDecoyMeta(host) {
	const cloaksDir = process.env.CLOAKS_DIR || resolve(homedir(), "src/cloaks-fracital");
	const distDir = resolve(cloaksDir, host, "dist");
	const indexHtml = resolve(distDir, "index.html");
	if (existsSync(indexHtml)) {
		const raw = readFileSync(indexHtml, "utf8");
		const m = raw.match(/<title>([^<]+)<\/title>/i);
		const title = m ? decodeHtmlEntities(m[1].trim()) : host;
		const icon = existsSync(resolve(distDir, "favicon.svg")) ? "/favicon.svg" : "/favicon.ico";
		return { title, icon };
	}
	return KNOWN_DECOY_META[host] || { title: "Notes", icon: "/favicon.ico" };
}

function parseMirrorTargets(rawEnv) {
	const entries = rawEnv
		? rawEnv
				.split(/[\s,]+/)
				.map(s => s.trim())
				.filter(Boolean)
		: DEFAULT_MIRROR_DOMAINS;

	if (entries.length === 0) {
		throw new Error("No mirror domains configured");
	}

	const seen = new Set();
	const targets = [];
	const hostnames = [];

	for (const entry of entries) {
		let url;
		let host;
		if (/^https?:\/\//i.test(entry)) {
			const parsed = new URL(entry);
			host = parsed.hostname.toLowerCase();
			if (parsed.pathname === "/" || parsed.pathname === "") {
				parsed.pathname = embedPath(host);
			}
			url = parsed.toString();
		} else {
			host = entry
				.toLowerCase()
				.replace(/^www\./, "")
				.replace(/\/.*$/, "");
			url = `https://${host}${embedPath(host)}`;
		}
		if (!seen.has(url)) {
			seen.add(url);
			const meta = resolveDecoyMeta(host);
			// Pack as tab-separated string so url, title, and icon are all XOR-encoded together.
			targets.push(`${url}\t${meta.title}\t${meta.icon}`);
			hostnames.push(host);
		}
	}

	return { targets, hostnames };
}

function xorEncode(str, key) {
	const buf = Buffer.from(str, "utf8");
	const out = Buffer.alloc(buf.length);
	for (let i = 0; i < buf.length; i++) {
		out[i] = buf[i] ^ key.charCodeAt(i % key.length);
	}
	return out.toString("base64");
}

function xorDecode(b64, key) {
	const buf = Buffer.from(b64, "base64");
	const out = Buffer.alloc(buf.length);
	for (let i = 0; i < buf.length; i++) {
		out[i] = buf[i] ^ key.charCodeAt(i % key.length);
	}
	return out.toString("utf8");
}

function buildLoaderScript(key, encodedMirrors) {
	const keyLit = JSON.stringify(key);
	const listLit = JSON.stringify(encodedMirrors);
	return `(function(){
var K=${keyLit},M=${listLit},LS="__fr_m",PING="/api/ping",STAGGER=800,TIMEOUT=8000;
function d(s){
  var b=atob(s),o="";
  for(var i=0;i<b.length;i++)o+=String.fromCharCode(b.charCodeAt(i)^K.charCodeAt(i%K.length));
  return o;
}
var items=M.map(function(s){
  var p=d(s).split("\\t");
  return {u:p[0],t:p[1]||"Notes",i:p[2]||"/favicon.ico"};
});
var direct=false;
try{direct=new URLSearchParams(location.search).has("direct");}catch(_){}
var st=document.getElementById("s"),btn=document.getElementById("r"),box=document.getElementById("b");
function setMsg(t){if(st)st.textContent=t;}
function applyChrome(it){
  try{
    var te=document.getElementById("tt");
    if(te)te.textContent=it.t;
    document.title=it.t;
    var hd=document.getElementById("hd");
    if(hd){
      var old=document.getElementById("fv");
      if(old&&old.parentNode)old.parentNode.removeChild(old);
      var lk=document.createElementNS("http://www.w3.org/1999/xhtml","link");
      lk.id="fv";
      lk.setAttribute("rel","icon");
      lk.setAttribute("href",new URL(it.i,it.u).href);
      hd.appendChild(lk);
    }
  }catch(_){}
}
function openItem(it){
  try{localStorage.setItem(LS,it.u);}catch(_){}
  applyChrome(it);
  if(direct){location.replace(new URL("/",it.u).href);return;}
  var f=document.createElementNS("http://www.w3.org/1999/xhtml","iframe");
  f.setAttribute("allow","fullscreen; autoplay; clipboard-read; clipboard-write; microphone; camera; display-capture; encrypted-media; picture-in-picture; gamepad; screen-wake-lock");
  f.setAttribute("referrerpolicy","no-referrer");
  f.style.cssText="position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff;z-index:2;";
  f.addEventListener("load",function(){try{f.focus();}catch(_){}});
  f.src=it.u;
  (document.getElementById("bd")||document.body).appendChild(f);
  if(box)box.style.display="none";
}
function probe(it,sig){
  var pingUrl=new URL(PING,it.u).href;
  var ctrl=new AbortController();
  var tm=setTimeout(function(){ctrl.abort();},TIMEOUT);
  if(sig)sig.addEventListener("abort",function(){ctrl.abort();},{once:true});
  return fetch(pingUrl,{mode:"cors",credentials:"omit",cache:"no-store",signal:ctrl.signal})
    .then(function(r){clearTimeout(tm);if(!r.ok)throw new Error("bad");return it;})
    .catch(function(e){clearTimeout(tm);throw e;});
}
function ordered(){
  var list=items.slice();
  try{
    var last=localStorage.getItem(LS);
    var idx=last?list.findIndex(function(x){return x.u===last;}):-1;
    if(idx>0){var hit=list.splice(idx,1)[0];list.unshift(hit);}
  }catch(_){}
  return list;
}
function run(){
  if(btn)btn.style.display="none";
  setMsg("Loading...");
  var list=ordered(),done=false,pending=list.length,timers=[],master=new AbortController();
  function win(it){
    if(done)return;
    done=true;
    for(var i=0;i<timers.length;i++)clearTimeout(timers[i]);
    master.abort();
    openItem(it);
  }
  function fail(){
    pending--;
    if(!done&&pending<=0){
      setMsg("Unable to connect right now.");
      if(btn)btn.style.display="inline-block";
    }
  }
  list.forEach(function(it,idx){
    var t=setTimeout(function(){
      if(done)return;
      probe(it,master.signal).then(win,fail);
    },idx*STAGGER);
    timers.push(t);
  });
}
if(btn)btn.addEventListener("click",run);
run();
})();`;
}

const STYLES = `*{box-sizing:border-box;margin:0;padding:0}
html,body{width:100%;height:100%;overflow:hidden;background:#f8fafc;color:#334155;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
#b{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;z-index:1}
.sp{width:28px;height:28px;border:2.5px solid rgba(51,65,85,.18);border-top-color:#3b82f6;border-radius:50%;animation:sp .8s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}
#s{font-size:13px;color:#64748b;letter-spacing:.01em}
#r{display:none;padding:8px 16px;border:1px solid rgba(59,130,246,.35);border-radius:8px;background:rgba(59,130,246,.1);color:#1e40af;font:inherit;cursor:pointer}
#r:hover{background:rgba(59,130,246,.18)}`;

function buildSvg(script) {
	return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">
  <foreignObject x="0" y="0" width="100%" height="100%">
    <html xmlns="http://www.w3.org/1999/xhtml" lang="en">
      <head id="hd">
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title id="tt">Notes</title>
        <style><![CDATA[${STYLES}]]></style>
      </head>
      <body id="bd">
        <div id="b">
          <div class="sp"></div>
          <div id="s">Loading...</div>
          <button id="r" type="button">Try again</button>
        </div>
        <script><![CDATA[${script}]]></script>
      </body>
    </html>
  </foreignObject>
</svg>
`;
}

function buildHtml(script) {
	return `<!doctype html>
<html lang="en">
<head id="hd">
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title id="tt">Notes</title>
<style>${STYLES}</style>
</head>
<body id="bd">
<div id="b">
  <div class="sp"></div>
  <div id="s">Loading...</div>
  <button id="r" type="button">Try again</button>
</div>
<script>${script}</script>
</body>
</html>
`;
}

function assertCleanOutput(label, content, hostnames) {
	const lower = content.toLowerCase();
	for (const host of hostnames) {
		if (lower.includes(host)) {
			throw new Error(`${label} leaked plaintext hostname: ${host}`);
		}
	}
	const canaryPath = resolve(REPO_ROOT, "scripts/canary-list.json");
	if (existsSync(canaryPath)) {
		const raw = JSON.parse(readFileSync(canaryPath, "utf8"));
		const canaries = Array.isArray(raw) ? raw : Array.isArray(raw.canaries) ? raw.canaries : [];
		for (const c of canaries) {
			if (typeof c !== "string" || c.length < 3) continue;
			if (lower.includes(c.toLowerCase())) {
				throw new Error(`${label} leaked canary string: ${c}`);
			}
		}
	}
}

function main() {
	const { targets, hostnames } = parseMirrorTargets(process.env.SVG_MIRROR_DOMAINS);
	const key = (process.env.SVG_XOR_KEY || "").trim() || randomBytes(12).toString("hex");
	const encoded = targets.map(u => xorEncode(u, key));

	for (let i = 0; i < targets.length; i++) {
		if (xorDecode(encoded[i], key) !== targets[i]) {
			throw new Error(`Round-trip decode failed for mirror index ${i}`);
		}
	}

	const script = buildLoaderScript(key, encoded);
	const svg = buildSvg(script);
	const html = buildHtml(script);

	assertCleanOutput("svg/grid.svg", svg, hostnames);
	assertCleanOutput("svg/index.html", html, hostnames);

	mkdirSync(__dirname, { recursive: true });
	writeFileSync(resolve(__dirname, "grid.svg"), svg, "utf8");
	writeFileSync(resolve(__dirname, "index.html"), html, "utf8");

	const pkgDir = resolve(__dirname, "pkg");
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(resolve(pkgDir, "grid.svg"), svg, "utf8");

	console.log(`Wrote svg/grid.svg (${svg.length} bytes), svg/index.html (${html.length} bytes), and svg/pkg/grid.svg with ${targets.length} encoded mirrors.`);
}

main();
