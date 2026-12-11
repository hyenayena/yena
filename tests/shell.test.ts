import {expect, test} from 'bun:test';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import type {CommandContext} from '../src/api.js';
import {App, type RunIo} from '../src/app.js';
import type {LinkSession} from '../src/link/session.js';
import {doneError, lineOf, LOCAL_NAMES, remoteCommands, replaceRemote} from '../src/shell/remote.js';
import type {Command} from '../src/api.js';

test('a remote command line is quoted as the console reads it back', () => {
	expect(lineOf('rules', ['add', 'a b', '"x', '--name=v'])).toBe('rules add "a b" "\\"x" --name=v');
	expect(lineOf('echo', [''])).toBe('echo ""');
});

test('the catalogue becomes core commands; core\'s own names stay the app\'s', async () => {
	const lines: string[] = [];
	const cmds = remoteCommands(
		[
			{name: 'help', description: 'server help'},
			{name: 'settings', description: 'server settings'},
			{name: 'account', description: 'Accounts', usage: 'account …', agent: 'safe', args: [{name: 'x', description: 'X', optional: true}], subs: [{name: 'secret', aliases: ['sec'], usage: 'account secret', description: 'S', subs: [], args: [], options: [{name: '--json', description: 'J'}], notes: []}], options: [], notes: ['n']},
			{name: 42},
		],
		async line => void lines.push(line),
	);
	expect(cmds.map(c => c.name)).toEqual(['account']);
	expect([...LOCAL_NAMES].every(n => !cmds.some(c => c.name === n))).toBe(true);
	const a = cmds[0]!;
	expect(a.agent).toBe('safe');
	expect(a.args).toEqual([{name: 'x', description: 'X', optional: true}]);
	expect(a.subcommands?.[0]).toMatchObject({name: 'secret', aliases: ['sec'], options: [{name: '--json', description: 'J'}]});
	await a.run(['secret', 'gh token'], {} as CommandContext);
	expect(lines).toEqual(['account secret "gh token"']);
	expect(a.autostart).toBeUndefined();
});

test('a command the server marks autostart runs when the console starts (the chat opens, as in the monolith)', () => {
	const cmds = remoteCommands([{name: 'chat', description: 'Chat', autostart: true}, {name: 'web', description: 'Web', autostart: 'yes'}], async () => {});
	expect(cmds.map(c => [c.name, c.autostart])).toEqual([['chat', true], ['web', undefined]]);
});

test('a failed run becomes core\'s command error with its kind', () => {
	expect(doneError({ok: false, kind: 'usage', message: 'Usage: x'})).toMatchObject({kind: 'usage', message: 'Usage: x'});
	expect(doneError({ok: false, kind: 'blocked', message: 'stopped'})).toMatchObject({kind: 'failed', message: 'stopped'});
	expect(doneError({ok: false})).toMatchObject({kind: 'failed', message: 'Failed'});
});

function recordingIo(name: string, log: string[]): RunIo {
	return {
		print: t => void log.push(`${name} print ${t}`),
		styled: () => {},
		note: t => void log.push(`${name} note ${t}`),
		ask: async () => true,
		prompt: async () => undefined,
		edit: async () => undefined,
		clipboard: () => true,
		terminal: async session => {
			log.push(`${name} terminal`);
			await session();
			log.push(`${name} terminal done`);
		},
	};
}

test('a terminal goes to the run that asked for it (its view steps aside), and gives stdin back after', async () => {
	const sent: {t: string}[] = [];
	const log: string[] = [];
	const app = new App({send: (m: {t: string}) => void sent.push(m)} as unknown as LinkSession, recordingIo('default', log));
	const r1 = app.run('terminal', recordingIo('run', log));
	const other = () => {};
	process.stdin.on('readable', other);
	app.handle({t: 'term', id: 't1', op: 'open', run: r1.id});
	await Bun.sleep(10);
	expect(log).toEqual(['run terminal']);
	expect(process.stdin.listeners('readable')).not.toContain(other);
	expect(sent.some(m => m.t === 'term.size')).toBe(true);
	app.handle({t: 'term.exit', id: 't1', code: 0});
	await Bun.sleep(10);
	expect(log).toEqual(['run terminal', 'run terminal done']);
	expect(process.stdin.listeners('readable')).toContain(other);
	process.stdin.off('readable', other);
});

test('src/api.ts is yenapi\'s api.ts (when YENAPI_DIR names a checkout)', () => {
	const dir = process.env['YENAPI_DIR'];
	if (!dir) return;
	const ours = readFileSync(path.join(import.meta.dir, '..', 'src', 'api.ts'), 'utf8').split('\n').slice(2).join('\n');
	expect(ours).toBe(readFileSync(path.join(dir, 'src', 'api.ts'), 'utf8'));
});

test('after a module change the server commands are replaced in place, core\'s own keep their places', () => {
	const c = (name: string) => ({name, description: name, run: () => {}}) as Command;
	const help = c('help');
	const exit = c('exit');
	const old = [c('mod'), c('gemini')];
	const list = [help, ...old, exit];
	const same = list;
	const next = [c('mod'), c('grok')];
	replaceRemote(list, old, next);
	expect(list).toBe(same);
	expect(list.map(x => x.name)).toEqual(['help', 'mod', 'grok', 'exit']);
	replaceRemote(list, next, []);
	expect(list.map(x => x.name)).toEqual(['help', 'exit']);
	replaceRemote(list, [], [c('mod')]);
	expect(list.map(x => x.name)).toEqual(['help', 'exit', 'mod']);
});

test('leaving the app cancels the runs still going on the server', () => {
	const sent: {t: string; id?: string}[] = [];
	const app = new App({send: (m: {t: string}) => void sent.push(m)} as unknown as LinkSession, recordingIo('default', []));
	const a = app.run('dev check');
	const b = app.run('mod list');
	app.handle({t: 'done', id: b.id});
	app.cancelAll();
	expect(sent.filter(m => m.t === 'cancel')).toEqual([{t: 'cancel', id: a.id}]);
});
