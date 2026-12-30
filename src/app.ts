import {randomBytes} from 'node:crypto';
import type {LinkSession, Message} from './link/session.js';
import {holdStdin, readHidden, readLine} from './term/input.js';
import {renderBlocks, sanitize, type Style, type StyledBlock} from './term/render.js';
import {copyToClipboard, editText} from './term/system.js';

// A piece of text in one message: the JSON of it, escapes included, stays well under one Noise message.
const PIECE_JSON = 40 * 1024;
const TERM_IN = 32 * 1024;
const LOST_WAIT_MS = 3000;

export type Done = {ok: boolean; message?: string; kind?: string; lost?: boolean};

export type PromptSpec = {kind: 'text' | 'secret' | 'typed' | 'choice'; label: string; initial?: string; choices?: string[]; expect?: string};

/**
 * Where one run's output goes and how its questions are asked: the line console's terminal, or the Ink app's
 * console and views. Every method gets text from the server; it is sanitized before it gets here.
 */
export type RunIo = {
	print(text: string): void;
	styled(blocks: StyledBlock[]): void;
	note(text: string, tone: 'muted' | 'error' | 'ok' | 'warn'): void;
	/** undefined: not answered (cancelled). */
	ask(question: string): Promise<boolean | undefined>;
	prompt(p: PromptSpec): Promise<string | undefined>;
	edit(name: string, text: string): Promise<string | undefined>;
	clipboard(text: string): boolean;
	/** Gives the terminal to a program on the server while `session` runs (the Ink app steps aside). */
	terminal(session: () => Promise<void>): Promise<void>;
	/** Shows one of the app's views for the run (`chat`: chat's view) until the user leaves it; unset where there are none. */
	view?(kind: string, data: Record<string, unknown>): Promise<void>;
};

// A view's data (JSON text), as yenapi bounds it: 1 MiB.
const VIEW_CHARS = 1024 * 1024;

// What the api answers to the app's own requests (by their id).
const REQUEST_ANSWERS = new Set(['modules.list', 'data', 'bundle.done', 'call.result', 'error']);

type Run = {resolve: (d: Done) => void; io: RunIo; lostTimer?: ReturnType<typeof setTimeout>};
export type CatalogEntry = {name: string; aliases?: string[]; subs?: CatalogEntry[]; options?: {name: string; aliases?: string[]}[]};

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

/** The line console's io: plain terminal output, readline questions, the editor in the foreground. */
export function lineIo(write: (text: string) => void, style: () => Style): RunIo {
	const lines = (l: string[]) => {
		if (l.length > 0) write(`${l.join('\n')}\n`);
	};
	const note = (text: string, tone: 'muted' | 'error' | 'ok' | 'warn') => lines(renderBlocks([{kind: 'text', text, tone}], style()));
	return {
		print: text => lines(text.split('\n')),
		styled: blocks => lines(renderBlocks(blocks, style())),
		note,
		async ask(question) {
			const a = await readLine({prompt: `${question} [y/N] `});
			return a === undefined ? undefined : /^\s*(y|yes|т|так)\s*$/i.test(a);
		},
		async prompt(p) {
			if (p.kind === 'secret') {
				const v = await readHidden(`${p.label} (hidden): `);
				return v === '' ? undefined : v;
			}
			if (p.kind === 'choice') {
				const choices = p.choices ?? [];
				lines([p.label, ...choices.map((c, i) => `  ${i + 1}. ${c}`)]);
				const a = (await readLine({prompt: 'Number or name (empty to cancel): '}))?.trim();
				const picked = a === undefined || a === '' ? undefined : /^\d+$/.test(a) ? choices[Number(a) - 1] : choices.find(c => c === a);
				if (a && !picked) note('Not one of the choices: cancelled', 'warn');
				return picked;
			}
			const hint = p.kind === 'typed' && p.expect && !p.label.includes(p.expect) ? ` (type ${p.expect})` : '';
			return readLine({prompt: `${p.label}${hint}: `, ...(p.initial !== undefined && {initial: p.initial})});
		},
		edit: (name, text) => editText(name, text),
		clipboard: text => {
			const ok = copyToClipboard(text);
			note(ok ? 'Copied to the clipboard' : 'Could not reach the clipboard here', 'muted');
			return ok;
		},
		terminal: session => session(),
	};
}

/** What the ui does with the api's messages: output, questions, the terminal, the catalogue. */
export class App {
	readonly #s: LinkSession;
	readonly #io: RunIo;
	readonly #runs = new Map<string, Run>();
	readonly #edits = new Map<string, string>();
	readonly #views = new Map<string, string>();
	readonly #viewing = new Set<string>();
	#next = 0;
	/** Run and request ids are this process's: the server still holds runs of an app that quit mid-question. */
	readonly #tag = randomBytes(4).toString('hex');
	#questions: Promise<void> = Promise.resolve();
	#term: {id: string; onData: (d: Buffer | string) => void; onResize: () => void; done: () => void; release: () => void} | undefined;
	#catalog: CatalogEntry[] = [];
	#catalogParts: CatalogEntry[] = [];
	#catalogWaiters: ((c: CatalogEntry[]) => void)[] = [];
	readonly #answers = new Map<string, (m: Message) => void>();
	/** The chat channel's messages go here (the chat client, while one is made). */
	onChat: ((m: Message) => void) | undefined;

