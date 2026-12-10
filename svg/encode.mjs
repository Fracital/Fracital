#!/usr/bin/env node
/**
 * Builds svg/index.svg and svg/index.html from a list of cloak domains.
 *
 * Each bare domain is resolved to its per-domain app entry path using
 * appPath() from src/server/cloak-endpoints.ts, so plain visits to "/" on
 * those domains stay on the decoy site while the SVG loader opens the app
 * directly inside its full-viewport iframe.
 *
 * Usage:
 *   npx tsx svg/encode.mjs
 *   SVG_MIRROR_DOMAINS="grovelandlibraryfriends.org,coopsa.org" npx tsx svg/encode.mjs
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appPath } from "../src/server/cloak-endpoints.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

export const DEFAULT_MIRROR_DOMAINS = ["grovelandlibraryfriends.org", "northcountyliteracyfoundation.org", "thrivelearningcommunity.org", "mindfullifecommunity.org", "welllifehealth.org", "coopsa.org"];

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
		if (/^https?:\/\//i.test(entry)) {
			const parsed = new URL(entry);
			if (parsed.pathname === "/" || parsed.pathname === "") {
				parsed.pathname = appPath(parsed.hostname);
			}
			url = parsed.toString();
			hostnames.push(parsed.hostname.toLowerCase());
		} else {
			const host = entry
				.toLowerCase()
				.replace(/^www\./, "")
				.replace(/\/.*$/, "");
			url = `https://${host}${appPath(host)}`;
			hostnames.push(host);
		}
		if (!seen.has(url)) {
			seen.add(url);
			targets.push(url);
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
var urls=M.map(d);
var direct=false;
try{direct=new URLSearchParams(location.search).has("direct");}catch(_){}
var st=document.getElementById("s"),btn=document.getElementById("r"),box=document.getElementById("b");
function setMsg(t){if(st)st.textContent=t;}
function openUrl(u){
  try{localStorage.setItem(LS,u);}catch(_){}
  if(direct){location.replace(u);return;}
  var f=document.createElementNS("http://www.w3.org/1999/xhtml","iframe");
  f.setAttribute("allow","fullscreen; autoplay; clipboard-read; clipboard-write; microphone; camera; display-capture; encrypted-media; picture-in-picture; gamepad; screen-wake-lock");
  f.setAttribute("referrerpolicy","no-referrer");
  f.style.cssText="position:fixed;inset:0;width:100%;height:100%;border:0;background:#0d0f14;z-index:2;";
  f.src=u;
  (document.getElementById("bd")||document.body).appendChild(f);
  if(box)box.style.display="none";
}
function probe(u,sig){
  var pingUrl=new URL(PING,u).href;
  var ctrl=new AbortController();
  var tm=setTimeout(function(){ctrl.abort();},TIMEOUT);
  if(sig)sig.addEventListener("abort",function(){ctrl.abort();},{once:true});
  return fetch(pingUrl,{mode:"cors",credentials:"omit",cache:"no-store",signal:ctrl.signal})
    .then(function(r){clearTimeout(tm);if(!r.ok)throw new Error("bad");return u;})
    .catch(function(e){clearTimeout(tm);throw e;});
}
function ordered(){
  var list=urls.slice();
  try{
    var last=localStorage.getItem(LS);
    var idx=last?list.indexOf(last):-1;
    if(idx>0){list.splice(idx,1);list.unshift(last);}
  }catch(_){}
  return list;
}
function run(){
  if(btn)btn.style.display="none";
  setMsg("Connecting...");
  var list=ordered(),done=false,pending=list.length,timers=[],master=new AbortController();
  function win(u){
    if(done)return;
    done=true;
    for(var i=0;i<timers.length;i++)clearTimeout(timers[i]);
    master.abort();
    openUrl(u);
  }
  function fail(){
    pending--;
    if(!done&&pending<=0){
      setMsg("Unable to connect right now.");
      if(btn)btn.style.display="inline-block";
    }
  }
  list.forEach(function(u,idx){
    var t=setTimeout(function(){
      if(done)return;
      probe(u,master.signal).then(win,fail);
    },idx*STAGGER);
    timers.push(t);
  });
}
if(btn)btn.addEventListener("click",run);
run();
})();`;
}

const STYLES = `*{box-sizing:border-box;margin:0;padding:0}
html,body{width:100%;height:100%;overflow:hidden;background:#0d0f14;color:#d6dce8;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
#b{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;z-index:1}
.sp{width:28px;height:28px;border:2.5px solid rgba(214,220,232,.18);border-top-color:#8aa4ff;border-radius:50%;animation:sp .8s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}
#s{font-size:13px;color:#9aa4b8;letter-spacing:.01em}
#r{display:none;padding:8px 16px;border:1px solid rgba(138,164,255,.35);border-radius:8px;background:rgba(138,164,255,.12);color:#e4ebff;font:inherit;cursor:pointer}
#r:hover{background:rgba(138,164,255,.22)}`;

function buildSvg(script) {
	return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">
  <foreignObject x="0" y="0" width="100%" height="100%">
    <html xmlns="http://www.w3.org/1999/xhtml" lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>Notes</title>
        <style><![CDATA[${STYLES}]]></style>
      </head>
      <body id="bd">
        <div id="b">
          <div class="sp"></div>
          <div id="s">Connecting...</div>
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
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Notes</title>
<style>${STYLES}</style>
</head>
<body id="bd">
<div id="b">
  <div class="sp"></div>
  <div id="s">Connecting...</div>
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

	assertCleanOutput("svg/index.svg", svg, hostnames);
	assertCleanOutput("svg/index.html", html, hostnames);

	mkdirSync(__dirname, { recursive: true });
	writeFileSync(resolve(__dirname, "index.svg"), svg, "utf8");
	writeFileSync(resolve(__dirname, "index.html"), html, "utf8");

	const pkgDir = resolve(__dirname, "pkg");
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(resolve(pkgDir, "grid.svg"), svg, "utf8");
	writeFileSync(resolve(pkgDir, "index.svg"), svg, "utf8");

	console.log(`Wrote svg/index.svg (${svg.length} bytes), svg/index.html (${html.length} bytes), and svg/pkg/{grid,index}.svg with ${targets.length} encoded mirrors.`);
}

main();
