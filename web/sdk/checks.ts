// SPDX-License-Identifier: MIT
import type { Check } from "../../src/shared/protocol.ts";

function isVisible(el: Element): boolean {
	return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}

/** Whether a check holds right now. Null if its selector isn't valid. */
export function holds({ kind, value }: Check): boolean | null {
	if (kind === "text" || kind === "absent") {
		// innerText has only what can be seen. Compare without case, which CSS can change.
		const found = document.body.innerText.toLowerCase().includes(value.toLowerCase());
		return kind === "text" ? found : !found;
	}
	try {
		return [...document.querySelectorAll(value)].some(
			(el) =>
				isVisible(el) && (kind === "element" || !el.matches(":disabled, [aria-disabled=true]")),
		);
	} catch {
		return null;
	}
}
