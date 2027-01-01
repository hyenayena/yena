import {MAX_PLAINTEXT, REKEY_TEXT} from '../noise/transport.js';
import {scanMessage, StreamScanner} from '../protocol/scan.js';
import {closeMessage, LinkError, type Established} from './handshake.js';

export type Message = {t: string; [key: string]: unknown};

/** The ui keeps what the api has not acknowledged for 5 minutes or 8 MiB: a chat message with pictures is up to 4 MiB (the api keeps 4 MiB). */
export const LIMITS = {keepMs: 5 * 60_000, keepBytes: 8 * 1024 * 1024, ackEvery: 64, ackMs: 1000, helloMs: 5000} as const;
/** The connection is asked for a sign of life when it is silent, and at once after the computer slept: a cut one often looks whole. */
export const ALIVE = {tickMs: 1000, quietMs: 20_000, answerMs: 8000, sleptMs: 10_000, wakeAnswerMs: 3000};
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 15_000];

export type Status =
	| {state: 'connecting'; attempt: number}
	| {state: 'connected'; resumed: boolean; api: string}
	| {state: 'waiting'; ms: number; reason: string}
	| {state: 'stopped'; error: LinkError};

export type SessionDeps = {
	/** Opens a connection and finishes its handshake (connect, or pair for the first one). */
	establish: () => Promise<Established>;
	hello: {ui: string; platform: string; arch: string};
	onMessage: (m: Message) => void;
	onStatus?: (s: Status) => void;
	/** The api started a fresh session: what the ui knew about runs, terminals and the chat is gone. */
	onFresh?: () => void;
	/** The secret scanner stopped a message: `out` was never sent, `in` was dropped. */
	onBlocked?: (m: Message, pattern: string, dir: 'in' | 'out') => void;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
};

type Kept = {seq: number; text: string; bytes: number; at: number};

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * The ui's side of a link session: numbered messages with acks, kept until acknowledged, sent again after a
 * reconnect that resumes; reconnects by itself with backoff until stopped or the server refuses the device.
 */
export class LinkSession {
	readonly #deps: SessionDeps;
	readonly #scanner = new StreamScanner();
	#conn: Established | undefined;
	#id: string | undefined;
	#inSeq = 0;
	#outSeq = 0;
	#kept: Kept[] = [];
	#keptBytes = 0;
	#unacked = 0;
	#ackTimer: ReturnType<typeof setTimeout> | undefined;
	#stopped = false;
	#loop: Promise<void> | undefined;
	#connected: (() => void)[] = [];
	#watch: ReturnType<typeof setInterval> | undefined;
	#askedAt: number | undefined;
	#answerMs = 0;
	#retryNow: (() => void) | undefined;
	api = '';

	constructor(deps: SessionDeps) {
		this.#deps = deps;
	}

	get connected(): boolean {
		return this.#conn !== undefined;
	}

	#now(): number {
		return (this.#deps.now ?? Date.now)();
	}

	/** Starts connecting; resolves once the first connection is up, rejects when it cannot be made at all. */
	start(): Promise<void> {
		const first = new Promise<void>((resolve, reject) => {
			const off = (s: Status) => {
				if (s.state === 'connected') resolve();
				if (s.state === 'stopped') reject(s.error);
			};
			this.#firstStatus = off;
		});
		this.#loop ??= this.#run();
		this.#watch ??= this.#watchLife();
		return first;
	}

	#firstStatus: ((s: Status) => void) | undefined;

