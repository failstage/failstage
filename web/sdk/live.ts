// SPDX-License-Identifier: MIT
import type { Target } from "../../src/shared/protocol.ts";
import type { ChosenFault, FaultStore } from "./faults.ts";

/** Connections that stay open: WebSocket and EventSource. */

export interface LiveHooks {
	faults: FaultStore;
	describe(url: string, method: string): Target | null;
	/** Reports one attempt to connect. */
	live(target: Target, chosen: ChosenFault | null, status: number, startedAt: number): void;
}

const CONNECTING = 0;
const CLOSED = 3;

/** WebSockets belong to the same service as its HTTP endpoints. */
function describe(hooks: LiveHooks, url: string | URL, method: string): Target | null {
	try {
		const { href } = new URL(url, document.baseURI);
		return hooks.describe(href.replace(/^ws/, "http"), method);
	} catch {
		// Let the real constructor report the invalid address.
		return null;
	}
}

/** Only failures that make sense before any data arrives apply here. */
function choose(hooks: LiveHooks, target: Target): ChosenFault | null {
	const chosen = hooks.faults.choose(target);
	return chosen && ["down", "http", "hang", "latency"].includes(chosen.fault.type) ? chosen : null;
}

/**
 * An object that apps can't tell from the real one. It must be a true
 * EventTarget, because listeners rely on the browser's internal state.
 */
function standIn(prototype: object, properties: PropertyDescriptorMap): EventTarget {
	const target = new EventTarget();
	Object.setPrototypeOf(target, prototype);
	for (const name of ["onopen", "onmessage", "onerror", "onclose"]) {
		Object.defineProperty(target, name, { value: null, writable: true });
	}
	return Object.defineProperties(target, properties);
}

function emit(target: EventTarget, event: Event): void {
	target.dispatchEvent(event);
	const handlers: object = target;
	const handler = (handlers as Record<string, unknown>)[`on${event.type}`];
	if (typeof handler === "function") {
		handler.call(target, event);
	}
}

function copy(event: Event): Event {
	if (event instanceof MessageEvent) {
		const { data, origin, lastEventId } = event as MessageEvent<unknown>;
		return new MessageEvent(event.type, { data, origin, lastEventId });
	}
	if (event instanceof CloseEvent) {
		const { code, reason, wasClean } = event;
		return new CloseEvent(event.type, { code, reason, wasClean });
	}
	return new Event(event.type);
}

/** Calls back after the delay, or when the fault ends if there is none. */
function later(chosen: ChosenFault, faults: FaultStore, callback: () => void): () => void {
	const { fault } = chosen;
	if (fault.type === "hang") {
		return faults.whenReleased(chosen, callback);
	}
	const timer = setTimeout(callback, fault.type === "latency" ? fault.latencyMs : 20);
	return () => clearTimeout(timer);
}

