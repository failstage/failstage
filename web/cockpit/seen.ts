import { useEffect } from "react";
import type { AppPage } from "../../src/shared/protocol.ts";
import { call } from "./api.ts";

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Tells the server which page is open, so that the administrator sees whether
 * the app is used. Does nothing without a workspace or while the page is unknown.
 */
export function useSeen(workspace: string | null, page: AppPage | null): void {
	useEffect(() => {
		if (!workspace || !page) {
			return;
		}
		let day = "";
		const send = () => {
			// A tab can stay open for days. Coming back to it counts once a day.
			if (document.visibilityState === "visible" && day !== today()) {
				day = today();
				call("/seen", "POST", { workspace, page }).catch(() => {});
			}
		};
		send();
		document.addEventListener("visibilitychange", send);
		return () => document.removeEventListener("visibilitychange", send);
	}, [workspace, page]);
}
