import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import type {ChatController, ChatEvent} from '../../.modules/chat/src/contract/events.js';
import type {InputSource} from '../../.modules/core/src/mouse/input.js';
import {writePrivate} from '../store/paths.js';

/** Desktop notifications of the chat shown in the window: the answer is ready, or it waits for the user, while they look elsewhere. */

const ESC = String.fromCharCode(27);
export const FOCUS_ENABLE = `${ESC}[?1004h`;
export const FOCUS_DISABLE = `${ESC}[?1004l`;
const FOCUS = new RegExp(`${ESC}\\[([IO])`, 'g');

export type FocusWatch = {
	/** The terminal's input without its focus reports. */
	source: InputSource;
	/** Undefined until the terminal reports one: not every terminal does. */
	focused(): boolean | undefined;
	pause(): void;
	resume(): void;
	shutdown(): void;
};

export function watchFocus(stdin: InputSource, stdout: {write(s: string): unknown}): FocusWatch {
	let focused: boolean | undefined;
	let on = false;
	const set = (next: boolean) => {
		if (next === on) return;
		on = next;
		stdout.write(next ? FOCUS_ENABLE : FOCUS_DISABLE);
	};
	const source: InputSource = {
		setEncoding: e => stdin.setEncoding(e),
		on: (event, listener) => stdin.on(event, listener),
		removeListener: (event, listener) => stdin.removeListener(event, listener),
		read() {
			for (;;) {
				const chunk = stdin.read();
				if (chunk === null) return null;
				const text = String(chunk).replace(FOCUS, (_all, way: string) => {
					focused = way === 'I';
					return '';
				});
				if (text !== '') return text;
			}
		},
		...(stdin.setRawMode && {setRawMode: (mode: boolean) => stdin.setRawMode!(mode)}),
		get isRaw() {
			return stdin.isRaw === true;
		},
		ref: () => stdin.ref?.(),
		unref: () => stdin.unref?.(),
	};
	set(true);
	return {
		source,
		focused: () => focused,
		pause: () => set(false),
		resume: () => set(true),
		shutdown: () => set(false),
	};
}

const clean = (s: string, max: number): string => {
	const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
	return t.length > max ? `${t.slice(0, max)}…` : t;
};

export type NoticeWay = {kind: 'spawn'; cmd: string; args: string[]} | {kind: 'write'; text: string};

/** How this terminal and system show a notification: the terminal's own (a click opens it), the system's, else the bell. */
export function noticeWay(title: string, text: string, env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): NoticeWay {
	const [t, b] = [clean(title, 80), clean(text, 200)];
	if (['iTerm.app', 'WezTerm', 'ghostty'].includes(env['TERM_PROGRAM'] ?? '') && !env['TMUX']) return {kind: 'write', text: `${ESC}]9;${t}: ${b}\u0007`};
	if (platform === 'darwin' && !env['SSH_CONNECTION']) {
		const script = ['on run argv', 'display notification (item 1 of argv) with title (item 2 of argv)', 'end run'];
		return {kind: 'spawn', cmd: '/usr/bin/osascript', args: [...script.flatMap(l => ['-e', l]), '--', b, t]};
	}
	if (platform === 'linux' && (env['DISPLAY'] || env['WAYLAND_DISPLAY'])) return {kind: 'spawn', cmd: 'notify-send', args: ['--app-name=Yena', '--', t, b]};
	return {kind: 'write', text: '\u0007'};
}

export function showNotice(title: string, text: string): void {
	const way = noticeWay(title, text);
	if (way.kind === 'write') return void process.stdout.write(way.text);
	const child = spawn(way.cmd, way.args, {stdio: 'ignore', detached: true});
	child.on('error', () => process.stdout.write('\u0007'));
	child.unref();
}

const fileIn = (dir: string): string => path.join(dir, 'notify.json');
export function notifyOn(dir: string): boolean {
	try {
		return (JSON.parse(readFileSync(fileIn(dir), 'utf8')) as {on?: unknown}).on !== false;
	} catch {
		return true;
	}
}
export const setNotify = (dir: string, on: boolean): void => writePrivate(fileIn(dir), `${JSON.stringify({on})}\n`);

/** With no focus reports only a turn this long is worth a notification: the user has likely gone to something else. */
export const LONG_TURN_MS = 30_000;

export type Notifier = {
	/** Work that no window shows waits for the user: told also while they look at Yena, whose console may be closed. */
	needed(text: string): void;
	watch(chat: Pick<ChatController, 'state' | 'title' | 'catchingUp' | 'eventAt' | 'subscribe'>): () => void;
};

export function createNotifier(d: {show: (title: string, text: string) => void; focused: () => boolean | undefined; on: () => boolean; now?: () => number}): Notifier {
	const now = d.now ?? Date.now;
	return {
		needed(text) {
			if (d.on()) d.show('Yena', text);
		},
		watch(chat) {
			let since = chat.state === 'running' ? now() : undefined;
			const tell = (text: string) => {
				const focused = d.focused();
				const away = focused === undefined ? since !== undefined && now() - since >= LONG_TURN_MS : !focused;
				// What a window missed while it was away is not news.
				if (!away || chat.catchingUp === true || !d.on()) return;
				d.show(chat.title ? `Yena: ${chat.title}` : 'Yena', text);
			};
			return chat.subscribe((e: ChatEvent) => {
				if (e.type === 'state') {
					if (e.state === 'running') since ??= chat.eventAt ?? now();
				} else if (e.type === 'permission-requested') {
					tell(e.request.kind === 'question' ? 'Has a question for you' : `Waits for your permission: ${e.request.toolName}`);
				} else if (e.type === 'turn-end') {
					if (e.outcome !== 'interrupted') tell(e.outcome === 'ok' ? 'The answer is ready' : 'The turn stopped: open the chat to see why');
					since = undefined;
				}
			});
		},
	};
}