	/** `io`: where output of runs this app did not start goes (and notes about the connection). */
	constructor(session: LinkSession, io: RunIo) {
		this.#s = session;
		this.#io = io;
	}

	#ioOf(id: unknown): RunIo {
		return (typeof id === 'string' && this.#runs.get(id)?.io) || this.#io;
	}

	get catalog(): CatalogEntry[] {
		return this.#catalog;
	}

	#note(text: string, tone: 'muted' | 'error' | 'ok' | 'warn' = 'muted', id?: unknown): void {
		this.#ioOf(id).note(text, tone);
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
	run(line: string, io: RunIo = this.#io): {id: string; done: Promise<Done>} {
		const id = `r${++this.#next}-${this.#tag}`;
		const done = new Promise<Done>(resolve => this.#runs.set(id, {resolve, io}));
		this.#s.send({t: 'run', id, line});
		return {id, done};
	}

	cancel(id: string): void {
		if (this.#runs.has(id)) this.#s.send({t: 'cancel', id});
	}

	/** Asks for the command catalogue; resolves with it when its last part came. */
	/**
	 * Sends a request of the app's own and hands every answer with its id to `on` until it says it is done (true);
	 * returns a function that stops listening.
	 */
	request(m: Message & {t: string}, on: (answer: Message) => boolean | void): () => void {
		const id = `q${++this.#next}-${this.#tag}`;
		const off = (): void => void this.#answers.delete(id);
		this.#answers.set(id, a => {
			if (on(a) === true) off();
		});
		this.#s.send({...m, id});
		return off;
	}

