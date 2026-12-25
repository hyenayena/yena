import {EventEmitter} from 'node:events';
import {jsonPieces} from '../app.js';
import type {LinkSession, Message} from '../link/session.js';

const MAX_FRAME = 4 * 1024 * 1024;

function isHello(line: string): boolean {
	try {
		return (JSON.parse(line) as {t?: unknown} | null)?.t === 'hello';
	} catch {
		return false;
	}
}

/**
 * The link's chat tunnel as the stream chat's host client talks over (chat/src/host/client.ts HostStream):
 * what it writes goes out as `chat` frames (NDJSON lines, in pieces that fit a link message), the host's
 * frames come back as lines, `chat.closed` closes it.
 */
export class LinkChatStream extends EventEmitter {
	readonly #s: LinkSession;
	#pending = '';
	#inbound = '';
	#destroyed = false;
	#greeted = false;

	constructor(session: LinkSession) {
		super();
		this.#s = session;
		this.#s.send({t: 'chat.open'});
	}

	get destroyed(): boolean {
		return this.#destroyed;
	}

	get writable(): boolean {
		return !this.#destroyed;
	}

	write(data: string): boolean {
		if (this.#destroyed) return false;
		this.#pending += data;
		let nl: number;
		while ((nl = this.#pending.indexOf('\n')) >= 0) {
			const line = this.#pending.slice(0, nl);
			this.#pending = this.#pending.slice(nl + 1);
			const parts = jsonPieces(line);
			parts.forEach((part, i) => this.#s.send({t: 'chat', line: part, ...(i < parts.length - 1 && {more: true})}));
		}
		return true;
	}

	destroy(): void {
		if (this.#destroyed) return;
		this.#destroyed = true;
		this.#s.send({t: 'chat.close'});
		queueMicrotask(() => this.emit('close'));
	}

	/** A `chat` or `chat.closed` message of the link. */
	handle(m: Message): void {
		if (this.#destroyed) return;
		if (m.t === 'chat.closed') {
			this.#destroyed = true;
			this.emit('close');
			return;
		}
		if (m.t !== 'chat' || typeof m.line !== 'string') return;
		this.#inbound += m.line;
		if (this.#inbound.length > MAX_FRAME) {
			this.#inbound = '';
			this.emit('error', new Error('A chat frame over 4 MiB'));
			this.destroy();
			return;
		}
		if (m.more === true) return;
		const line = this.#inbound;
		this.#inbound = '';
		// The link has one tunnel: what the host sent on the one before it may still arrive. This one starts with its hello.
		if (!this.#greeted) {
			if (!isHello(line)) return;
			this.#greeted = true;
		}
		this.emit('data', Buffer.from(`${line}\n`, 'utf8'));
	}
}
