// SPDX-License-Identifier: MIT
import type { PageSnapshot } from "../../src/shared/protocol.ts";

/** Marks the SDK's own elements, which are left out of snapshots. */
export const OWN_ELEMENT = "data-failstage";

const MAX_CSS = 300_000;
const MAX_HTML = 600_000;
const SKIP = new Set(["SCRIPT", "NOSCRIPT", "TEMPLATE", "STYLE", "LINK", "META", "BASE", "TITLE"]);
const REPLACED = new Set([
	"IMG",
	"PICTURE",
	"VIDEO",
	"CANVAS",
	"IFRAME",
	"OBJECT",
	"EMBED",
	"AUDIO",
]);
const VOID = new Set(["BR", "HR", "INPUT", "WBR", "COL", "AREA", "SOURCE", "TRACK"]);
/** Layout only. Anything that can hold user data, such as `href`, is left out. */
const ATTRIBUTES = new Set(
	(
		"class style dir type rows cols colspan rowspan open disabled checked hidden role width height " +
		"viewbox d fill stroke stroke-width stroke-linecap stroke-linejoin cx cy r rx ry x y x1 y1 x2 y2 " +
		"points transform fill-rule clip-rule opacity xmlns preserveaspectratio"
	).split(" "),
);

/** Hides what text says but keeps its length, so the layout stays the same. */
export function mask(text: string): string {
	return text
		.replaceAll(/\p{Lu}/gu, "X")
		.replaceAll(/[\p{L}\p{M}]/gu, (char) => (char === "X" ? char : "x"))
		.replaceAll(/\p{N}/gu, "0");
}

function escape(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

/** Snapshots must never load anything, so URLs in styles are removed. */
function withoutUrls(css: string): string {
	return css.replaceAll(/url\((?:"[^"]*"|'[^']*'|[^)]*)\)/gi, "none");
}

function cssOf(sheets: Iterable<CSSStyleSheet>): string {
	let css = "";
	for (const sheet of sheets) {
		if (sheet.disabled) {
			continue;
		}
		try {
			for (const rule of sheet.cssRules) {
				if (rule instanceof CSSImportRule) {
					if (rule.styleSheet) {
						css += cssOf([rule.styleSheet]);
					}
				} else if (!(rule instanceof CSSFontFaceRule)) {
					css += `${rule.cssText}\n`;
				}
				if (css.length > MAX_CSS) {
					return css;
				}
			}
		} catch {
			// The rules of a cross-origin stylesheet can't be read.
		}
	}
	return css;
}

function styleTag(css: string): string {
	return `<style>${withoutUrls(css).replaceAll("</", String.raw`<\/`)}</style>`;
}

export function takeSnapshot(): PageSnapshot {
	let text = 0;
	let nodes = 0;

	function children(parent: ParentNode, visible: boolean): string {
		let html = "";
		for (const child of parent.childNodes) {
			if (child instanceof Text) {
				if (visible) {
					text += child.data.replaceAll(/\s/g, "").length;
				}
				html += escape(mask(child.data));
			} else if (child instanceof Element) {
				html += element(child);
			}
		}
		return html;
	}

	function element(el: Element): string {
		const tag = el.tagName.toUpperCase();
		if (SKIP.has(tag) || el.hasAttribute(OWN_ELEMENT)) {
			return "";
		}
		const visible = el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
		if (visible) {
			nodes++;
		}
		if (REPLACED.has(tag)) {
			const { width, height } = el.getBoundingClientRect();
			return `<span style="display:inline-block;background:#9993;width:${Math.round(width)}px;height:${Math.round(height)}px"></span>`;
		}
		const name = el.tagName.toLowerCase();
		let attributes = "";
		for (const { name: key, value } of el.attributes) {
			// Ids are needed by stylesheets, but one with digits may identify a person.
			const allowed = ATTRIBUTES.has(key.toLowerCase()) || (key === "id" && !/\d/.test(value));
			if (allowed) {
				attributes += ` ${key}="${escape(key === "style" ? withoutUrls(value) : value)}"`;
			}
		}
		if (VOID.has(tag)) {
			return `<${name}${attributes}>`;
		}
		let inner = "";
		if (el.shadowRoot) {
			const css = cssOf([...el.shadowRoot.styleSheets, ...el.shadowRoot.adoptedStyleSheets]);
			inner += `<template shadowrootmode="open">${styleTag(css)}${children(el.shadowRoot, visible)}</template>`;
		}
		// What someone typed in a textarea is a child node, so leave it out.
		if (tag !== "TEXTAREA") {
			inner += children(el, visible);
		}
		return `<${name}${attributes}>${inner}</${name}>`;
	}

	const css = cssOf([...document.styleSheets, ...document.adoptedStyleSheets]);
	const body = document.body ? element(document.body) : "<body></body>";
	const rootClass = escape(document.documentElement.className);
	const rootStyle = escape(withoutUrls(document.documentElement.getAttribute("style") ?? ""));
	const html = `<!doctype html><html class="${rootClass}" style="${rootStyle}"><head>${styleTag(css)}</head>${body}</html>`;
	return {
		// A page that is too large keeps its counts, which the results rely on.
		html: html.length > MAX_HTML ? "" : html,
		text,
		nodes,
		width: window.innerWidth,
		height: window.innerHeight,
	};
}
