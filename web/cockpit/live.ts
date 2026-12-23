import { useCallback, useEffect, useRef, useState } from "react";
import type {
	CockpitMessage,
	Experiment,
	LiveSession,
	Overview,
	TelemetryEvent,
} from "../../src/shared/protocol.ts";
import { call } from "./api.ts";

export interface FeedItem {
	id: number;
	code: string;
	event: TelemetryEvent;
}

const REFRESH = 4000;

/** Live state of a project, plus its learned history. */
export function useProject(projectId: string) {
	const [connected, setConnected] = useState(false);
	const [sessions, setSessions] = useState<Array<LiveSession>>([]);
	const [running, setRunning] = useState<Array<Experiment>>([]);
	const [feed, setFeed] = useState<Array<FeedItem>>([]);
	const [overview, setOverview] = useState<Overview | null>(null);
	const [history, setHistory] = useState<Array<Experiment>>([]);
	const nextId = useRef(0);

	const refresh = useCallback(async () => {
		const [o, h] = await Promise.all([
			call<Overview>(`/projects/${projectId}/overview`),
			call<Array<Experiment>>(`/projects/${projectId}/experiments`),
		]);
		setOverview(o);
		setHistory(h);
	}, [projectId]);

	useEffect(() => {
		let stopped = false;
		let socket: WebSocket | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let pending: ReturnType<typeof setTimeout> | undefined;
		// Refreshing can fail while offline. The next event tries again.
		const refreshSoon = (delay: number) => {
			pending ??= setTimeout(() => {
				pending = undefined;
				refresh().catch(() => {});
			}, delay);
		};
		const connect = () => {
			const url = new URL(`/api/projects/${projectId}/live`, location.href);
			url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
			socket = new WebSocket(url);
			socket.addEventListener("open", () => {
				setConnected(true);
				refreshSoon(0);
			});
			socket.addEventListener("message", ({ data }) => {
				if (stopped) {
					return;
				}
				const message = JSON.parse(String(data)) as CockpitMessage;
				if (message.type === "sessions") {
					setSessions(message.sessions);
				} else if (message.type === "experiments") {
					setRunning(message.running);
					refreshSoon(500);
				} else {
					const items = message.events.map((event) => ({
						id: nextId.current++,
						code: message.code,
						event,
					}));
					setFeed((old) => [...items.reverse(), ...old].slice(0, 80));
					refreshSoon(REFRESH);
				}
			});
			socket.addEventListener("close", () => {
				if (stopped) {
					return;
				}
				setConnected(false);
				retry = setTimeout(connect, 2000);
			});
		};
		connect();
		return () => {
			stopped = true;
			clearTimeout(retry);
			clearTimeout(pending);
			socket?.close();
		};
	}, [projectId, refresh]);

	return { connected, sessions, running, feed, overview, history, refresh };
}

export type ProjectState = ReturnType<typeof useProject>;
