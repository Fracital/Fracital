import React from "react";
import { HolyNativeLink } from "@sysce/estrogen/cloak/react";
import { holyDecrypt } from "../../libs/holy-decrypt";
import { navigateTo } from "../../libs/location";
import { getObfuscatedCiphertext } from "../../libs/obfuscated-strings";
import "../../libs/holy-compat";
import { HolyText } from "./HolyText";

export interface HolyLinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
	href: string;
	encryptedHref?: string;
	text?: string;
	encryptedText?: string;
	target?: string;
	children?: React.ReactNode;
}

/** Keep Fracital's native anchor and in-app path navigation on shared cloak links. */
export const HolyLink: React.FC<HolyLinkProps> = ({ href, encryptedHref, text, encryptedText, target, onClick, onAuxClick, children, ...props }) => {
	const cipher = encryptedHref || getObfuscatedCiphertext(href);
	const destination = () => (cipher ? holyDecrypt(cipher) : href);
	const handleClick: React.MouseEventHandler<HTMLElement> = event => {
		onClick?.(event as React.MouseEvent<HTMLAnchorElement>);
		if (event.defaultPrevented) return;
		event.preventDefault();
		const url = destination();
		if (!url) return;
		if (event.ctrlKey || event.metaKey || target === "_blank") {
			window.open(url, "_blank");
			return;
		}
		const cleanPath = url.replace(/^\/+/, "").split("?")[0].split("#")[0];
		if (url === "/" || url === "") {
			navigateTo("/");
		} else if (!target && !/^(?:https?:)?\/\//.test(url) && !/^[a-z]+:/i.test(url)) {
			navigateTo("/" + cleanPath);
		} else {
			window.open(url, target || "_blank");
		}
	};
	const handleAuxClick: React.MouseEventHandler<HTMLElement> = event => {
		onAuxClick?.(event as React.MouseEvent<HTMLAnchorElement>);
		if (event.defaultPrevented || event.button !== 1) return;
		event.preventDefault();
		const url = destination();
		if (url) window.open(url, "_blank");
	};
	const content = typeof text === "string" ? <HolyText as="span" text={text} encrypted={encryptedText} /> : children;
	return (
		<HolyNativeLink {...props} href={href} encryptedHref={cipher} target={target} onClick={handleClick} onAuxClick={handleAuxClick}>
			{content}
		</HolyNativeLink>
	);
};

export default HolyLink;
