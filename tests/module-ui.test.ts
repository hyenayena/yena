import {expect, test} from 'bun:test';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {CommandContext, MountControl} from '../src/api.js';
import {App, type RunIo} from '../src/app.js';
import type {LinkSession, Message} from '../src/link/session.js';
import {createModuleUi, loadBundle} from '../src/shell/module-ui.js';

const quiet = {info() {}, warn() {}, error() {}, debug() {}, child: () => quiet} as never;
const io: RunIo = {print: () => {}, styled: () => {}, note: () => {}, ask: async () => true, prompt: async () => undefined, edit: async () => undefined, clipboard: () => true, terminal: s => s()};
const code = (label: string) => `const React = require("react"); const kit = require("yena:kit"); require("yena:text"); module.exports = {default: {views: {hello: p => ({label: ${JSON.stringify(label)}, props: p.props, kit: typeof kit.TextField, call: p.call})}}};`;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

test('a bundle gets the app\'s react, ink and kit, and nothing else', () => {
	const ui = loadBundle(code('x'), 'demo');
	expect(Object.keys(ui.views)).toEqual(['hello']);
	expect((ui.views['hello']!({props: 1, call: async () => {}, control: {} as MountControl}) as {kit: string}).kit).toBe('function');
	expect(() => loadBundle('require("node:fs")', 'demo')).toThrow(/need "node:fs", which the app does not give/);
	expect(() => loadBundle('module.exports = {}', 'demo')).toThrow(/exports no views/);
});

test('views come from bundles kept by their hash: fetched once, again when the server\'s code changed, checked before they run', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'yena-mod-'));
	let served = code('one');
	let damaged = false;
	const asked: string[] = [];
	const sent: Message[] = [];
	const app: App = new App(
		{
			send: (m: Message) => {
				sent.push(m);
				asked.push(String(m.t));
				const id = m.id;
				queueMicrotask(() => {
					if (m.t === 'modules') app.handle({t: 'modules.list', id, modules: [{name: 'demo', version: '1', ui: {sha256: hash(served), size: served.length}}, {name: 'plain', version: '1'}]});
					if (m.t === 'bundle') {
						const body = damaged ? `${served} ` : served;
						app.handle({t: 'data', id, n: 0, b64: Buffer.from(body).toString('base64'), last: true});
						app.handle({t: 'bundle.done', id, size: body.length, sha256: hash(served)});
					}
					if (m.t === 'call') app.handle({t: 'call.result', id, ok: true, value: {echo: m.arg}});
				});
			},
		} as unknown as LinkSession,
		io,
	);
	const show = createModuleUi(app, dir, quiet);
	let element: {label: string; props: unknown; call: (op: string, arg?: unknown) => Promise<unknown>} | undefined;
	const ctx = {mount: async (build: (c: MountControl) => unknown) => void (element = build({close() {}} as MountControl) as never)} as unknown as CommandContext;
	await show({module: 'demo', view: 'hello', props: {a: 1}}, ctx);
	expect(element?.label).toBe('one');
	expect(element?.props).toEqual({a: 1});
	expect(await element!.call('save', {x: 2})).toEqual({echo: {x: 2}});
	expect(sent.find(m => m.t === 'call')).toMatchObject({module: 'demo', op: 'save', arg: {x: 2}});
	expect(readdirSync(path.join(dir, 'bundles'))).toEqual([`${hash(served)}.js`]);

	asked.length = 0;
	await show({module: 'demo', view: 'hello'}, ctx);
	expect(asked).toEqual(['modules']);

	served = code('two');
	await show({module: 'demo', view: 'hello'}, ctx);
	expect(element?.label).toBe('two');
	expect(readdirSync(path.join(dir, 'bundles'))).toEqual([`${hash(served)}.js`]);

	served = code('three');
	damaged = true;
	await expect(show({module: 'demo', view: 'hello'}, ctx)).rejects.toThrow(/came damaged/);
	expect(existsSync(path.join(dir, 'bundles', `${hash(served)}.js`))).toBe(false);
	await expect(show({module: 'plain', view: 'x'}, ctx)).rejects.toThrow(/has no views for the app/);
	await expect(show({module: 'nope', view: 'x'}, ctx)).rejects.toThrow(/not on the server/);
	await expect(show({module: '../x', view: 'x'}, ctx)).rejects.toThrow(/not valid/);
	writeFileSync(path.join(dir, 'bundles', `${hash(code('two'))}.js`), 'tampered');
	rmSync(dir, {recursive: true, force: true});
});

