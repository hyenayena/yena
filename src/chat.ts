import {jsonPieces} from './app.js';
import type {LinkSession, Message} from './link/session.js';
import {readLine} from './term/input.js';
import {renderBlocks, sanitize, type SpanTone, type Style} from './term/render.js';

const HOST_V = 1;
const MAX_FRAME = 4 * 1024 * 1024;
const MODES = ['default', 'acceptEdits', 'sandbox', 'plan', 'auto'];
const OPEN_MS = 60_000;
const RESULT_LINES = 3;
const LINE_CHARS = 160;
const PREVIEW_ROWS = 24;
const HISTORY = 20;
const HISTORY_MS = 10_000;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const s = (v: unknown, max = 64 * 1024): string => (typeof v === 'string' ? sanitize(v.slice(0, max)) : '');
const oneLine = (v: string, max = LINE_CHARS): string => {
	const l = v.replace(/\s+/g, ' ').trim();
	return l.length > max ? `${l.slice(0, max - 1)}…` : l;
};

export type ChatIo = {write: (text: string) => void; style: () => Style};

type Pending = {id: string; request: Rec};

/**
 * The chat over the link: the chat host's own NDJSON frames (chat/src/host/wire.ts) through the tunnel.
 * Everything from the server is data: checked field by field and sanitized before it is shown.
 */
export class ChatClient {
	readonly #s: LinkSession;
	readonly #io: ChatIo;
	#inbound = '';
	#open = false;
	#state: 'idle' | 'running' | 'closed' = 'closed';
	#streamed = false;
	#atLineStart = true;
	#pending: Pending[] = [];
	#asked = new Set<string>();
	#waiters: (() => void)[] = [];
	#opened: ((r: {ok: true; info: Rec} | {ok: false; message: string}) => void) | undefined;
	#closedReason: string | undefined;
	#wantOpen = false;
	#fresh = false;
	providerCommands: string[] = [];
	#rpcs = new Map<string, (f: Rec) => void>();
	#nextRpc = 0;

	constructor(session: LinkSession, io: ChatIo) {
		this.#s = session;
		this.#io = io;
	}

	get state(): 'idle' | 'running' | 'closed' {
		return this.#state;
	}

	get active(): boolean {
		return this.#open;
	}

