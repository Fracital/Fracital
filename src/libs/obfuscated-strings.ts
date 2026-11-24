import "./holy-compat";
import {
	registerObfuscatedString as sharedRegister,
	registerObfuscatedStrings as sharedRegisterAll,
	getObfuscatedCiphertext as sharedLookup,
} from "@sysce/estrogen/cloak";

declare global {
	interface Window { __FRX_STRINGS__?: Record<string, string>; }
}

export const registerObfuscatedString = sharedRegister;
export const registerObfuscatedStrings = sharedRegisterAll;
export function getObfuscatedCiphertext(text: string): string | undefined {
	return sharedLookup(text);
}
