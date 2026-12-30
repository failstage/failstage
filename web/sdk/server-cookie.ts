// SPDX-License-Identifier: MIT
import type { Failure } from "../../src/shared/protocol.ts";

/** Read by @failstage/node, so that requests made while rendering fail too. */
export const SERVER_COOKIE = "failstage_session";

export interface HeldFault extends Failure {
	experimentId: string;
	/** When a later stage of an outage begins. Without it, the fault is active. */
	since?: number;
	/** When the fault ends, even if nothing says so. */
	until: number;
}

export interface ServerSession {
	s: string;
	experimentId?: string;
	label?: string;
}

export function encodeSession(session: ServerSession): string {
	return encodeURIComponent(JSON.stringify(session));
}

export function writeServerCookie(sessionId: string, held: Array<HeldFault>): void {
	const value = encodeSession({ s: sessionId, experimentId: held[0]?.experimentId });
	if (!held.length) {
		const existing = document.cookie
			.split(/;\s*/)
			.find((entry) => entry.startsWith(SERVER_COOKIE + "="));
		try {
			const active =
				existing &&
				(JSON.parse(decodeURIComponent(existing.slice(SERVER_COOKIE.length + 1))) as ServerSession);
			if (active && active.experimentId && active.s !== sessionId) {
				return;
			}
		} catch {
			/* Replace malformed cookies. */
		}
	}
	document.cookie =
		SERVER_COOKIE +
		"=" +
		value +
		"; Path=/; SameSite=Lax" +
		(held.length ? "; Max-Age=6" : "") +
		(location.protocol === "https:" ? "; Secure" : "");
}
