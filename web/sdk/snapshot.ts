// SPDX-License-Identifier: MIT
import type { PageSnapshot } from "../../src/shared/protocol.ts";

export const OWN_ELEMENT = "data-failstage";
const MAX_HTML = 600_000;
const SKIP = new Set([
	"SCRIPT",
	"STYLE",
	"NOSCRIPT",
	"TEMPLATE",
	"TEXTAREA",
	"SELECT",
	"INPUT",
	"IFRAME",
	"OBJECT",
	"EMBED",
	"CANVAS",
	"VIDEO",
	"AUDIO",
	"IMG",
	"SVG",
]);

/** Only geometry, browser-normalized colours and text bars cross the boundary.
 * Never copy markup, style rules, identifiers or characters from the page. */
export function takeSnapshot(): PageSnapshot {
	let text = 0;
	let nodes = 0;
	let html = '<!doctype html><body style="margin:0;overflow:hidden">';
	const color = (value: string) => (/^rgba?\([\d.,% ]+\)$/.test(value) ? value : "transparent");
	function box(rect: DOMRect, background: string, radius: string, line = false) {
		if (
			html.length > MAX_HTML ||
			!rect.width ||
			!rect.height ||
			rect.bottom < 0 ||
			rect.right < 0 ||
			rect.top > innerHeight ||
			rect.left > innerWidth
		) {
			return;
		}
		const height = Math.round(rect.height * (line ? 0.64 : 1));
		const top = Math.round(rect.top + (rect.height - height) / 2);
		html +=
			'<div style="position:absolute;left:' +
			Math.round(rect.left) +
			"px;top:" +
			top +
			"px;width:" +
			Math.round(rect.width) +
			"px;height:" +
			height +
			"px;background:" +
			background +
			";border-radius:" +
			radius +
			";opacity:" +
			(line ? 0.65 : 1) +
			'"></div>';
	}
	function walk(parent: ParentNode, visible: boolean, ink: string) {
		for (const child of parent.childNodes) {
			if (child instanceof Text && visible) {
				const count = child.data.replaceAll(/\s/g, "").length;
				text += count;
				if (count && html.length <= MAX_HTML) {
					const range = document.createRange();
					range.selectNodeContents(child);
					for (const rect of range.getClientRects()) {
						box(rect, ink, "2px", true);
					}
				}
			} else if (child instanceof Element && !child.hasAttribute(OWN_ELEMENT)) {
				const tag = child.tagName.toUpperCase();
				const show = child.checkVisibility({ opacityProperty: true, visibilityProperty: true });
				let foreground = ink;
				if (show) {
					nodes++;
					const style = getComputedStyle(child);
					foreground = color(style.color);
					const background = SKIP.has(tag) ? "#9994" : color(style.backgroundColor);
					if (background !== "rgba(0, 0, 0, 0)") {
						box(
							child.getBoundingClientRect(),
							background,
							Math.round(Number.parseFloat(style.borderRadius) || 0) + "px",
						);
					}
				}
				if (!SKIP.has(tag)) {
					if (child.shadowRoot) {
						walk(child.shadowRoot, show, foreground);
					}
					walk(child, show, foreground);
				}
			}
		}
	}
	if (document.body) {
		walk(document.documentElement, true, "#333");
	}
	return {
		html: html.length > MAX_HTML ? "" : html,
		text,
		nodes,
		width: innerWidth,
		height: innerHeight,
	};
}