function patchWebSocket(hooks: LiveHooks): void {
	const Native = window.WebSocket;
	/** Connections to cut when an outage of their service starts. */
	const open = new Map<WebSocket, Target>();

	hooks.faults.onStart = () => {
		for (const [socket, target] of open) {
			const chosen = choose(hooks, target);
			if (chosen?.fault.type === "down" || chosen?.fault.type === "http") {
				hooks.live(target, chosen, 0, performance.now());
				socket.close();
			}
		}
	};

	function watch(socket: WebSocket, target: Target): void {
		const startedAt = performance.now();
		let opened = false;
		socket.addEventListener("open", () => {
			opened = true;
			open.set(socket, target);
			hooks.live(target, null, 101, startedAt);
		});
		socket.addEventListener("close", () => {
			open.delete(socket);
			if (!opened) {
				hooks.live(target, null, 0, startedAt);
			}
		});
	}

	function broken(url: string, protocols: Array<string>, target: Target, chosen: ChosenFault) {
		let state = CONNECTING;
		let real: WebSocket | null = null;
		let binaryType: BinaryType = "blob";
		const fake = standIn(Native.prototype, {
			url: { value: new URL(url, document.baseURI).href.replace(/^http/, "ws") },
			readyState: { get: () => real?.readyState ?? state },
			bufferedAmount: { get: () => real?.bufferedAmount ?? 0 },
			protocol: { get: () => real?.protocol ?? "" },
			extensions: { get: () => real?.extensions ?? "" },
			binaryType: {
				get: () => binaryType,
				set(value: BinaryType) {
					binaryType = value;
					if (real) {
						real.binaryType = value;
					}
				},
			},
			send: {
				value(data: string | Blob | BufferSource) {
					if (real) {
						real.send(data);
					} else if (state === CONNECTING) {
						throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
					}
				},
			},
			close: {
				value(code?: number, reason?: string) {
					if (real) {
						real.close(code, reason);
					} else if (state === CONNECTING) {
						cancel();
						setTimeout(fail, 0);
					}
				},
			},
		});
		function fail(): void {
			if (state !== CLOSED) {
				state = CLOSED;
				emit(fake, new Event("error"));
				emit(fake, new CloseEvent("close", { code: 1006, wasClean: false }));
			}
		}
		const cancel = later(chosen, hooks.faults, () => {
			if (chosen.fault.type !== "latency") {
				fail();
				return;
			}
			real = new Native(url, protocols);
			real.binaryType = binaryType;
			for (const type of ["open", "message", "error", "close"]) {
				real.addEventListener(type, (event) => emit(fake, copy(event)));
			}
		});
		hooks.live(target, chosen, 0, performance.now());
		return fake;
	}

	window.WebSocket = new Proxy(Native, {
		construct(_, args: [string | URL, (string | Array<string>)?], newTarget: unknown) {
			const [url, protocols = []] = args;
			const target = describe(hooks, url, "WS");
			// Classes that extend WebSocket need the real one.
			const chosen = target && newTarget === window.WebSocket ? choose(hooks, target) : null;
			if (target && chosen) {
				return broken(String(url), [protocols].flat(), target, chosen);
			}
			const socket = Reflect.construct(Native, args, newTarget as () => void) as WebSocket;
			if (target) {
				watch(socket, target);
			}
			return socket;
		},
	});
}

function patchEventSource(hooks: LiveHooks): void {
	const Native = window.EventSource;

	function broken(url: string, init: EventSourceInit, target: Target, chosen: ChosenFault) {
		// A refused stream retries by itself. After an HTTP error, it never does.
		const isFinal = chosen.fault.type === "http";
		let state = CONNECTING;
		let real: EventSource | null = null;
		let stopWaiting = () => {};
		const types = new Set(["open", "message", "error"]);
		const forward = (type: string) =>
			real?.addEventListener(type, (event) => emit(fake, copy(event)));
		const fake = standIn(Native.prototype, {
			url: { value: new URL(url, document.baseURI).href },
			withCredentials: { value: init.withCredentials ?? false },
			readyState: { get: () => real?.readyState ?? state },
			close: {
				value() {
					stopWaiting();
					real?.close();
					state = 2;
				},
			},
			addEventListener: {
				value(type: string, ...rest: [EventListener, AddEventListenerOptions?]) {
					// Servers can name their own events.
					if (!types.has(type)) {
						types.add(type);
						forward(type);
					}
					EventTarget.prototype.addEventListener.call(fake, type, ...rest);
				},
			},
		});
		function connect(): void {
			real = new Native(url, init);
			types.forEach(forward);
		}
		stopWaiting = later(chosen, hooks.faults, () => {
			if (chosen.fault.type === "latency" || chosen.fault.type === "hang") {
				connect();
				return;
			}
			state = isFinal ? 2 : CONNECTING;
			if (!isFinal) {
				stopWaiting = hooks.faults.whenReleased(chosen, connect);
			}
			emit(fake, new Event("error"));
		});
		hooks.live(target, chosen, 0, performance.now());
		return fake;
	}

	window.EventSource = new Proxy(Native, {
		construct(_, args: [string | URL, EventSourceInit?], newTarget: unknown) {
			const [url, init = {}] = args;
			const target = describe(hooks, url, "SSE");
			const chosen = target && newTarget === window.EventSource ? choose(hooks, target) : null;
			if (target && chosen) {
				return broken(String(url), init, target, chosen);
			}
			const source = Reflect.construct(Native, args, newTarget as () => void) as EventSource;
			if (target) {
				const startedAt = performance.now();
				const report = (status: number) => () => {
					// It reconnects by itself, and only the first attempt matters.
					if (!reported) {
						reported = true;
						hooks.live(target, null, status, startedAt);
					}
				};
				let reported = false;
				source.addEventListener("open", report(200));
				source.addEventListener("error", report(0));
			}
			return source;
		},
	});
}

export function patchLive(hooks: LiveHooks): void {
	patchWebSocket(hooks);
	patchEventSource(hooks);
}
