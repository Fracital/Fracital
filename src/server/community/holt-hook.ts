/**
 * HMAC-SHA256 hook signature helpers matching holt's platform hook protocol:
 *   X-Holt-Signature: t=<unix seconds>,v1=<base64url HMAC-SHA256(secret, "<t>.<body>")>
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-holt-signature";
const MAX_SKEW_SECONDS = 300;

export function signHookBody(secret: string, body: string, nowMs = Date.now()): string {
	const t = Math.floor(nowMs / 1000);
	return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("base64url")}`;
}

export function verifyHookBody(secret: string, body: string, header: string | string[] | undefined, nowMs = Date.now()): boolean {
	if (typeof header !== "string") return false;
	const parts = Object.fromEntries(header.split(",").map(part => part.trim().split("=", 2) as [string, string]));
	const t = Number(parts.t);
	if (!Number.isSafeInteger(t) || Math.abs(nowMs / 1000 - t) > MAX_SKEW_SECONDS || typeof parts.v1 !== "string") return false;
	const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.${body}`).digest("base64url"));
	const given = Buffer.from(parts.v1);
	return given.length === expected.length && timingSafeEqual(given, expected);
}
