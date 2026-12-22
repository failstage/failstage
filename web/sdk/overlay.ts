// SPDX-License-Identifier: MIT
import { OWN_ELEMENT } from "./snapshot.ts";

let badge: HTMLElement | null = null;

/** A shadow root keeps the host page's styles out, and ours in. */
function show(content: string, css: string): HTMLElement {
	const host = document.createElement("div");
	host.setAttribute(OWN_ELEMENT, "");
	const root = host.attachShadow({ mode: "closed" });
	const box = document.createElement("div");
	box.textContent = content;
	box.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;font-family:system-ui,sans-serif;${css}`;
	root.append(box);
	document.documentElement.append(host);
	return host;
}

export function setBadge(active: boolean): void {
	badge?.remove();
	badge = active
		? show(
				"Simulated outage in progress",
				"left:12px;bottom:12px;padding:6px 10px;border-radius:6px;background:#7a1f12;color:#fff;font-size:12px",
			)
		: null;
}

export function identify(code: string): void {
	const host = show(
		code,
		"left:50%;top:24px;transform:translateX(-50%);padding:12px 24px;border-radius:10px;background:#111;color:#fff;font-size:40px;font-weight:600;letter-spacing:.08em",
	);
	setTimeout(() => host.remove(), 4000);
}