	#watchLife(): ReturnType<typeof setInterval> {
		let last = Date.now();
		const timer = setInterval(() => {
			const now = Date.now();
			const slept = now - last >= ALIVE.sleptMs;
			last = now;
			if (this.#stopped) return clearInterval(timer);
			if (slept) this.#retryNow?.();
			const socket = this.#conn?.socket;
			if (!socket) return void (this.#askedAt = undefined);
			if (this.#askedAt !== undefined && socket.heardAt >= this.#askedAt) this.#askedAt = undefined;
			if (slept || (this.#askedAt === undefined && now - socket.heardAt >= ALIVE.quietMs)) {
				this.#askedAt = now;
				this.#answerMs = slept ? ALIVE.wakeAnswerMs : ALIVE.answerMs;
				socket.ping();
			} else if (this.#askedAt !== undefined && now - this.#askedAt >= this.#answerMs) {
				this.#askedAt = undefined;
				socket.drop();
			}
		}, ALIVE.tickMs);
		timer.unref?.();
		return timer;
	}

	#status(s: Status): void {
		this.#firstStatus?.(s);
		if (s.state === 'connected' || s.state === 'stopped') this.#firstStatus = undefined;
		this.#deps.onStatus?.(s);
	}

	async #run(): Promise<void> {
		let attempt = 0;
		while (!this.#stopped) {
			this.#status({state: 'connecting', attempt});
			let closed: Promise<number | undefined>;
			try {
				({closed} = await this.#once());
				attempt = 0;
			} catch (err) {
				const e = err instanceof LinkError ? err : new LinkError((err as Error).message, false);
				if (e.final) {
					this.#stopped = true;
					this.#status({state: 'stopped', error: e});
					return;
				}
				const ms = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] as number;
				attempt++;
				this.#status({state: 'waiting', ms, reason: e.message});
				let woken = false;
				await Promise.race([
					(this.#deps.sleep ?? (t => new Promise(r => setTimeout(r, t))))(ms),
					new Promise<void>(r => (this.#retryNow = () => ((woken = true), r()))),
				]);
				this.#retryNow = undefined;
				if (woken) attempt = 0;
				continue;
			}
			const code = await closed;
			if (this.#stopped) return;
			const e = closeMessage(code);
			if (e.final) {
				this.#stopped = true;
				this.#status({state: 'stopped', error: e});
				return;
			}
			this.#status({state: 'waiting', ms: 0, reason: 'The connection dropped'});
		}
	}

	/** One connection: handshake, hello, welcome; resolves with a promise of its close code. */
	async #once(): Promise<{closed: Promise<number | undefined>}> {
		const conn = await this.#deps.establish();
		const {socket, transport} = conn;
		const resuming = this.#id !== undefined;
		const hello = {t: 'hello', ...this.#deps.hello, ...(resuming && {session: this.#id, acked: this.#inSeq})};
		socket.send(transport.encrypt(Buffer.from(JSON.stringify(hello))));
		const raw = await socket.next(LIMITS.helloMs);
		if (!raw) {
			socket.close();
			throw socket.closeCode ? closeMessage(socket.closeCode) : new LinkError('The server did not welcome this device', false);
		}
		let w: Message;
		try {
			w = JSON.parse(transport.decrypt(raw).toString('utf8')) as Message;
		} catch {
			socket.close(4003);
			throw new LinkError('The server sent something other than a welcome', false);
		}
		if (w.t !== 'welcome' || typeof w.session !== 'string' || typeof w.resumed !== 'boolean' || !isCount(w.acked) || typeof w.api !== 'string') {
			socket.close(4003);
			throw new LinkError('The server sent a bad welcome', false);
		}
		this.api = w.api;
		const resumed = resuming && w.resumed && w.session === this.#id;
		if (!resumed) {
			// A fresh session: numbering starts again and nothing kept belongs to it.
			this.#id = w.session;
			this.#inSeq = 0;
			this.#outSeq = 0;
			this.#kept = [];
			this.#keptBytes = 0;
		} else this.#dropAcked(w.acked);
		this.#conn = conn;
		this.#unacked = 0;
		const closed = new Promise<number | undefined>(resolve => {
			socket.onClose = code => {
				if (this.#conn === conn) this.#conn = undefined;
				if (this.#ackTimer) clearTimeout(this.#ackTimer);
				this.#ackTimer = undefined;
				resolve(code);
			};
			if (socket.closed) socket.onClose(socket.closeCode ?? 1006);
		});
		for (const k of this.#kept) this.#write(k.text);
		if (!resumed && resuming) this.#deps.onFresh?.();
		this.#status({state: 'connected', resumed, api: w.api});
		for (const f of this.#connected.splice(0)) f();
		socket.stream(b => {
			if (this.#conn !== conn) return;
			try {
				this.#receive(b);
			} catch {
				socket.close(4003);
			}
		});
		return {closed};
	}

	#write(text: string): boolean {
		const c = this.#conn;
		if (!c) return false;
		if (c.transport.dueRekey()) c.socket.send(c.transport.rekeyMessage());
		c.socket.send(c.transport.encrypt(Buffer.from(text, 'utf8')));
		return true;
	}

	/** Sends one message. Numbered ones are kept and go out after a reconnect; `nb` ones are lost when offline (false). */
	send(msg: Message, opts: {nb?: boolean} = {}): boolean {
		// The secret a user types for a prompt is the one thing that may carry one.
		if (!(msg.t === 'reply' && opts.nb) && this.#blocked(msg, 'out')) return false;
		const body = opts.nb ? {...msg, nb: true} : {...msg, seq: this.#outSeq + 1};
		const text = JSON.stringify(body);
		const bytes = Buffer.byteLength(text);
		if (bytes > MAX_PLAINTEXT) throw new Error('A link message is larger than one Noise message');
		if (opts.nb) return this.#write(text);
		const now = this.#now();
		this.#outSeq++;
		this.#kept.push({seq: this.#outSeq, text, bytes, at: now});
		this.#keptBytes += bytes;
		while (this.#kept.length > 1 && (this.#keptBytes > LIMITS.keepBytes || now - (this.#kept[0] as Kept).at > LIMITS.keepMs)) this.#keptBytes -= (this.#kept.shift() as Kept).bytes;
		this.#write(text);
		return true;
	}

	#ack(): void {
		if (this.#ackTimer) clearTimeout(this.#ackTimer);
		this.#ackTimer = undefined;
		this.#unacked = 0;
		this.#write(JSON.stringify({t: 'ack', seq: this.#inSeq}));
	}

	#dropAcked(seq: number): void {
		while (this.#kept.length > 0 && (this.#kept[0] as Kept).seq <= seq) this.#keptBytes -= (this.#kept.shift() as Kept).bytes;
	}

	#receive(raw: Buffer): void {
		const c = this.#conn;
		if (!c) return;
		const plain = c.transport.decrypt(raw);
		const text = plain.toString('utf8');
		if (text === REKEY_TEXT) return;
		const m = JSON.parse(text) as Message;
		if (typeof m !== 'object' || m === null || Array.isArray(m) || typeof m.t !== 'string') throw new Error('bad message');
		if (m.t === 'ack') {
			if (!isCount(m.seq) || m.seq > this.#outSeq) throw new Error('bad ack');
			this.#dropAcked(m.seq);
			return;
		}
		if (m.nb === true) {
			if ('seq' in m) throw new Error('an nb message with a seq');
		} else {
			if (m.seq !== this.#inSeq + 1) throw new Error('seq out of order');
			this.#inSeq++;
			if (++this.#unacked >= LIMITS.ackEvery) this.#ack();
			else this.#ackTimer ??= setTimeout(() => this.#ack(), LIMITS.ackMs);
		}
		const {seq: _seq, nb: _nb, ...rest} = m;
		if (this.#blocked(rest as Message, 'in')) return;
		this.#deps.onMessage(rest as Message);
	}

	#blocked(m: Message, dir: 'in' | 'out'): boolean {
		const hit = scanMessage(this.#scanner, dir, m);
		if (!hit) return false;
		this.#deps.onBlocked?.(m, hit, dir);
		return true;
	}

	/** Resolves once a connection is up (at once when it is). */
	ready(): Promise<void> {
		if (this.#conn) return Promise.resolve();
		return new Promise(r => this.#connected.push(r));
	}

	stop(): void {
		this.#stopped = true;
		clearInterval(this.#watch);
		if (this.#ackTimer) clearTimeout(this.#ackTimer);
		const c = this.#conn;
		this.#conn = undefined;
		if (c) {
			// Say what arrived, so the api need not keep it for a resume that will not come.
			try {
				c.socket.send(c.transport.encrypt(Buffer.from(JSON.stringify({t: 'ack', seq: this.#inSeq}))));
			} catch {}
			c.socket.close(1000);
		}
	}
}
