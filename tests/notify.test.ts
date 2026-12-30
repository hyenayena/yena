import {expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {ChatEvent} from '../.modules/chat/src/contract/events.js';
import {createNotifier, FOCUS_DISABLE, FOCUS_ENABLE, LONG_TURN_MS, noticeWay, notifyOn, setNotify, watchFocus} from '../src/shell/notify.js';

function fakeChat() {
	let cb: (e: ChatEvent) => void = () => {};
	const chat = {state: 'idle' as const, title: 'Fix the login', catchingUp: false, subscribe: (f: typeof cb) => ((cb = f), () => {})};
	return {chat, emit: (e: unknown) => cb(e as ChatEvent)};
}

test('told when the window is not looked at: the answer, a permission, a question; never an interrupted turn or a replay', () => {
	const shown: string[][] = [];
	let focused: boolean | undefined = false;
	let on = true;
	const {chat, emit} = fakeChat();
	createNotifier({show: (...a) => shown.push(a), focused: () => focused, on: () => on}).watch(chat);
	emit({type: 'state', state: 'running'});
	emit({type: 'permission-requested', request: {kind: 'tool', toolName: 'Bash'}, pending: 1});
	emit({type: 'permission-requested', request: {kind: 'question'}, pending: 1});
	emit({type: 'turn-end', outcome: 'ok'});
	expect(shown).toEqual([
		['Yena: Fix the login', 'Waits for your permission: Bash'],
		['Yena: Fix the login', 'Has a question for you'],
		['Yena: Fix the login', 'The answer is ready'],
	]);
	emit({type: 'turn-end', outcome: 'interrupted'});
	focused = true;
	emit({type: 'turn-end', outcome: 'ok'});
	focused = false;
	on = false;
	emit({type: 'turn-end', outcome: 'ok'});
	on = true;
	chat.catchingUp = true;
	emit({type: 'turn-end', outcome: 'ok'});
	expect(shown.length).toBe(3);
});

test('work that waits for the user is told whether they look at the window or not', () => {
	const shown: string[][] = [];
	let on = true;
	const n = createNotifier({show: (...a) => shown.push(a), focused: () => true, on: () => on});
	n.needed('Plans waits');
	on = false;
	n.needed('no');
	expect(shown).toEqual([['Yena', 'Plans waits']]);
});

test('a terminal without focus reports: only long turns', () => {
	let now = 0;
	let count = 0;
	const {chat, emit} = fakeChat();
	createNotifier({show: () => count++, focused: () => undefined, on: () => true, now: () => now}).watch(chat);
	emit({type: 'state', state: 'running'});
	now = LONG_TURN_MS - 1;
	emit({type: 'turn-end', outcome: 'ok'});
	expect(count).toBe(0);
	emit({type: 'state', state: 'running'});
	now += LONG_TURN_MS;
	emit({type: 'turn-end', outcome: 'ok'});
	expect(count).toBe(1);
});

test('focus reports are taken out of the input; the mode goes off while another program has the terminal', () => {
	const chunks: (string | null)[] = ['a\u001b[Ob', '\u001b[I', '\u001b[A', null];
	const wrote: string[] = [];
	const w = watchFocus({setEncoding() {}, on() {}, removeListener() {}, read: () => chunks.shift() ?? null}, {write: s => wrote.push(s)});
	expect(w.focused()).toBeUndefined();
	expect(w.source.read()).toBe('ab');
	expect(w.focused()).toBe(false);
	expect(w.source.read()).toBe('\u001b[A');
	expect(w.focused()).toBe(true);
	w.pause();
	w.resume();
	w.shutdown();
	w.shutdown();
	expect(wrote).toEqual([FOCUS_ENABLE, FOCUS_DISABLE, FOCUS_ENABLE, FOCUS_DISABLE]);
});

test('the way it is shown: text is never part of a script or an escape sequence', () => {
	const evil = 'x" & (do shell script "id")\u001b]0;t\u0007';
	const mac = noticeWay(evil, 'hi', {}, 'darwin');
	expect(mac.kind === 'spawn' && mac.args.slice(-3)).toEqual(['--', 'hi', 'x" & (do shell script "id") ]0;t']);
	expect(mac.kind === 'spawn' && mac.args.slice(0, 6).join(' ')).not.toContain('id');
	expect(noticeWay(evil, 'hi', {TERM_PROGRAM: 'iTerm.app'}, 'darwin')).toEqual({kind: 'write', text: '\u001b]9;x" & (do shell script "id") ]0;t: hi\u0007'});
	expect(noticeWay('t', 'b', {}, 'linux')).toEqual({kind: 'write', text: '\u0007'});
	expect(noticeWay('t', 'b', {DISPLAY: ':0'}, 'linux').kind).toBe('spawn');
});

test('on until turned off, kept in the app folder', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'yena-notify-'));
	expect(notifyOn(dir)).toBe(true);
	setNotify(dir, false);
	expect(notifyOn(dir)).toBe(false);
	setNotify(dir, true);
	expect(notifyOn(dir)).toBe(true);
	rmSync(dir, {recursive: true, force: true});
});
