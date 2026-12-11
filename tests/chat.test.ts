import {expect, test} from 'bun:test';
import {ChatClient} from '../src/chat.js';
import type {LinkSession, Message} from '../src/link/session.js';

/** A fake link: what the client sends; frames from a fake chat host come back through handle(). */
function setup() {
	const sent: Message[] = [];
	const out: string[] = [];
	const session = {send: (m: Message) => (sent.push(m), true)} as unknown as LinkSession;
	const chat = new ChatClient(session, {write: t => void out.push(t), style: () => ({color: false, width: 80})});
	const frames = (): Record<string, unknown>[] => {
		const res: Record<string, unknown>[] = [];
		let cur = '';
		for (const m of sent) {
			if (m.t !== 'chat') continue;
			cur += String(m.line);
			if (m.more !== true) {
				res.push(JSON.parse(cur));
				cur = '';
			}
		}
		return res;
	};
	/** Answers the history call open() makes after `opened`. */
	const history = async (value: unknown[] = []) => {
		for (let i = 0; i < 50; i++) {
			const call = frames().find(f => f.t === 'rpc' && f.op === 'history');
			if (call) return host({t: 'rpc', id: call.id, ok: true, value});
			await new Promise(r => setTimeout(r, 2));
		}
	};
	const host = (f: object) => {
		const line = JSON.stringify(f);
		chat.handle({t: 'chat', line: line.slice(0, 10), more: true});
		chat.handle({t: 'chat', line: line.slice(10)});
	};
	return {chat, sent, out, frames, host, history, text: () => out.join('')};
}

const snap = {state: 'idle', needsNewSession: false, mode: 'default', plan: [], tasks: [], pendingPermissions: [], queued: [], commands: [{name: 'compact'}]};
const info = {providerId: 'claude', projectDir: '/workplace/x', model: 'opus', admits: ['user']};

test('opening: the tunnel, the host hello, then open with an empty provider; the snapshot sets the state', async () => {
	const t = setup();
	const opening = t.chat.open(false);
	expect(t.sent[0]).toEqual({t: 'chat.open'});
	t.host({t: 'hello', v: 1});
	expect(t.frames()).toEqual([{t: 'hello', v: 1}, {t: 'open', provider: '', req: {origin: 'user', fresh: false, attach: true}}]);
	t.host({t: 'opened', info: {...info, reattached: {startedAt: 1}}, snap});
	await t.history([{role: 'user', text: 'fix the build'}, {role: 'assistant', text: 'Done.\x1b[2J'}]);
	expect(await opening).toBe(true);
	expect(t.text()).toContain('— the last 2 messages of this chat —\n› fix the build\nDone.\n— now —');
	expect(t.chat.state).toBe('idle');
	expect(t.chat.providerCommands).toEqual(['compact']);
	expect(t.text()).toContain('Joined the chat open on the server: claude · opus');
});

test('a refused open or a closed tunnel ends the opening with the reason', async () => {
	const a = setup();
	const p = a.chat.open(true);
	a.host({t: 'hello', v: 1});
	expect(a.frames()[1]).toEqual({t: 'open', provider: '', req: {origin: 'user', fresh: true, attach: false}});
	a.host({t: 'refused', message: 'No account for Claude'});
	expect(await p).toBe(false);
	expect(a.text()).toContain('No account for Claude');
	const b = setup();
	const q = b.chat.open(false);
	b.chat.handle({t: 'chat.closed', reason: 'the chat host closed the connection'});
	expect(await q).toBe(false);
	expect(b.sent.at(-1)).toEqual({t: 'chat.close'});
});

test('events: streamed text, tools in one line, results cut to three lines, escapes from the server dropped', async () => {
	const t = setup();
	const p = t.chat.open(false);
	t.host({t: 'hello', v: 1});
	t.host({t: 'opened', info, snap});
	await t.history();
	await p;
	t.out.length = 0;
	t.host({t: 'event', event: {type: 'state', state: 'running'}});
	t.host({t: 'event', event: {type: 'ui', event: {kind: 'text-delta', text: 'Hel'}}});
	t.host({t: 'event', event: {type: 'ui', event: {kind: 'text-delta', text: 'lo\x1b[2J'}}});
	t.host({t: 'event', event: {type: 'ui', event: {kind: 'text', messageId: 'm', text: 'Hello'}}});
	t.host({t: 'event', event: {type: 'ui', event: {kind: 'tool-use', toolUseId: 'u', name: 'Bash', input: {command: 'ls -la\n/tmp'}}}});
	t.host({t: 'event', event: {type: 'ui', event: {kind: 'tool-result', toolUseId: 'u', isError: false, text: 'a\nb\nc\nd\ne'}}});
	t.host({t: 'event', event: {type: 'turn-end', outcome: 'interrupted'}});
	t.host({t: 'event', event: {type: 'state', state: 'idle'}});
	expect(t.text()).toBe('Hello\n● Bash: ls -la /tmp\n  ⎿ a\n  ⎿ b\n  ⎿ c\n  ⎿ … 2 more lines\n(interrupted)\n');
	expect(t.chat.state).toBe('idle');
});

test("the assistant's console commands are answered as off; a reset tunnel joins the chat again", async () => {
	const t = setup();
	const p = t.chat.open(false);
	t.host({t: 'hello', v: 1});
	t.host({t: 'opened', info, snap});
	await t.history();
	await p;
	t.host({t: 'run', id: 'x1', line: 'mod list', caller: 'claude'});
	expect(t.frames().at(-1)).toMatchObject({t: 'ran', id: 'x1', result: {status: 'off'}});
	const before = t.sent.length;
	t.chat.handle({t: 'chat.closed', reason: 'a new link session'});
	expect(t.sent[before]).toEqual({t: 'chat.open'});
	t.host({t: 'hello', v: 1});
	expect(t.frames().at(-1)).toEqual({t: 'open', provider: '', req: {origin: 'user', fresh: false, attach: true}});
	t.host({t: 'opened', info: {...info, reattached: {startedAt: 1}}, snap});
	expect(t.text()).toContain('(joined the chat again)');
	t.host({t: 'bye', reason: 'replaced by a new chat'});
	expect(t.chat.active).toBe(false);
	expect(t.text()).toContain('The chat ended: replaced by a new chat');
});