test('a secret prompt\'s answer goes as nb, its cancel too (the api takes nothing else there)', async () => {
	const sent: [Message, unknown][] = [];
	let answer: string | undefined = 'hunter2';
	const app = new App({send: (m: Message, o?: unknown) => (sent.push([m, o]), true)} as unknown as LinkSession, {...io, prompt: async () => answer});
	const run = app.run('account secret x token');
	const id = String(sent[0]![0].id);
	app.handle({t: 'prompt', id, q: 'a', kind: 'secret', label: 'token'});
	await new Promise(r => setTimeout(r, 10));
	answer = undefined;
	app.handle({t: 'prompt', id, q: 'b', kind: 'secret', label: 'token'});
	await new Promise(r => setTimeout(r, 10));
	expect(sent.slice(1)).toEqual([
		[{t: 'reply', id, q: 'a', value: 'hunter2'}, {nb: true}],
		[{t: 'reply', id, q: 'b', cancel: true}, {nb: true}],
	]);
	app.handle({t: 'done', id, ok: true});
	await run.done;
});

test('warm fetches every bundle the app does not have, once, so a view then opens from the kept code', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'yena-mod-'));
	const one = code('one');
	const two = code('two');
	const asked: string[] = [];
	const app: App = new App(
		{
			send: (m: Message) => {
				asked.push(m.t === 'bundle' ? `bundle ${String(m.name)}` : String(m.t));
				const id = m.id;
				setTimeout(() => {
					if (m.t === 'modules')
						app.handle({t: 'modules.list', id, modules: [{name: 'a', version: '1', ui: {sha256: hash(one), size: one.length}}, {name: 'b', version: '1', ui: {sha256: hash(two), size: two.length}}]});
					if (m.t === 'bundle') {
						const body = m.name === 'a' ? one : two;
						app.handle({t: 'data', id, n: 0, b64: Buffer.from(body).toString('base64'), last: true});
						app.handle({t: 'bundle.done', id, size: body.length, sha256: hash(body)});
					}
				}, 5);
			},
		} as unknown as LinkSession,
		io,
	);
	const ui = createModuleUi(app, dir, quiet);
	let label: string | undefined;
	const ctx = {mount: async (build: (c: MountControl) => unknown) => void (label = (build({close() {}} as MountControl) as {label: string}).label)} as unknown as CommandContext;
	// A view asked for while the warm-up fetches its bundle waits for that same download.
	await Promise.all([ui.warm(), ui({module: 'a', view: 'hello'}, ctx)]);
	expect(label).toBe('one');
	expect(asked.filter(a => a.startsWith('bundle')).sort()).toEqual(['bundle a', 'bundle b']);
	expect(readdirSync(path.join(dir, 'bundles')).sort()).toEqual([`${hash(one)}.js`, `${hash(two)}.js`].sort());
	asked.length = 0;
	await ui({module: 'b', view: 'hello'}, ctx);
	expect(label).toBe('two');
	expect(asked).toEqual(['modules']);
	await ui.warm();
	expect(asked).toEqual(['modules', 'modules']);
	rmSync(dir, {recursive: true, force: true});
});

test('a server notice reaches the app\'s console, its text made safe; an empty one is dropped', () => {
	const app = new App({send: () => true} as unknown as LinkSession, io);
	const got: unknown[] = [];
	app.onNotice = n => void got.push(n);
	app.handle({t: 'notice', text: 'Updates: chat 0.8.0\x1b[2J', detail: 'mod update', alert: true});
	app.handle({t: 'notice', text: ' '});
	app.handle({t: 'notice', text: 'later'});
	app.handle({t: 'notice', text: 'Plans waits', needs: true});
	expect(got).toEqual([
		{text: 'Updates: chat 0.8.0', detail: 'mod update', alert: true},
		{text: 'later', alert: false},
		{text: 'Plans waits', alert: false, needs: true},
	]);
});
