import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { HolyAttrName, HolyAttrValues, UseHolyAttrOptions, UseHolyAttrResult } from "@sysce/estrogen/cloak/react";
import { cachedDashPlaceholder, cachedResolveHoly, cipherFor } from "./holy-cache";

export type { HolyAttrName, HolyAttrValues, UseHolyAttrOptions, UseHolyAttrResult };

/**
 * Single-pass, memoized version of `useHolyAttr`:
 * - Avoids `JSON.stringify(values)` on every render.
 * - Uses `cachedResolveHoly` so AES-CBC decryption runs once per unique string.
 * - Applies attributes once in `useLayoutEffect` (no double decrypt on mount).
 */
export function useHolyAttr(values: HolyAttrValues, opts?: UseHolyAttrOptions): UseHolyAttrResult {
	const revealForBots = opts?.revealForBots ?? false;

	// Build a compact primitive signature without JSON.stringify allocations.
	let sig = "";
	for (const k in values) {
		const v = values[k as HolyAttrName];
		if (typeof v === "string") sig += `${k}\0${v}\0`;
	}

	const valuesRef = useRef(values);
	valuesRef.current = values;

	const placeholder = useMemo(() => {
		const out: Record<string, string> = Object.create(null);
		const cur = valuesRef.current;
		for (const k in cur) {
			const v = cur[k as HolyAttrName];
			if (typeof v === "string") out[k] = cachedDashPlaceholder(v);
		}
		return out as Partial<Record<HolyAttrName, string>>;
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [sig]);

	const nodeRef = useRef<Element | null>(null);

	const apply = useCallback(
		(node: Element) => {
			const cur = valuesRef.current;
			for (const k in cur) {
				const v = cur[k as HolyAttrName];
				if (typeof v !== "string") continue;
				const resolved = cachedResolveHoly(v, cipherFor(v), revealForBots);
				node.setAttribute(k, resolved.kind === "reveal" ? resolved.plaintext : cachedDashPlaceholder(v));
			}
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[sig, revealForBots],
	);

	const ref = useCallback((node: Element | null) => {
		nodeRef.current = node;
	}, []);

	useLayoutEffect(() => {
		if (nodeRef.current) apply(nodeRef.current);
	}, [apply]);

	return { ref, placeholder };
}
