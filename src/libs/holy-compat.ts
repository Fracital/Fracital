import { setCloakKeyProvider, setCloakStringMapProvider, setCloakRoot } from "@sysce/estrogen/cloak";
import { getCloakShadowRoot } from "./cloak";

// The decoy's closed shadow root is handed to the app only once. The shared
// decryptor must resolve the same root as Fracital's existing portal system.
setCloakRoot(() => getCloakShadowRoot());

// Read Fracital's original page globals lazily so a late-loaded decoy overlay
// receives the same registry/key as a direct-host page without changing HTML.
setCloakKeyProvider(() => (typeof window === "undefined" ? undefined : (window as Window & { __FRX_EC_KEY__?: string }).__FRX_EC_KEY__));
setCloakStringMapProvider(() => (typeof window === "undefined" ? undefined : (window as Window & { __FRX_STRINGS__?: Record<string, string> }).__FRX_STRINGS__));