	#write(text: string): void {
		if (text === '') return;
		this.#io.write(text);
		this.#atLineStart = text.endsWith('\n');
	}

	#lines(text: string, tone?: SpanTone): void {
		if (!this.#atLineStart) this.#write('\n');
		this.#write(`${renderBlocks([{kind: 'text', text, ...(tone && {tone})}], this.#io.style()).join('\n')}\n`);
	}

	#wake(): void {
		for (const w of this.#waiters.splice(0)) w();
	}

	/** Sends one frame of the chat host protocol through the tunnel, in pieces that fit a link message. */
	#frame(f: Rec): void {
		const parts = jsonPieces(JSON.stringify(f));
		parts.forEach((part, i) => this.#s.send({t: 'chat', line: part, ...(i < parts.length - 1 && {more: true})}));
	}

	/** Opens the tunnel and the chat: joins the chat that is open on the server, or opens one (`fresh`: a new one). */
	async open(fresh: boolean): Promise<boolean> {
		this.#wantOpen = true;
		this.#fresh = fresh;
		this.#closedReason = undefined;
		const result = await new Promise<{ok: true; info: Rec} | {ok: false; message: string}>(resolve => {
			const timer = setTimeout(() => resolve({ok: false, message: 'The chat did not open within a minute'}), OPEN_MS);
			this.#opened = r => {
				clearTimeout(timer);
				resolve(r);
			};
			this.#startTunnel();
		});
		this.#opened = undefined;
		if (!result.ok) {
			this.#wantOpen = false;
			this.#lines(result.message, 'error');
			// Ends the tunnel if it is still there (a refused open); harmless when the server closed it.
			this.#s.send({t: 'chat.close'});
			this.#state = 'closed';
			return false;
		}
		this.#open = true;
		const info = result.info;
		const where = [s(info['providerId'], 32), s(info['model'], 200), s(info['account'], 200)].filter(Boolean).join(' · ');
		this.#lines(`${isRec(info['reattached']) ? 'Joined the chat open on the server' : 'Chat open'}: ${where} · ${s(info['projectDir'], 400)}`, 'muted');
		await this.#history();
		this.#lines('Type a message; /exit leaves the chat (it goes on in the server), /new starts a new one, /mode <default|acceptEdits|sandbox|plan|auto>, Ctrl-C stops the answer', 'muted');
		return true;
	}

	/** A call on the chat host; undefined when it fails or does not answer in time. */
	#call(op: string, arg?: string): Promise<Rec | undefined> {
		const id = `c${++this.#nextRpc}`;
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				this.#rpcs.delete(id);
				resolve(undefined);
			}, HISTORY_MS);
			this.#rpcs.set(id, f => {
				clearTimeout(timer);
				resolve(f);
			});
			this.#frame({t: 'rpc', id, op, ...(arg !== undefined && {arg})});
		});
	}

	/** The last messages of the chat, so joining one shows where it is (the window read them from files). */
	async #history(): Promise<void> {
		const r = await this.#call('history', String(HISTORY));
		const list = r?.['ok'] === true && Array.isArray(r['value']) ? r['value'].filter(isRec) : [];
		if (list.length === 0) return;
		this.#lines(`— the last ${list.length} message${list.length === 1 ? '' : 's'} of this chat —`, 'muted');
		for (const m of list) {
			if (m['role'] === 'user') this.#lines(`› ${s(m['text'])}`, 'accent');
			else if (m['role'] === 'assistant') this.#lines(s(m['text']));
		}
		this.#lines('— now —', 'muted');
	}

	#startTunnel(): void {
		this.#inbound = '';
		this.#s.send({t: 'chat.open'});
		this.#frame({t: 'hello', v: HOST_V});
	}

	/** Leaves the chat; it goes on in the server. */
	close(): void {
		this.#wantOpen = false;
		if (this.#open || this.#opened) this.#s.send({t: 'chat.close'});
		this.#open = false;
		this.#state = 'closed';
		this.#wake();
	}

	/** A link message of the chat channel. */
	handle(m: Message): void {
		if (m.t === 'chat.closed') {
			const reason = s(m.reason, 400) || 'the chat connection closed';
			if (this.#opened) return this.#opened({ok: false, message: `The chat could not open: ${reason}`});
			if (this.#open && this.#wantOpen) {
				// A fresh link session or a dropped host connection: join the chat again, it went on in the server.
				this.#lines(`(the chat connection was reset: ${reason}; joining again)`, 'muted');
				this.#fresh = false;
				this.#startTunnel();
				return;
			}
			return;
		}
		if (m.t !== 'chat' || typeof m.line !== 'string') return;
		this.#inbound += m.line;
		if (this.#inbound.length > MAX_FRAME) {
			this.#inbound = '';
			this.close();
			return;
		}
		if (m.more === true) return;
		const line = this.#inbound;
		this.#inbound = '';
		let f: unknown;
		try {
			f = JSON.parse(line);
		} catch {
			return;
		}
		if (isRec(f)) this.#host(f);
	}

	#host(f: Rec): void {
		switch (f['t']) {
			case 'hello':
				if (f['v'] !== HOST_V) return this.#opened?.({ok: false, message: 'The chat on the server speaks another version: update the app or the server'});
				this.#frame({t: 'open', provider: '', req: {origin: 'user', fresh: this.#fresh, attach: !this.#fresh}});
				return;
			case 'opened':
				if (!isRec(f['info']) || !isRec(f['snap'])) return;
				this.#snap(f['snap']);
				if (this.#opened) this.#opened({ok: true, info: f['info']});
				else this.#lines('(joined the chat again)', 'muted');
				return;
			case 'refused':
				if (this.#opened) return this.#opened({ok: false, message: `The chat could not open: ${s(f['message'], 2000)}`});
				return this.#lines(s(f['message'], 2000), 'error');
			case 'snap':
				if (isRec(f['snap'])) this.#snap(f['snap']);
				return;
			case 'rpc': {
				const done = typeof f['id'] === 'string' ? this.#rpcs.get(f['id']) : undefined;
				if (done) {
					this.#rpcs.delete(f['id'] as string);
					done(f);
				}
				return;
			}
			case 'notice':
				return this.#lines(s(f['text']), 'muted');
			case 'bye':
				this.#lines(`The chat ended: ${s(f['reason'], 2000)}`, 'warn');
				this.#open = false;
				this.#wantOpen = false;
				this.#state = 'closed';
				this.#s.send({t: 'chat.close'});
				this.#wake();
				return;
			case 'run':
				// The assistant's console tools run in a window that shows the console; not in this app yet.
				if (typeof f['id'] === 'string') this.#frame({t: 'ran', id: f['id'], result: {status: 'off', output: '', truncated: false, ms: 0, reason: 'The yena app does not run console commands for the assistant yet'}});
				return;
			case 'event':
				if (isRec(f['event'])) this.#event(f['event']);
				return;
			default:
				return;
		}
	}

	#snap(snap: Rec): void {
		const st = snap['state'];
		if (st === 'idle' || st === 'running' || st === 'closed') this.#state = st;
		this.providerCommands = Array.isArray(snap['commands']) ? snap['commands'].filter(isRec).map(c => s(c['name'], 64)).filter(Boolean) : [];
		const pending = Array.isArray(snap['pendingPermissions']) ? snap['pendingPermissions'].filter(isRec) : [];
		for (const r of pending) this.#queue(r);
		this.#wake();
	}

	#queue(request: Rec): void {
		const id = typeof request['id'] === 'string' ? request['id'] : undefined;
		if (!id || this.#asked.has(id) || this.#pending.some(p => p.id === id)) return;
		this.#pending.push({id, request});
		this.#wake();
	}

	#event(e: Rec): void {
		switch (e['type']) {
			case 'state': {
				const st = e['state'];
				if (st === 'idle' || st === 'running' || st === 'closed') this.#state = st;
				this.#wake();
				return;
			}
			case 'permission-requested':
				if (isRec(e['request'])) this.#queue(e['request']);
				return;
			case 'permission-resolved': {
				const id = e['id'];
				this.#pending = this.#pending.filter(p => p.id !== id);
				return;
			}
			case 'turn-end': {
				if (!this.#atLineStart) this.#write('\n');
				const outcome = s(e['outcome'], 32);
				if (outcome !== 'ok') this.#lines(`(${outcome}${e['error'] ? `: ${s(e['error'], 2000)}` : ''})`, outcome === 'interrupted' ? 'muted' : 'warn');
				this.#streamed = false;
				this.#wake();
				return;
			}
			case 'mode':
				return this.#lines(e['error'] ? `Mode not changed: ${s(e['error'], 400)}` : `Mode: ${s(e['mode'], 32)}`, e['error'] ? 'warn' : 'muted');
			case 'title':
				return this.#lines(`Title: ${s(e['title'], 400)}`, 'muted');
			case 'account':
				return this.#lines(`Account: ${s(e['account'], 200)} (was ${s(e['previous'], 200)})`, 'muted');
			case 'steer-failed':
				return this.#lines(`Not added to the running answer: ${s(e['text'], 400)}`, 'warn');
			case 'ui':
				if (isRec(e['event'])) this.#ui(e['event']);
				return;
			default:
				return;
		}
	}

	#ui(u: Rec): void {
		switch (u['kind']) {
			case 'text-delta':
				this.#streamed = true;
				return this.#write(s(u['text']));
			case 'text':
				if (this.#streamed) {
					this.#streamed = false;
					if (!this.#atLineStart) this.#write('\n');
					return;
				}
				return this.#lines(s(u['text'], 1024 * 1024));
			case 'tool-use': {
				this.#streamed = false;
				const input = isRec(u['input']) ? u['input'] : {};
				const what = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt'].map(k => input[k]).find(v => typeof v === 'string');
				return this.#lines(`● ${s(u['name'], 64)}${what ? `: ${oneLine(s(what))}` : ''}`, 'accent');
			}
			case 'tool-result': {
				const text = s(u['text']).split('\n').filter(l => l.trim() !== '');
				const shown = text.slice(0, RESULT_LINES).map(l => `  ⎿ ${oneLine(l)}`);
				if (text.length > RESULT_LINES) shown.push(`  ⎿ … ${text.length - RESULT_LINES} more lines`);
				if (shown.length === 0) shown.push('  ⎿ (no output)');
				return this.#lines(shown.join('\n'), u['isError'] === true ? 'error' : 'muted');
			}
			case 'status':
				if (u['status'] === 'compacting') this.#lines('(compacting the conversation)', 'muted');
				return;
			case 'retry':
				return this.#lines(`(retrying: attempt ${Number(u['attempt']) || 0} of ${Number(u['maxRetries']) || 0})`, 'muted');
			case 'api-error':
				return this.#lines(`API error: ${s(u['code'], 64)}${u['detail'] ? `: ${oneLine(s(u['detail']), 400)}` : ''}`, 'error');
			default:
				return;
		}
	}

	/** Waits until the answer ends, asking the permissions that come meanwhile; Ctrl-C interrupts. */
	async #waitTurn(): Promise<void> {
		let interrupts = 0;
		const onInt = () => {
			interrupts++;
			if (interrupts === 1) {
				this.#frame({t: 'interrupt'});
				this.#lines('(stopping the answer)', 'muted');
			} else this.#wake();
		};
		process.on('SIGINT', onInt);
		try {
			for (;;) {
				const p = this.#pending.shift();
				if (p) {
					process.off('SIGINT', onInt);
					await this.#ask(p);
					process.on('SIGINT', onInt);
					continue;
				}
				if (this.#state !== 'running' || !this.#open || interrupts > 1) return;
				await new Promise<void>(r => this.#waiters.push(r));
			}
		} finally {
			process.off('SIGINT', onInt);
		}
	}

	async #ask(p: Pending): Promise<void> {
		this.#asked.add(p.id);
		const r = p.request;
		if (!this.#atLineStart) this.#write('\n');
		const decision = r['kind'] === 'question' ? await this.#askQuestions(r) : await this.#askTool(r);
		if (decision) this.#frame({t: 'answer', id: p.id, decision});
	}

	async #askTool(r: Rec): Promise<Rec | undefined> {
		const input = isRec(r['input']) ? r['input'] : {};
		const tool = s(r['toolName'], 32);
		const lines = [`${tool} wants to run${r['cwd'] ? ` in ${s(r['cwd'], 400)}` : ''}:`];
		const main = ['command', 'file_path', 'path', 'url', 'pattern'].map(k => input[k]).find(v => typeof v === 'string');
		if (main) lines.push(`  ${s(main, 4000)}`);
		if (r['description']) lines.push(`  ${s(r['description'], 400)}`);
		this.#lines(lines.join('\n'), 'accent');
		const preview = isRec(r['preview']) && Array.isArray(r['preview']['rows']) ? r['preview']['rows'].filter(isRec) : [];
		const tones: Record<string, SpanTone | undefined> = {add: 'ok', del: 'error', meta: 'muted', gap: 'muted'};
		for (const row of preview.slice(0, PREVIEW_ROWS)) {
			const kind = s(row['kind'], 8);
			this.#lines(`${kind === 'add' ? '+' : kind === 'del' ? '-' : ' '} ${oneLine(s(row['text'], 400), 200)}`, tones[kind]);
		}
		if (preview.length > PREVIEW_ROWS) this.#lines(`  … ${preview.length - PREVIEW_ROWS} more lines`, 'muted');
		for (const h of Array.isArray(r['highlights']) ? r['highlights'].filter(isRec) : []) this.#lines(`! ${s(h['text'], 400)}`, h['level'] === 'warn' ? 'warn' : 'muted');
		const always = isRec(r['always']) ? s(r['always']['label'], 200) : '';
		const no = r['defaultToNo'] === true;
		const prompt = `Allow? [y]es${always ? ` / [a]lways (${always})` : ''} / [n]o / [s]top ${no ? '[n] ' : '[y] '}`;
		for (;;) {
			const a = await readLine({prompt});
			if (a === undefined) return {kind: 'deny', stop: true};
			const k = a.trim().toLowerCase() || (no ? 'n' : 'y');
			if (k === 'y' || k === 'yes') return {kind: 'allow'};
			if (always && (k === 'a' || k === 'always')) return {kind: 'allow', always: true};
			if (k === 'n' || k === 'no') return {kind: 'deny'};
			if (k === 's' || k === 'stop') return {kind: 'deny', stop: true};
		}
	}

	async #askQuestions(r: Rec): Promise<Rec | undefined> {
		const answers: Record<string, string> = {};
		for (const q of Array.isArray(r['questions']) ? r['questions'].filter(isRec) : []) {
			const question = typeof q['question'] === 'string' ? q['question'] : '';
			const options = Array.isArray(q['options']) ? q['options'].filter(isRec) : [];
			const multi = q['multiSelect'] === true;
			this.#lines(`${s(q['header'], 64) ? `[${s(q['header'], 64)}] ` : ''}${s(question, 2000)}`, 'accent');
			options.forEach((o, i) => this.#lines(`  ${i + 1}. ${s(o['label'], 200)}${o['description'] ? ` — ${oneLine(s(o['description'], 400), 200)}` : ''}`));
			const a = await readLine({prompt: multi ? 'Numbers (comma-separated), or your own answer: ' : 'Number, or your own answer: '});
			if (a === undefined) return {kind: 'cancel', cause: 'aborted'};
			const picks = a
				.split(',')
				.map(x => x.trim())
				.filter(Boolean);
			const labels = picks.every(x => /^\d+$/.test(x) && options[Number(x) - 1]) ? picks.map(x => String(options[Number(x) - 1]!['label'] ?? '')) : [a.trim()];
			answers[question] = (multi ? labels : labels.slice(0, 1)).join(', ');
		}
		return {kind: 'answers', answers};
	}

	/** The chat's own loop: a prompt while the chat is idle, the answer while it runs. Resolves when the user leaves. */
	async run(): Promise<void> {
		const history: string[] = [];
		while (this.#open) {
			if (this.#state === 'running' || this.#pending.length > 0) {
				await this.#waitTurn();
				continue;
			}
			const line = await readLine({prompt: this.#io.style().color ? '\x1b[35mchat›\x1b[0m ' : 'chat› ', history});
			if (!this.#open) break;
			if (line === undefined) {
				this.#lines('(/exit leaves the chat)', 'muted');
				continue;
			}
			const t = line.trim();
			if (t === '') continue;
			if (t === '/exit' || t === '/quit') break;
			if (t === '/new') {
				this.#s.send({t: 'chat.close'});
				this.#open = false;
				if (!(await this.open(true))) return;
				continue;
			}
			const mode = /^\/mode\s+(\S+)$/.exec(t);
			if (mode) {
				if (MODES.includes(mode[1] as string)) this.#frame({t: 'mode', mode: mode[1]});
				else this.#lines(`A mode is one of: ${MODES.join(', ')}`, 'warn');
				continue;
			}
			const name = /^\/(\S+)/.exec(t)?.[1];
			const command = name !== undefined && this.providerCommands.includes(name);
			this.#streamed = false;
			this.#state = 'running';
			this.#frame({t: 'send', text: t, ...(command && {command: true}), time: `Current time: ${new Date().toString()}`});
		}
		this.close();
		this.#lines('Left the chat; it goes on in the server (chat to join it again)', 'muted');
	}
}
