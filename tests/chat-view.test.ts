import {expect, test} from 'bun:test';
import type {LinkSession} from '../src/link/session.js';
import {LinkChatStream} from '../src/shell/chat-stream.js';
import {App, type RunIo} from '../src/app.js';
import {chatViewRequest, detailLines, remoteProfiles} from '../src/shell/chat-view.js';
import {openOverStream} from '../.modules/chat/src/host/client.js';
import type {HostStream} from '../.modules/chat/src/host/remote-chat.js';
import {choiceLabel} from '../src/shell/io.js';

test('the chat the server asks to show is checked as the chat host checks an open', () => {
	expect(chatViewRequest({provider: 'claude', req: {origin: 'user', fresh: false, resume: 'abc', fork: true, extra: 1}, send: 'hi'})).toEqual({
		provider: 'claude',
		req: {origin: 'user', fresh: false, resume: 'abc', fork: true, send: 'hi'},
	});
	expect(chatViewRequest({provider: '', req: {origin: 'user', fresh: true, attach: true}}).provider).toBe('');
	expect(() => chatViewRequest({provider: 'x', req: {origin: 'nobody', fresh: true}})).toThrow();
	expect(() => chatViewRequest({provider: 7, req: {origin: 'user', fresh: true}})).toThrow();
	expect(() => chatViewRequest({provider: 'x', req: {origin: 'user', fresh: true}, notice: 5})).toThrow(/not valid/);
});

test('a view the server asks for: its pieces joined, shown once, and the server told when the user left it', async () => {
	const sent: {t: string; error?: string}[] = [];
	const app = new App({send: (m: {t: string}) => void sent.push(m)} as unknown as LinkSession, quietIo());
	const shown: unknown[] = [];
	let leave!: () => void;
	const r1 = app.run('chat', {...quietIo(), view: async (kind, data) => {
		shown.push([kind, data]);
		await new Promise<void>(r => (leave = r));
	}});
	const json = JSON.stringify({provider: 'echo', req: {origin: 'user', fresh: true}});
	app.handle({t: 'view', id: r1.id, q: 'q1', kind: 'chat', data: json.slice(0, 10), more: true});
	app.handle({t: 'view', id: r1.id, q: 'q1', kind: 'chat', data: json.slice(10)});
	app.handle({t: 'view', id: r1.id, q: 'q1', kind: 'chat', data: json});
	await Bun.sleep(5);
	expect(shown).toEqual([['chat', {provider: 'echo', req: {origin: 'user', fresh: true}}]]);
	expect(sent.some(m => m.t === 'viewed')).toBe(false);
	leave();
	await Bun.sleep(5);
	expect(sent.filter(m => m.t === 'viewed')).toEqual([{t: 'viewed', id: r1.id, q: 'q1'}] as never);

	const r2 = app.run('plain', quietIo());
	app.handle({t: 'view', id: r2.id, q: 'q1', kind: 'chat', data: '{}'});
	app.handle({t: 'view', id: r2.id, q: 'q2', kind: 'chat', data: 'not json'});
	await Bun.sleep(5);
	expect(sent.filter(m => m.t === 'viewed').slice(1).map(m => m.error)).toEqual(['This console shows no views; run yena in a terminal', "The view's data is not JSON"]);
});

test('a view of a run this app did not start (one of an app that quit) ends at once and is not shown', async () => {
	const sent: {t: string; id?: string; q?: string; error?: string}[] = [];
	const shown: unknown[] = [];
	const app = new App({send: (m: {t: string}) => void sent.push(m)} as unknown as LinkSession, {...quietIo(), view: async kind => void shown.push(kind)});
	app.handle({t: 'view', id: 'r3-0badc0de', q: 'q1', kind: 'chat', data: JSON.stringify({provider: '', req: {origin: 'user', fresh: true, attach: true}})});
	await Bun.sleep(5);
	expect(shown).toEqual([]);
	expect(sent).toEqual([{t: 'viewed', id: 'r3-0badc0de', q: 'q1'}]);
});

test('the chat menu\'s marks show as ASCII on a terminal without such glyphs', () => {
	expect(choiceLabel('⚠ Fix the build · waiting for your answer', true)).toBe('! Fix the build · waiting for your answer');
	expect(choiceLabel('● Refactor · working', true)).toBe('* Refactor · working');
	expect(choiceLabel('⚠ Fix the build', false)).toBe('⚠ Fix the build');
	expect(choiceLabel('Plain ⚠ inside', true)).toBe('Plain ⚠ inside');
});

function quietIo(): RunIo {
	return {print: () => {}, styled: () => {}, note: () => {}, ask: async () => true, prompt: async () => undefined, edit: async () => undefined, clipboard: () => true, terminal: s => s()};
}

test('the transcript from the server keeps only the shapes the view draws', () => {
	expect(
		detailLines([
			'plain',
			{kind: 'text', text: 'md'},
			{kind: 'file', name: 'a.ts', input: {}, isError: false, patch: 'not an object'},
			{kind: 'file', name: 7, isError: false},
			{kind: 'other'},
			null,
			42,
		]),
	).toEqual(['plain', {kind: 'text', text: 'md'}, {kind: 'file', name: 'a.ts', input: {}, isError: false}]);
	expect(detailLines('nope')).toEqual([]);
});

