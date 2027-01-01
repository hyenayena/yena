// Bun's own socket can do what the common type does not tell of.
type BunSocket = WebSocket & {ping(): void; terminate(): void};

/** One WebSocket to the api's /ui: binary messages in order, awaitable reads with deadlines, the close code. */
export class LinkSocket {
	readonly #ws: BunSocket;
	readonly #items: Buffer[] = [];
	#waiter: (() => void) | undefined;
	closeCode: number | undefined;
	closed = false;
	/** Set once reads are streamed instead of awaited (the session). */
	onMessage: ((b: Buffer) => void) | undefined;
	onClose: ((code: number) => void) | undefined;
	/** When something last came from the server (a message, a ping or the answer to one). */
	heardAt = Date.now();

	private constructor(ws: WebSocket) {
		this.#ws = ws as BunSocket;
		ws.binaryType = 'arraybuffer';
		const heard = () => void (this.heardAt = Date.now());
		ws.addEventListener('ping' as 'message', heard);
		ws.addEventListener('pong' as 'message', heard);
		ws.onmessage = e => {
			heard();
			if (typeof e.data === 'string') return this.close(1003);
			const b = Buffer.from(e.data as ArrayBuffer);
			if (this.onMessage) this.onMessage(b);
			else this.#items.push(b);
			this.#wake();
		};
		ws.onclose = e => {
			this.closed = true;
			this.closeCode ??= e.code;
			this.#wake();
			this.onClose?.(this.closeCode);
		};
		ws.onerror = () => {};
	}

	/** Opens the socket; rejects when it does not open within `ms`. No Origin header is sent (the api refuses one). */
	static open(url: string, ms = 10_000): Promise<LinkSocket> {
		return new Promise((resolve, reject) => {
			let ws: WebSocket;
			try {
				ws = new WebSocket(url);
			} catch (err) {
				return reject(err);
			}
			const timer = setTimeout(() => {
				ws.close();
				reject(new Error(`No answer from ${url}`));
			}, ms);
			ws.onopen = () => {
				clearTimeout(timer);
				resolve(new LinkSocket(ws));
			};
			ws.onerror = () => {
				clearTimeout(timer);
				reject(new Error(`Cannot reach ${url}`));
			};
			ws.onclose = e => {
				clearTimeout(timer);
				reject(new Error(`${url} refused the connection${e.code ? ` (${e.code})` : ''}`));
			};
		});
	}

	#wake(): void {
		const w = this.#waiter;
		this.#waiter = undefined;
		w?.();
	}

	/** The next message, or undefined when the socket closes first or `ms` pass. */
	async next(ms: number): Promise<Buffer | undefined> {
		const end = Date.now() + ms;
		while (this.#items.length === 0 && !this.closed) {
			const left = end - Date.now();
			if (left <= 0) return undefined;
			await new Promise<void>(r => {
				const t = setTimeout(r, left);
				this.#waiter = () => {
					clearTimeout(t);
					r();
				};
			});
		}
		return this.#items.shift();
	}

	/** Hands everything queued, then each later message, to `fn`. */
	stream(fn: (b: Buffer) => void): void {
		this.onMessage = fn;
		for (const b of this.#items.splice(0)) fn(b);
	}

	send(b: Uint8Array): void {
		if (!this.closed) this.#ws.send(new Uint8Array(b));
	}

	/** Asks the server for a sign of life: it answers a ping at once. */
	ping(): void {
		if (!this.closed) this.#ws.ping();
	}

	/** Drops a connection whose other end is gone: a common close would wait for its answer. */
	drop(): void {
		if (!this.closed) this.#ws.terminate();
	}

	close(code = 1000): void {
		if (this.closed) return;
		this.closeCode ??= code;
		try {
			this.#ws.close(code);
		} catch {
			this.#ws.close();
		}
	}
}
