// SPDX-License-Identifier: MIT
import type { SdkCommand, SdkMessage, TelemetryEvent } from "../../src/shared/protocol.ts";

/** The real one, before outages of WebSockets are added to it. */
const NativeWebSocket = window.WebSocket;
const MAX_BUFFER = 1000;
const BATCH = 200;

export class Connection {
	private socket: WebSocket | null = null;
	private buffer: Array<TelemetryEvent> = [];
	private failures = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** The first command means that the server knows this session. */
	private isKnown = false;

	constructor(
		private readonly url: string,
		private readonly route: () => string,
		private readonly handlers: {
			hello: () => SdkMessage;
			command: (command: SdkCommand) => void;
			open: () => void;
			closed: () => void;
		},
	) {}

	connect(): void {
		const socket = new NativeWebSocket(this.url);
		this.socket = socket;
		this.isKnown = false;
		socket.addEventListener("open", () => {
			this.failures = 0;
			this.send(this.handlers.hello());
			this.handlers.open();
			this.flush();
		});
		socket.addEventListener("message", (event) => {
			this.isKnown = true;
			this.handlers.command(JSON.parse(String(event.data)) as SdkCommand);
		});
		socket.addEventListener("close", () => {
			this.handlers.closed();
			const delay = Math.min(60_000, 1000 * 2 ** this.failures++) * (0.5 + Math.random() / 2);
			setTimeout(() => this.connect(), delay);
		});
	}

	queue(event: TelemetryEvent): void {
		this.buffer.push(event);
		if (this.buffer.length > MAX_BUFFER) {
			this.buffer.shift();
		}
		this.timer ??= setTimeout(() => this.flush(), 500);
	}

	flush(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		while (this.buffer.length > 0 && this.socket?.readyState === NativeWebSocket.OPEN) {
			this.send({ type: "events", route: this.route(), events: this.buffer.splice(0, BATCH) });
		}
	}

	/** Waits until everything was handed to the network, but not forever. */
	async drain(isConnecting: boolean): Promise<void> {
		const giveUp = performance.now() + 3000;
		const isDone = () => (isConnecting ? this.isKnown : this.socket?.bufferedAmount === 0);
		while (!isDone() && performance.now() < giveUp) {
			await new Promise((resolve) => {
				setTimeout(resolve, 25);
			});
		}
	}

	send(message: SdkMessage): void {
		if (this.socket?.readyState === NativeWebSocket.OPEN) {
			this.socket.send(JSON.stringify(message));
		}
	}
}
