importScripts("__SJ3_CTL_SW__");

// Scramjet v3's controller.sw.js already calls `e.request.body ? await e.request.arrayBuffer() : null`.
// Only polyfill browsers where POST/PUT/PATCH requests expose a null `request.body` despite carrying a body,
// without ever reading `request.arrayBuffer()` twice.
const withBufferedBody = async e => {
	const request = e.request;
	if (request.method === "GET" || request.method === "HEAD" || request.body != null) return e;
	const buffer = await request.arrayBuffer();
	const body = buffer.byteLength ? buffer : null;
	return {
		clientId: e.clientId,
		resultingClientId: e.resultingClientId,
		request: new Proxy(request, {
			get(target, prop) {
				if (prop === "body") return body;
				if (prop === "arrayBuffer") return () => Promise.resolve(buffer);
				const value = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}),
	};
};

const ENGINE_PREFIX = "/vendor/s3/p/";
const CONTROLLER_WAIT_MS = 5000;
const controllerFor = async e => {
	const until = Date.now() + CONTROLLER_WAIT_MS;
	while (!$scramjetController.shouldRoute(e)) {
		if (Date.now() > until) return false;
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	return true;
};
const route = e => withBufferedBody(e).then(event => $scramjetController.route(event));

self.addEventListener("message", e => {
	if (e.data === "claim") e.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", e => {
	const pathname = new URL(e.request.url).pathname;
	if (!pathname.startsWith(ENGINE_PREFIX)) return;
	if ($scramjetController.shouldRoute(e)) {
		e.respondWith(route(e));
	} else {
		e.respondWith(controllerFor(e).then(found => (found ? route(e) : fetch(e.request))));
	}
});
