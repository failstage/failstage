// SPDX-License-Identifier: MIT
import type { Target } from "../../src/shared/protocol.ts";
import { OPTIONAL_HEADER, strip, syntheticReply } from "./faults.ts";
import type { ChosenFault, FaultStore } from "./faults.ts";

export interface RequestRecord {
	/** `aborted` means that the app itself cancelled the request. */
	done(status: number, aborted?: boolean): void;
}

export interface Hooks {
	faults: FaultStore;
	/** Returns null for URLs that aren't tracked, such as `blob:`. */
	describe(url: string, method: string, body: string | null): Target | null;
	begin(target: Target, chosen: ChosenFault | null): RequestRecord;
}

const NETWORK_ERROR = "Failed to fetch";

function abortReason(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** Waits for `ms`, or until the fault ends when `ms` is null. */
function pause(
	ms: number | null,
	signal: AbortSignal | undefined,
	faults: FaultStore,
	chosen: ChosenFault,
) {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortReason(signal));
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		let cancelRelease = () => {};
		const onAbort = () => {
			clearTimeout(timer);
			cancelRelease();
			reject(abortReason(signal!));
		};
		const finish = () => {
			signal?.removeEventListener("abort", onAbort);
			cancelRelease();
			resolve();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (ms === null) {
			cancelRelease = faults.whenReleased(chosen, finish);
		} else {
			timer = setTimeout(finish, ms);
		}
	});
}

function reply(body: string, status: number, url: string, contentType = "application/json") {
	const response = new Response(body, { status, headers: { "content-type": contentType } });
	Object.defineProperty(response, "url", { value: url });
	return response;
}

export function patchFetch(hooks: Hooks): void {
	const original = window.fetch;

	async function withFault(
		chosen: ChosenFault,
		call: () => Promise<Response>,
		signal: AbortSignal | undefined,
		url: string,
	): Promise<Response> {
		const { fault } = chosen;
		if (fault.type === "latency") {
			await pause(fault.latencyMs, signal, hooks.faults, chosen);
			return call();
		}
		if (fault.type === "hang") {
			await pause(null, signal, hooks.faults, chosen);
			throw new TypeError(NETWORK_ERROR);
		}
		if (fault.type === "partial") {
			const real = await call();
			if (!real.ok) {
				return real;
			}
			return reply(strip(await real.text(), real.headers.get(OPTIONAL_HEADER)), 200, url);
		}
		// Answer on a later tick, as a real network would.
		await pause(20, signal, hooks.faults, chosen);
		const synthetic = syntheticReply(fault);
		if (!synthetic) {
			throw new TypeError(NETWORK_ERROR);
		}
		return reply(synthetic.body, synthetic.status, url);
	}

	window.fetch = function failstageFetch(input: RequestInfo | URL, init?: RequestInit) {
		// The body of a Request can only be read later, so wait for it only if it matters.
		if (
			input instanceof Request &&
			init?.body === undefined &&
			input.method === "POST" &&
			!input.bodyUsed &&
			/graphql|\/gql\b/i.test(input.url)
		) {
			return input
				.clone()
				.text()
				.then((body) => run(input, init, body));
		}
		return run(input, init, typeof init?.body === "string" ? init.body : null);
	};

	function run(
		input: RequestInfo | URL,
		init: RequestInit | undefined,
		body: string | null,
	): Promise<Response> {
		const call = () => original.call(window, input, init);
		let target: Target | null = null;
		let url = "";
		let signal: AbortSignal | undefined;
		try {
			const request = input instanceof Request ? input : null;
			url = new URL(request?.url ?? String(input), document.baseURI).href;
			signal = init?.signal ?? request?.signal ?? undefined;
			target = hooks.describe(url, init?.method ?? request?.method ?? "GET", body);
		} catch {
			// Let the real fetch report the invalid input.
		}
		if (!target) {
			return call();
		}
		const chosen = hooks.faults.choose(target);
		const record = hooks.begin(target, chosen);
		const result = chosen ? withFault(chosen, call, signal, url) : call();
		result.then(
			(response) => record.done(response.status),
			() => record.done(0, signal?.aborted ?? false),
		);
		return result;
	}
}

interface XhrState {
	method: string;
	url: string;
	async: boolean;
	/** Stops a simulated wait. Set only while one is in progress. */
	cancel: (() => void) | null;
}

const OVERRIDDEN = [
	"readyState",
	"status",
	"statusText",
	"response",
	"responseText",
	"responseURL",
	"getResponseHeader",
	"getAllResponseHeaders",
] as const;