	requestCatalog(): Promise<CatalogEntry[]> {
		this.#catalogParts = [];
		this.#s.send({t: 'catalog', id: 'c1'});
		return new Promise(resolve => this.#catalogWaiters.push(resolve));
	}

	/** The api started a fresh session: a run that sends no `run.lost` soon ended (or never started) while away. */
	/** Told after a fresh session (the server may have restarted: its commands may have changed). */
	afterFresh: (() => void) | undefined;
	/** A notice from the server (updates offered, …): `alert` when it came at the app's start. */
	onNotice: ((n: {text: string; detail?: string; alert: boolean; needs?: true}) => void) | undefined;

	/** Cancels every run still going (the app is leaving: none is left running on the server for nobody). */
	cancelAll(): void {
		for (const id of this.#runs.keys()) this.#s.send({t: 'cancel', id});
	}

	get running(): number {
		return this.#runs.size;
	}

	onFresh(): void {
		this.afterFresh?.();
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
		// Answers to a request of the app's own (modules, bundles, calls) go to whoever is waiting for that id.
		if (REQUEST_ANSWERS.has(String(m.t)) && typeof m.id === 'string') {
			this.#answers.get(m.id)?.(m);
			return;
		}
		switch (m.t) {
			case 'print':
				return this.#ioOf(m.id).print(sanitize(String(m.text ?? '')));
			case 'styled':
				return this.#ioOf(m.id).styled(Array.isArray(m.blocks) ? (m.blocks as StyledBlock[]) : []);
			case 'done': {
				const e = m.error as {message?: unknown; kind?: unknown} | undefined;
				return this.#finish(String(m.id), e ? {ok: false, message: sanitize(String(e.message ?? 'failed')), ...(typeof e.kind === 'string' && {kind: e.kind})} : {ok: true});
			}
			case 'run.lost': {
				const r = this.#runs.get(String(m.id));
				if (r?.lostTimer) clearTimeout(r.lostTimer);
				if (r) r.lostTimer = undefined;
				return this.#note('(the connection was reset: this command goes on, its output from here)', 'muted', m.id);
			}
			case 'clipboard':
				this.#ioOf(m.id).clipboard(String(m.text ?? ''));
				return;
			case 'ask':
			case 'prompt':
			case 'edit':
				return this.#question(m);
			case 'view':
				return this.#view(m);
			case 'term': {
				const id = String(m.id);
				// The run that asked for it (yenapi names it) gets the terminal: its view steps aside.
				this.#ioOf(m.run)
					.terminal(() => new Promise<void>(done => this.#openTerm(id, done)))
					.catch((err: Error) => {
						this.#closeTerm(id);
						this.#s.send({t: 'term.close', id});
						this.#note(`The terminal could not open here: ${err.message}`, 'error', m.run);
					});
				return;
			}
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
				if (m.more !== true) {
					this.#catalog = this.#catalogParts;
					for (const w of this.#catalogWaiters.splice(0)) w(this.#catalog);
				}
				return;
			case 'chat':
			case 'chat.closed':
				return this.onChat?.(m);
			case 'notice': {
				const text = sanitize(String(m.text ?? '')).trim();
				if (text === '') return;
				const detail = typeof m.detail === 'string' ? sanitize(m.detail).trim() : '';
				return this.onNotice?.({text, ...(detail !== '' && {detail}), alert: m.alert === true, ...(m.needs === true && {needs: true as const})});
			}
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

	/** A view the server asks for (its data in pieces); asked again after a fresh session, it is not shown twice. */
	#view(m: Message): void {
		const id = String(m.id);
		const q = String(m.q);
		const key = `${id}/${q}`;
		const text = (this.#views.get(key) ?? '') + String(m.data ?? '');
		if (text.length > VIEW_CHARS) {
			this.#views.delete(key);
			this.#s.send({t: 'viewed', id, q, error: 'The view\'s data is too large'});
			return;
		}
		if (m.more === true) {
			this.#views.set(key, text);
			return;
		}
		this.#views.delete(key);
		if (this.#viewing.has(key)) return;
		// A view of a run this app did not start: one of an app that quit without ending it (the computer slept, the app
		// was killed). It ends here; the chat stays in the server and "chat" (which starts with the app) shows it again.
		if (!this.#runs.has(id)) {
			this.#s.send({t: 'viewed', id, q});
			return;
		}
		const io = this.#ioOf(id);
		const fail = (error: string): void => void this.#s.send({t: 'viewed', id, q, error: error.slice(0, 2000)});
		let data: unknown;
		try {
			data = JSON.parse(text);
		} catch {
			return fail('The view\'s data is not JSON');
		}
		if (!io.view) return fail('This console shows no views; run yena in a terminal');
		if (typeof data !== 'object' || data === null || Array.isArray(data)) return fail('The view\'s data is not an object');
		this.#viewing.add(key);
		io.view(String(m.kind), data as Record<string, unknown>).then(
			() => this.#s.send({t: 'viewed', id, q}),
			(err: Error) => fail(err.message),
		).finally(() => this.#viewing.delete(key));
	}

	async #ask(id: string, q: string, question: string): Promise<void> {
		const yes = await this.#ioOf(id).ask(sanitize(question));
		this.#s.send({t: 'answer', id, q, yes: yes === true});
	}

	async #prompt(id: string, q: string, m: Message): Promise<void> {
		const kind = String(m.kind);
		if (kind !== 'text' && kind !== 'secret' && kind !== 'typed' && kind !== 'choice') {
			this.#s.send({t: 'reply', id, q, cancel: true});
			return;
		}
		const spec: PromptSpec = {
			kind,
			label: sanitize(String(m.label ?? '')),
			...(typeof m.initial === 'string' && {initial: sanitize(m.initial)}),
			...(Array.isArray(m.choices) && {choices: m.choices.map(c => sanitize(String(c)))}),
			...(typeof m.expect === 'string' && {expect: sanitize(m.expect)}),
		};
		let v: string | undefined;
		try {
			v = await this.#ioOf(id).prompt(spec);
		} catch (err) {
			this.#note(`The question could not be shown: ${(err as Error).message}`, 'error', id);
		}
		if (kind === 'secret') {
			// Never numbered, never kept: lost if the connection drops on the way (the api then ends the run).
			// Its cancel too: the api takes no other answer to a secret prompt.
			if (v === undefined || v === '') this.#s.send({t: 'reply', id, q, cancel: true}, {nb: true});
			else if (!this.#s.send({t: 'reply', id, q, value: v}, {nb: true})) this.#note('Not connected: the secret was not sent; run the command again', 'warn', id);
			return;
		}
		if (kind === 'choice' && v !== undefined && !(spec.choices ?? []).includes(v)) v = undefined;
		this.#s.send(v === undefined ? {t: 'reply', id, q, cancel: true} : {t: 'reply', id, q, value: v});
	}

	async #edit(id: string, q: string, name: string, text: string): Promise<void> {
		let edited: string | undefined;
		try {
			edited = await this.#ioOf(id).edit(name.replace(/[^A-Za-z0-9._-]/g, '_') || 'file.txt', text);
		} catch (err) {
			this.#note(`The text was not edited: ${(err as Error).message}`, 'error', id);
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

	#openTerm(id: string, done: () => void): void {
		if (this.#term) this.#closeTerm(this.#term.id);
		const stdin = process.stdin;
		// The Ink app sets stdin to strings; the plain console leaves it bytes.
		const onData = (chunk: Buffer | string) => {
			const d = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
			for (let i = 0; i < d.length; i += TERM_IN) this.#s.send({t: 'term.in', id, b64: d.subarray(i, i + TERM_IN).toString('base64')}, {nb: true});
		};
		const onResize = () => this.#sendSize();
		// Whoever else reads stdin (the Ink app's input proxy) steps aside until the program ends: every key is the program's.
		const release = holdStdin();
		this.#term = {id, onData, onResize, done, release};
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
		t.release();
		t.done();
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
