import {expect, test} from 'bun:test';
import type {LinkSession} from '../src/link/session.js';
import {LinkChatStream} from '../src/shell/chat-stream.js';
import {detailLines} from '../src/shell/chat-view.js';
import {chatOpen} from '../src/shell/start.js';

test('chat, chat new and chat continue open the view as the monolith did; the rest go to the server', () => {
	expect(chatOpen([])).toEqual({req: {origin: 'user', fresh: true, attach: true}, provider: ''});
	expect(chatOpen(['continue'])).toEqual({req: {origin: 'user', fresh: false, attach: true}, provider: ''});
	expect(chatOpen(['new'])).toEqual({req: {origin: 'user', fresh: true, attach: false}, provider: ''});
	expect(chatOpen(['new', '--provider', 'grok', 'grok-4'])).toEqual({req: {origin: 'user', fresh: true, attach: false, model: 'grok-4'}, provider: 'grok'});
	expect(chatOpen(['new', '--provider=echo'])).toMatchObject({provider: 'echo'});
	expect(() => chatOpen(['new', 'a', 'b'])).toThrow(/Usage: chat new/);
	expect(() => chatOpen(['new', '--provider', 'Bad Id'])).toThrow(/Usage: chat new/);
	expect(() => chatOpen(['new', '--provider'])).toThrow(/Usage: chat new/);
	expect(() => chatOpen(['continue', 'x'])).toThrow(/Usage: chat continue/);
	expect(chatOpen(['resume'])).toBeUndefined();
	expect(chatOpen(['copy', '2'])).toBeUndefined();
});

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

test('the chat\'s code highlighter loads from the modules built into the app', async () => {
	const {highlightImporter} = await import('../src/shell/highlight-modules.js');
	const {resetHighlighterForTests, preloadHighlighter} = await import('../.modules/chat/src/ui/highlight.js');
	resetHighlighterForTests(highlightImporter);
	expect(await preloadHighlighter()).toBe(true);
	await expect(highlightImporter('highlight.js/lib/languages/cobol')).rejects.toThrow(/not built into the app/);
});
