import { createEncryptionSession as sharedSession, encryptText as sharedEncryptText } from "@sysce/estrogen/cloak/server";

export interface EncryptionSession {
	clientKey: Buffer;
	iv: Buffer;
	combinedKeyBase64: string;
}

export function createEncryptionSession(): EncryptionSession {
	const session = sharedSession();
	return { clientKey: Buffer.from(session.key), iv: Buffer.from(session.iv), combinedKeyBase64: session.combinedKeyBase64 };
}

export function encryptText(text: string, session: EncryptionSession): string {
	return sharedEncryptText(text, { key: session.clientKey, iv: session.iv, combinedKeyBase64: session.combinedKeyBase64 });
}
