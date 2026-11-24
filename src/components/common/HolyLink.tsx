import React from "react";
import { useNavigate } from "react-router-dom";
import { HolyNativeLink } from "@sysce/estrogen/cloak/react";
import { holyDecrypt } from "../../libs/holy-decrypt";
import { getObfuscatedCiphertext } from "../../libs/obfuscated-strings";
import "../../libs/holy-compat";

export interface HolyLinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
	href: string;
	encryptedHref?: string;
	text?: string;
	encryptedText?: string;
	target?: string;
	children?: React.ReactNode;
}

/** Keep Fracital's native anchor and React Router behavior on shared cloak links. */
export const HolyLink: React.FC<HolyLinkProps> = ({
	href, encryptedHref, text, encryptedText, target, onClick, onAuxClick, ...props
}) => {
	const navigate = useNavigate();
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
			navigate("/");
		} else if (!target && !/^(?:https?:)?\/\//.test(url) && !/^[a-z]+:/i.test(url)) {
			navigate("/" + cleanPath);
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
	return (
		<HolyNativeLink
			{...props}
			href={href}
			encryptedHref={cipher}
			text={text}
			encryptedText={encryptedText}
			target={target}
			onClick={handleClick}
			onAuxClick={handleAuxClick}
		/>
	);
};

export default HolyLink;