test('the tunnel stream sends whole lines in link-sized pieces and gives the host\'s frames back as lines', () => {
	const sent: {t: string; line?: string; more?: boolean}[] = [];
	const s = new LinkChatStream({send: (m: {t: string}) => void sent.push(m)} as unknown as LinkSession);
	expect(sent).toEqual([{t: 'chat.open'}]);
	s.write('{"t":"hello"');
	expect(sent.length).toBe(1);
	s.write(',"v":1}\n{"t":"send","text":"');
	expect(sent[1]).toEqual({t: 'chat', line: '{"t":"hello","v":1}'});
	s.write(`${'x'.repeat(100_000)}"}\n`);
	const pieces = sent.slice(2);
	expect(pieces.length).toBeGreaterThan(1);
	expect(pieces.slice(0, -1).every(p => p.more === true)).toBe(true);
	expect(pieces.map(p => p.line).join('')).toBe(`{"t":"send","text":"${'x'.repeat(100_000)}"}`);

	const got: string[] = [];
	s.on('data', (b: Buffer) => got.push(b.toString()));
	s.handle({t: 'chat', line: '{"t":"hello","v":1}'});
	expect(got.splice(0)).toEqual(['{"t":"hello","v":1}\n']);
	s.handle({t: 'chat', line: '{"t":"op', more: true});
	s.handle({t: 'chat', line: 'ened"}'});
	expect(got).toEqual(['{"t":"opened"}\n']);
	let closed = false;
	s.on('close', () => (closed = true));
	s.handle({t: 'chat.closed', reason: 'bye'});
	expect(closed).toBe(true);
	expect(s.writable).toBe(false);
	expect(s.write('x\n')).toBe(false);
});

test('a chat opened as the one before it opens: what that one still sends does not reach the new one', async () => {
	// The server as the api and the chat host are: one tunnel, a new one replaces it, and each answer is on its way for a moment.
	let route: LinkChatStream | undefined;
	let tunnel = 0;
	const reply = (...frames: object[]): void => {
		for (const f of frames) setTimeout(() => route?.handle({t: 'chat', line: JSON.stringify(f)}), 5);
	};
	const snap = (sessionId: string) => ({state: 'idle', sessionId, needsNewSession: false, mode: 'default', plan: [], tasks: [], pendingPermissions: [], queued: [], commands: []});
	const session = {
		send: (m: {t: string; line?: string}) => {
			if (m.t === 'chat.open') tunnel++;
			if (m.t !== 'chat') return;
			const f = JSON.parse(m.line!) as {t: string};
			if (f.t === 'hello') reply({t: 'hello', v: 1});
			// As the chat host does: more frames right behind the opened one.
			if (f.t === 'open') reply({t: 'opened', info: {providerId: 'grok', projectDir: '/p', admits: ['user']}, snap: snap(`s${tunnel}`)}, {t: 'pin', name: 'p'}, {t: 'notice', text: 'late'});
		},
	} as unknown as LinkSession;
	const notices: string[] = [];
	const open = () => {
		route = new LinkChatStream(session);
		return openOverStream(route as unknown as HostStream, 'grok', {origin: 'user', fresh: true}, {notice: t => void notices.push(t)});
	};
	const first = await open();
	expect(first.session.sessionId).toBe('s1');
	first.close();
	const second = await open();
	expect(second.session.sessionId).toBe('s2');
	expect(notices).toEqual([]);
	second.close();
});

test('a new tunnel starts at the hello: the rest of a cut frame is dropped, a hello of another version is not', () => {
	const s = new LinkChatStream({send: () => {}} as unknown as LinkSession);
	const got: string[] = [];
	s.on('data', (b: Buffer) => got.push(b.toString()));
	s.handle({t: 'chat', line: 'e of a frame"}'});
	s.handle({t: 'chat', line: 'null'});
	s.handle({t: 'chat', line: '{"t":"snap"}'});
	expect(got).toEqual([]);
	s.handle({t: 'chat', line: '{"t":"hello","v":2}'});
	s.handle({t: 'chat', line: '{"t":"snap"}'});
	expect(got).toEqual(['{"t":"hello","v":2}\n', '{"t":"snap"}\n']);
});

test('the chat\'s code highlighter loads from the modules built into the app', async () => {
	const {highlightImporter} = await import('../src/shell/highlight-modules.js');
	const {resetHighlighterForTests, preloadHighlighter} = await import('../.modules/chat/src/ui/highlight.js');
	resetHighlighterForTests(highlightImporter);
	expect(await preloadHighlighter()).toBe(true);
	await expect(highlightImporter('highlight.js/lib/languages/cobol')).rejects.toThrow(/not built into the app/);
});

test('a module chat: its profile comes checked; its records go to the server and its lines come from there', async () => {
	const profile = {id: 'clan', owner: 'clan', appendSystemPrompt: 'M.', mainTools: ['Agent'], agents: {a: {description: 'd', prompt: 'p', label: 'A', tone: 'teal'}}};
	expect(chatViewRequest({provider: '', req: {origin: 'user', fresh: true, profile}}).req.profile?.id).toBe('clan');
	expect(() => chatViewRequest({provider: '', req: {origin: 'user', fresh: true, profile: {...profile, id: 'Bad id'}}})).toThrow();
	const records: unknown[] = [];
	const chat = {record: (r: unknown) => void records.push(r), lines: async () => [{n: 1, at: 2, kind: 'silence'}]};
	const store = remoteProfiles(async () => chat as never);
	await store.bind('s', {id: 'clan', owner: 'clan'});
	await store.addRecord('s', {n: 1, kind: 'direction', text: 'go'});
	await store.addLine('s', {n: 2, agent: 'a', text: 'hi'});
	expect(records).toEqual([{n: 1, kind: 'direction', text: 'go'}, {n: 2, agent: 'a', text: 'hi', kind: 'line'}]);
	expect(await store.lines('s')).toEqual([{n: 1, at: 2, kind: 'silence'}] as never);
});
