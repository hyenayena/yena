import type {LinkSession, Message} from './link/session.js';
import {readHidden, readLine} from './term/input.js';
import {renderBlocks, sanitize, type Style, type StyledBlock} from './term/render.js';
import {copyToClipboard, editText} from './term/system.js';

// A piece of text in one message: the JSON of it, escapes included, stays well under one Noise message.
const PIECE_JSON = 40 * 1024;
const TERM_IN = 32 * 1024;
const LOST_WAIT_MS = 3000;

export type Done = {ok: boolean; message?: string; kind?: string; lost?: boolean};
type Run = {resolve: (d: Done) => void; lostTimer?: ReturnType<typeof setTimeout>};
type CatalogEntry = {name: string; aliases?: string[]; subs?: CatalogEntry[]; options?: {name: string; aliases?: string[]}[]};

/** Splits text so that each piece's JSON string is at most `max` bytes. */
export function jsonPieces(text: string, max = PIECE_JSON): string[] {
	const out: string[] = [];
	let cur = '';
	let size = 2;
	for (const ch of text) {
		const n = Buffer.byteLength(JSON.stringify(ch)) - 2;
		if (size + n > max && cur !== '') {
			out.push(cur);
			cur = '';
			size = 2;
		}
		cur += ch;
		size += n;
	}
	out.push(cur);
	return out;
}

export type AppIo = {
	write: (text: string) => void;
	style: () => Style;
};

/** What the ui does with the api's messages: output, questions, the terminal, the catalogue. */
export class App {
	readonly #s: LinkSession;
	readonly #io: AppIo;
	readonly #runs = new Map<string, Run>();
	readonly #edits = new Map<string, string>();
	#next = 0;
	#questions: Promise<void> = Promise.resolve();
	#term: {id: string; onData: (d: Buffer) => void; onResize: () => void} | undefined;
	#termDone: (() => void) | undefined;
	#catalog: CatalogEntry[] = [];
	#catalogParts: CatalogEntry[] = [];
	/** The chat channel's messages go here (the chat client, while one is made). */
	onChat: ((m: Message) => void) | undefined;

	constructor(session: LinkSession, io: AppIo) {
		this.#s = session;
		this.#io = io;
	}

	get catalog(): CatalogEntry[] {
		return this.#catalog;
	}

