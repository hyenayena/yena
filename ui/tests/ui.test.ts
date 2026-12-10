import {expect, test} from 'bun:test';
import {mkdtempSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {App, jsonPieces} from '../src/app.js';
import type {LinkSession} from '../src/link/session.js';
import {loadLocked, platformStore, saveLocked} from '../src/store/keys.js';
import {configDir} from '../src/store/paths.js';
import {renderBlocks, sanitize} from '../src/term/render.js';

test('text from the server cannot drive the terminal: escapes, controls and bidi overrides go', () => {
	expect(sanitize('a\x1b[2Jb\x1b]52;c;ZXZpbA==\x07c\x1b]0;title\x1b\\d\x07e\x9bf\u202eg\r\nh\ti')).toBe('abcdefg\nh\ti');
});

test('styled blocks: tables line up by display width, no colour when off', () => {
	const out = renderBlocks(
		[
			{kind: 'line', spans: ['a ', {text: 'b', tone: 'ok'}]},
			{kind: 'table', head: ['Name', 'V'], rows: [['ключ', '1'], [{text: 'x', bold: true}, '22']]},
			{kind: 'text', text: 'one\ntwo'},
		],
		{color: false, width: 40},
	);
	expect(out).toEqual(['a b', 'Name  V', 'ключ  1', 'x     22', 'one', 'two']);
	expect(renderBlocks([{kind: 'line', spans: [{text: 'b', tone: 'error'}]}], {color: true, width: 40})).toEqual(['\x1b[31mb\x1b[0m']);
});

test('pieces of edited text stay under the size even when every character needs an escape', () => {
	const text = '\x01'.repeat(30_000) + 'ok';
	const parts = jsonPieces(text, 40 * 1024);
	expect(parts.join('')).toBe(text);
	for (const p of parts) expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(40 * 1024);
	expect(jsonPieces('')).toEqual(['']);
});

test('completion: commands, aliases, subcommands and options from the catalogue', () => {
	const sent: unknown[] = [];
	const app = new App({send: (m: unknown) => void sent.push(m)} as unknown as LinkSession, {write: () => {}, style: () => ({color: false, width: 80})});
	app.handle({t: 'catalog.list', id: 'c1', commands: [{name: 'account', subs: [{name: 'secret', aliases: ['sec']}, {name: 'show', options: [{name: '--json'}]}]}], more: true});
	app.handle({t: 'catalog.list', id: 'c1', commands: [{name: 'mod', subs: []}]});
	expect(app.complete('ac')).toEqual([['account '], 'ac']);
	expect(app.complete('account s')).toEqual([['secret ', 'show '], 's']);
	expect(app.complete('account show --j')).toEqual([['--json '], '--j']);
	expect(app.complete('nope x')).toEqual([[], 'x']);
});

test('a run ends with done; one the server never saw ends as lost after a fresh session', async () => {
	const sent: {t: string; id?: string}[] = [];
	const app = new App({send: (m: {t: string}) => void sent.push(m)} as unknown as LinkSession, {write: () => {}, style: () => ({color: false, width: 80})});
	const a = app.run('mod list');
	app.handle({t: 'done', id: a.id, error: {message: 'bad\x1b[2J', kind: 'usage'}});
	expect(await a.done).toEqual({ok: false, message: 'bad', kind: 'usage'});
	const b = app.run('x');
	const c = app.run('y');
	app.onFresh();
	app.handle({t: 'run.lost', id: c.id});
	expect((await b.done).lost).toBe(true);
	app.handle({t: 'done', id: c.id});
	expect(await c.done).toEqual({ok: true});
});

test('the locked key file: the right passphrase opens it, a wrong one does not; mode 0600', () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), 'yena-ui-'));
	const key = Buffer.alloc(32, 9);
	saveLocked(key, 'correct horse battery', dir);
	expect(loadLocked('correct horse battery', dir)).toEqual(key);
	expect(loadLocked('wrong horse battery', dir)).toBeUndefined();
	expect(statSync(path.join(dir, 'device-key.locked')).mode & 0o777).toBe(0o600);
});

test('the app folder and the key store per platform', () => {
	expect(configDir('darwin', {}, '/h')).toBe('/h/Library/Application Support/yena');
	expect(configDir('linux', {XDG_CONFIG_HOME: '/x'}, '/h')).toBe('/x/yena');
	expect(configDir('linux', {}, '/h')).toBe('/h/.config/yena');
	expect(configDir('win32', {APPDATA: 'C:\\A'}, 'C:\\h')).toContain('yena');
	const ok = () => ({ok: true, out: ''});
	expect(platformStore({dir: '/', platform: 'win32', run: ok, env: {}})).toBe('dpapi');
	expect(platformStore({dir: '/', platform: 'linux', run: ok, env: {DBUS_SESSION_BUS_ADDRESS: 'x'}})).toBe('secret-service');
	expect(platformStore({dir: '/', platform: 'linux', run: ok, env: {}})).toBeUndefined();
	expect(platformStore({dir: '/', platform: 'linux', run: ok, env: {DBUS_SESSION_BUS_ADDRESS: 'x', YENA_UI_KEYSTORE: 'file'}})).toBeUndefined();
});

test('a run line with a secret is never sent and ends as blocked; a blocked answer is sent as cancel', async () => {
	const {LinkSession} = await import('../src/link/session.js');
	const {scanner} = (await import('../protocol/vectors.json')).default as unknown as {scanner: {hits: {parts: string[]; pattern: string}[]}};
	const secret = scanner.hits.find(h => h.pattern === 'github-token')!.parts.join('');
	let app: App | undefined;
	const session = new LinkSession({establish: () => Promise.reject(new Error('offline')), hello: {ui: '0.1.0', platform: 'macos', arch: 'aarch64'}, onMessage: () => {}, onBlocked: (m, p, d) => app?.blocked(m, p, d)});
	const out: string[] = [];
	app = new App(session, {write: t => void out.push(t), style: () => ({color: false, width: 80})});
	const r = app.run(`account add gh --token ${secret}`);
	const d = await r.done;
	expect(d.ok).toBe(false);
	expect(d.kind).toBe('blocked');
	expect(d.message).toContain('github-token');
	expect(d.message).not.toContain(secret);
	// A clean line goes out (kept while offline).
	expect(session.send({t: 'run', id: 'r9', line: 'mod list'})).toBe(true);
	// The secret a prompt asks for passes as an nb reply (lost while offline: false, but not blocked).
	const blocked: string[] = [];
	const s2 = new LinkSession({establish: () => Promise.reject(new Error('offline')), hello: {ui: '0.1.0', platform: 'macos', arch: 'aarch64'}, onMessage: () => {}, onBlocked: (_m, p) => void blocked.push(p)});
	s2.send({t: 'reply', id: 'r1', q: 'q1', value: secret}, {nb: true});
	s2.send({t: 'reply', id: 'r1', q: 'q2', value: secret});
	expect(blocked).toEqual(['github-token']);
});