export function patchXhr(hooks: Hooks): void {
	const proto = XMLHttpRequest.prototype;
	const { open, send, abort } = proto;
	const states = new WeakMap<XMLHttpRequest, XhrState>();

	function override(
		xhr: XMLHttpRequest,
		values: Partial<Record<(typeof OVERRIDDEN)[number], unknown>>,
	) {
		for (const [name, value] of Object.entries(values)) {
			Object.defineProperty(xhr, name, { configurable: true, value });
		}
	}

	function parse(xhr: XMLHttpRequest, body: string): unknown {
		if (xhr.responseType === "json") {
			try {
				return JSON.parse(body);
			} catch {
				return null;
			}
		}
		if (xhr.responseType === "blob") {
			return new Blob([body]);
		}
		if (xhr.responseType === "arraybuffer") {
			return new TextEncoder().encode(body).buffer;
		}
		return body;
	}

	/** Ends the request without the network, firing the events a real one would. */
	function finish(
		xhr: XMLHttpRequest,
		event: "load" | "error" | "timeout" | "abort",
		status: number,
		body: string,
		url: string,
	): void {
		const header = (name: string) =>
			event === "load" && name.toLowerCase() === "content-type" ? "application/json" : null;
		override(xhr, {
			readyState: 4,
			status,
			statusText: "",
			response: event === "load" ? parse(xhr, body) : xhr.responseType ? null : "",
			responseText: event === "load" ? body : "",
			responseURL: event === "load" ? url : "",
			getResponseHeader: header,
			getAllResponseHeaders: () => (event === "load" ? "content-type: application/json\r\n" : ""),
		});
		xhr.dispatchEvent(new Event("readystatechange"));
		xhr.dispatchEvent(new ProgressEvent(event));
		xhr.dispatchEvent(new ProgressEvent("loadend"));
	}

	proto.open = function failstageOpen(
		this: XMLHttpRequest,
		method: string,
		url: string | URL,
		async: boolean = true,
		user?: string | null,
		password?: string | null,
	) {
		states.get(this)?.cancel?.();
		for (const name of OVERRIDDEN) {
			Reflect.deleteProperty(this, name);
		}
		states.set(this, { method, url: String(url), async, cancel: null });
		open.call(this, method, url, async, user, password);
	};

	proto.abort = function failstageAbort(this: XMLHttpRequest) {
		const state = states.get(this);
		if (state?.cancel) {
			state.cancel();
			finish(this, "abort", 0, "", state.url);
			return;
		}
		abort.call(this);
	};

	proto.send = function failstageSend(
		this: XMLHttpRequest,
		body?: Document | XMLHttpRequestBodyInit | null,
	) {
		const state = states.get(this);
		let target: Target | null = null;
		let url = "";
		try {
			if (state) {
				url = new URL(state.url, document.baseURI).href;
				target = hooks.describe(url, state.method, typeof body === "string" ? body : null);
			}
		} catch {
			// Let the real send report the problem.
		}
		if (!state || !target) {
			send.call(this, body);
			return;
		}
		// Waiting can't be simulated for synchronous requests, so leave them alone.
		const chosen = state.async ? hooks.faults.choose(target) : null;
		const record = hooks.begin(target, chosen);
		let aborted = false;
		this.addEventListener("abort", () => (aborted = true), { once: true });
		this.addEventListener("loadend", () => record.done(this.status, aborted), { once: true });
		if (!chosen) {
			send.call(this, body);
			return;
		}

		const { fault } = chosen;
		/** Waits, but gives up first if the app has set a shorter timeout. */
		const wait = (ms: number | null, then: () => void) => {
			const timeout = this.timeout > 0 ? this.timeout : Infinity;
			const timesOut = timeout < (ms ?? Infinity);
			let cancelRelease = () => {};
			let timer: ReturnType<typeof setTimeout> | undefined;
			const stop = () => {
				clearTimeout(timer);
				cancelRelease();
				state.cancel = null;
			};
			state.cancel = stop;
			const delay = Math.min(timeout, ms ?? Infinity);
			if (delay !== Infinity) {
				timer = setTimeout(() => {
					stop();
					if (timesOut) {
						finish(this, "timeout", 0, "", url);
					} else {
						then();
					}
				}, delay);
			}
			if (ms === null) {
				cancelRelease = hooks.faults.whenReleased(chosen, () => {
					stop();
					then();
				});
			}
		};
		const synthetic = syntheticReply(fault);
		if (fault.type === "latency") {
			wait(fault.latencyMs, () => send.call(this, body));
		} else if (fault.type === "partial") {
			const rewrite = () => {
				if (this.readyState !== 4 || this.status < 200 || this.status >= 300) {
					return;
				}
				let text: string;
				if (this.responseType === "json") {
					text = JSON.stringify(this.response);
				} else if (this.responseType === "" || this.responseType === "text") {
					text = this.responseText;
				} else {
					return;
				}
				// Asking for one header by name logs an error when it isn't exposed.
				const optional = this.getAllResponseHeaders()
					.split("\r\n")
					.find((line) => line.toLowerCase().startsWith(`${OPTIONAL_HEADER}:`));
				const stripped = strip(text, optional?.slice(OPTIONAL_HEADER.length + 1));
				override(this, { response: parse(this, stripped), responseText: stripped });
			};
			// Capture runs before the app's own handlers.
			this.addEventListener("readystatechange", rewrite, { capture: true });
			this.addEventListener(
				"loadend",
				() => this.removeEventListener("readystatechange", rewrite, true),
				{
					once: true,
				},
			);
			send.call(this, body);
		} else if (fault.type === "hang") {
			wait(null, () => finish(this, "error", 0, "", url));
		} else if (synthetic) {
			wait(20, () => finish(this, "load", synthetic.status, synthetic.body, url));
		} else {
			wait(20, () => finish(this, "error", 0, "", url));
		}
	};
}