	#lines(lines: string[]): void {
		if (lines.length > 0) this.#io.write(`${lines.join('\n')}\n`);
	}

	#note(text: string, tone: 'muted' | 'error' | 'ok' | 'warn' = 'muted'): void {
		this.#lines(renderBlocks([{kind: 'text', text, tone}], this.#io.style()));
	}

	/** The secret scanner stopped a message: the run it belongs to ends as blocked (and the server is told). */
	blocked(m: Message, pattern: string, dir: 'in' | 'out'): void {
		const message = `The secret scanner stopped ${dir === 'out' ? 'what you sent' : 'what the server sent'} (${pattern}): a secret does not travel between the app and the server; type secrets where a command asks for them`;
		const id = typeof m.id === 'string' ? m.id : undefined;
		if (m.t.startsWith('chat')) return this.#note(message, 'error');
		if (id && this.#runs.has(id)) {
			if (m.t !== 'run') this.cancel(id);
			this.#finish(id, {ok: false, kind: 'blocked', message});
		} else this.#note(message, 'error');
		// A question whose answer was stopped is answered with cancel, so the command does not wait for ever.
		if (id && typeof m.q === 'string') {
			if (m.t === 'reply') this.#s.send({t: 'reply', id, q: m.q, cancel: true});
			if (m.t === 'edited') this.#s.send({t: 'edited', id, q: m.q, cancel: true});
		}
	}

	/** Runs one console line on the server; resolves when it is done. */
	run(line: string): {id: string; done: Promise<Done>} {
		const id = `r${++this.#next}`;
		const done = new Promise<Done>(resolve => this.#runs.set(id, {resolve}));
		this.#s.send({t: 'run', id, line});
		return {id, done};
	}

	cancel(id: string): void {
		if (this.#runs.has(id)) this.#s.send({t: 'cancel', id});
	}

	requestCatalog(): void {
		this.#catalogParts = [];
		this.#s.send({t: 'catalog', id: 'c1'});
	}

	/** The api started a fresh session: a run that sends no `run.lost` soon ended (or never started) while away. */
	onFresh(): void {
		for (const [id, r] of this.#runs) {
			r.lostTimer = setTimeout(() => this.#finish(id, {ok: false, lost: true, message: 'The connection was reset while this command ran; its end was not seen'}), LOST_WAIT_MS);
		}
		if (this.#term) this.#sendSize();
	}

	#finish(id: string, d: Done): void {
		const r = this.#runs.get(id);
		if (!r) return;
		if (r.lostTimer) clearTimeout(r.lostTimer);
		this.#runs.delete(id);
		r.resolve(d);
	}

	handle(m: Message): void {
		switch (m.t) {
			case 'print':
				return this.#lines(sanitize(String(m.text ?? '')).split('\n'));
			case 'styled':
				return this.#lines(renderBlocks((m.blocks ?? []) as StyledBlock[], this.#io.style()));
			case 'done': {
				const e = m.error as {message?: unknown; kind?: unknown} | undefined;
				return this.#finish(String(m.id), e ? {ok: false, message: sanitize(String(e.message ?? 'failed')), ...(typeof e.kind === 'string' && {kind: e.kind})} : {ok: true});
			}
			case 'run.lost': {
				const r = this.#runs.get(String(m.id));
				if (r?.lostTimer) clearTimeout(r.lostTimer);
				if (r) r.lostTimer = undefined;
				return this.#note('(the connection was reset: this command goes on, its output from here)');
			}
			case 'clipboard':
				return this.#note(copyToClipboard(String(m.text ?? '')) ? 'Copied to the clipboard' : 'Could not reach the clipboard here', 'muted');
			case 'ask':
			case 'prompt':
			case 'edit':
				return this.#question(m);
			case 'term':
				return this.#openTerm(String(m.id));
			case 'term.out':
				if (this.#term?.id === m.id) process.stdout.write(Buffer.from(String(m.b64 ?? ''), 'base64'));
				return;
			case 'term.exit':
				return this.#closeTerm(String(m.id));
			case 'term.lost':
				if (this.#term?.id === m.id) this.#sendSize();
				return;
			case 'catalog.list':
				this.#catalogParts.push(...((m.commands ?? []) as CatalogEntry[]));
				if (m.more !== true) this.#catalog = this.#catalogParts;
				return;
			case 'chat':
			case 'chat.closed':
				return this.onChat?.(m);
			default:
				// Channels this version does not show (modules) and newer messages: ignored.
				return;
		}
	}

	#question(m: Message): void {
		const id = String(m.id);
		const q = String(m.q);
		if (m.t === 'edit') {
			const key = `${id}/${q}`;
			const text = (this.#edits.get(key) ?? '') + String(m.text ?? '');
			if (m.more === true) {
				this.#edits.set(key, text);
				return;
			}
			this.#edits.delete(key);
			this.#questions = this.#questions.then(() => this.#edit(id, q, String(m.name ?? 'file.txt'), text));
			return;
		}
		this.#questions = this.#questions.then(() => (m.t === 'ask' ? this.#ask(id, q, String(m.question ?? '')) : this.#prompt(id, q, m)));
	}

	async #ask(id: string, q: string, question: string): Promise<void> {
		const a = await readLine({prompt: `${sanitize(question)} [y/N] `});
		this.#s.send({t: 'answer', id, q, yes: /^\s*(y|yes|т|так)\s*$/i.test(a ?? '')});
	}

	async #prompt(id: string, q: string, m: Message): Promise<void> {
		const label = sanitize(String(m.label ?? ''));
		const kind = String(m.kind);
		if (kind === 'secret') {
			const v = await readHidden(`${label} (hidden): `);
			// Never numbered, never kept: lost if the connection drops on the way (the api then ends the run).
			if (v === undefined || v === '') this.#s.send({t: 'reply', id, q, cancel: true});
			else if (!this.#s.send({t: 'reply', id, q, value: v}, {nb: true})) this.#note('Not connected: the secret was not sent; run the command again', 'warn');
			return;
		}
		if (kind === 'choice') {
			const choices = ((m.choices ?? []) as string[]).map(c => String(c));
			this.#lines([label, ...choices.map((c, i) => `  ${i + 1}. ${sanitize(c)}`)]);
			const a = (await readLine({prompt: 'Number or name (empty to cancel): '}))?.trim();
			const picked = a === undefined || a === '' ? undefined : /^\d+$/.test(a) ? choices[Number(a) - 1] : choices.find(c => c === a);
			if (a && !picked) this.#note('Not one of the choices: cancelled', 'warn');
			this.#s.send(picked === undefined ? {t: 'reply', id, q, cancel: true} : {t: 'reply', id, q, value: picked});
			return;
		}
		const expect = sanitize(String(m.expect ?? ''));
		const hint = kind === 'typed' && !label.includes(expect) ? ` (type ${expect})` : '';
		const v = await readLine({prompt: `${label}${hint}: `, ...(typeof m.initial === 'string' && {initial: sanitize(m.initial)})});
		this.#s.send(v === undefined ? {t: 'reply', id, q, cancel: true} : {t: 'reply', id, q, value: v});
	}

	async #edit(id: string, q: string, name: string, text: string): Promise<void> {
		let edited: string | undefined;
		try {
			edited = await editText(name.replace(/[^A-Za-z0-9._-]/g, '_') || 'file.txt', text);
		} catch (err) {
			this.#note(`The editor could not start: ${(err as Error).message}`, 'error');
		}
		if (edited === undefined) {
			this.#s.send({t: 'edited', id, q, cancel: true});
			return;
		}
		const parts = jsonPieces(edited);
		parts.forEach((part, i) => this.#s.send({t: 'edited', id, q, text: part, ...(i < parts.length - 1 && {more: true})}));
	}

	#sendSize(): void {
		if (!this.#term) return;
		this.#s.send({t: 'term.size', id: this.#term.id, cols: Math.max(1, Math.min(1000, process.stdout.columns ?? 80)), rows: Math.max(1, Math.min(1000, process.stdout.rows ?? 24))});
	}

	#openTerm(id: string): void {
		if (this.#term) this.#closeTerm(this.#term.id);
		const stdin = process.stdin;
		const onData = (d: Buffer) => {
			for (let i = 0; i < d.length; i += TERM_IN) this.#s.send({t: 'term.in', id, b64: d.subarray(i, i + TERM_IN).toString('base64')}, {nb: true});
		};
		const onResize = () => this.#sendSize();
		this.#term = {id, onData, onResize};
		if (stdin.isTTY) stdin.setRawMode(true);
		stdin.on('data', onData);
		stdin.resume();
		process.stdout.on('resize', onResize);
		this.#sendSize();
	}

	#closeTerm(id: string): void {
		const t = this.#term;
		if (!t || t.id !== id) return;
		this.#term = undefined;
		process.stdin.off('data', t.onData);
		process.stdout.off('resize', t.onResize);
		if (process.stdin.isTTY) process.stdin.setRawMode(false);
		process.stdin.pause();
		this.#termDone?.();
	}

	get inTerminal(): boolean {
		return this.#term !== undefined;
	}

	/** Waits for the questions asked so far to be answered (the next prompt must not draw over them). */
	settled(): Promise<void> {
		return this.#questions;
	}

	/** Completes command names, their subcommands and options from the catalogue. */
	complete(line: string): [string[], string] {
		const words = line.split(/\s+/);
		const last = words.at(-1) ?? '';
		let level = this.#catalog;
		let deepest: CatalogEntry | undefined;
		for (const w of words.slice(0, -1)) {
			if (w.startsWith('-')) continue;
			const found = level.find(c => c.name === w || c.aliases?.includes(w));
			if (!found) break;
			deepest = found;
			level = found.subs ?? [];
		}
		const names = last.startsWith('-') ? (deepest?.options ?? []).flatMap(o => [o.name, ...(o.aliases ?? [])]) : level.map(c => c.name);
		const hits = names.filter(n => n.startsWith(last));
		return [hits.map(h => `${h} `), last];
	}
}
