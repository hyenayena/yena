#!/usr/bin/env bun
import pkg from '../package.json';
import {App, lineIo} from './app.js';
import {ChatClient} from './chat.js';
import {connect, devicePublic, LinkError, pair} from './link/handshake.js';
import {LinkSession, type Status} from './link/session.js';
import {generateKeyPair} from './noise/primitives.js';
import {parseCode} from './protocol/code.js';
import {fingerprint} from './protocol/fingerprint.js';
import {deleteKey, loadKey, loadLocked, platformStore, saveKey, saveLocked, type KeyStoreKind} from './store/keys.js';
import {configDir, currentServer, ensureDir, findServer, nameFor, readServers, validName, writeServers, type Pairing} from './store/paths.js';
import {ctxIo} from './shell/io.js';
import {randomBytes} from 'node:crypto';
import {backgroundUpdate, update} from './update/updater.js';
import path from 'node:path';
import {holdStdin, readHidden, readLine} from './term/input.js';
import {renderBlocks, sanitize, type Style} from './term/render.js';
import {runShell} from './shell/start.js';
import {notifyOn, setNotify, showNotice} from './shell/notify.js';
import {createBannerNotes} from '../.modules/core/src/kit/banner.js';
import type {Command} from './api.js';

const VERSION = pkg.version;
const dir = configDir();
const style = (): Style => ({color: process.stdout.isTTY === true && !process.env['NO_COLOR'], width: process.stdout.columns ?? 80});
const say = (text: string, tone?: 'muted' | 'error' | 'ok' | 'warn' | 'accent'): void => void process.stdout.write(`${renderBlocks([{kind: 'text', text, ...(tone && {tone})}], style()).join('\n')}\n`);
const fail = (text: string, code = 1): never => {
	process.stderr.write(`${text}\n`);
	process.exit(code);
};

const platform = (): string => (process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux');
const arch = (): string => (process.arch === 'arm64' ? 'aarch64' : 'x86_64');
const hello = {ui: VERSION, platform: platform(), arch: arch()};

const USAGE = `yena ${VERSION}: the app of a Yena server

  yena                    the console of the current server
  yena connect [name]     pair with a server: paste the code "./yenapi pair" made there (hidden, kept in no history);
                          it becomes the current server, named after its address unless you name it
  yena servers            the servers this device is paired with
  yena use <name>         make another of them the current server (in the console: server use <name>)
  yena run <line…>        run one console line on the current server, print its output, exit with its result
  yena status             the current server, and whether it answers
  yena forget [name]      remove this device's key for a server here (the current one when unnamed);
                          on the server: ./yenapi forget <device>
  yena update             install the newest version now (it also checks by itself once a day)
  yena --version`;

/** The device key, from the secure store or the locked file (asks for the passphrase). */
async function deviceKey(p: Pairing): Promise<Buffer> {
	if (p.store !== 'file') {
		const key = loadKey(p.store, {dir, slot: p.slot});
		if (!key) return fail(`The device key is missing from ${storeName(p.store)}: pair again with "yena connect"`);
		return key;
	}
	for (let i = 0; i < 3; i++) {
		const pass = await readHidden(`Passphrase of the device key for ${p.name}: `);
		if (pass === undefined) return fail('Cancelled');
		const key = loadLocked(pass, dir, p.slot);
		if (key) return key;
		say('Wrong passphrase', 'warn');
	}
	return fail('Wrong passphrase three times');
}

const storeName = (k: KeyStoreKind): string =>
	({keychain: 'the macOS Keychain', 'secret-service': 'the Secret Service keyring', dpapi: 'the Windows data protection store', file: 'a file locked with your passphrase'})[k];

/** How pairing talks to the user: the terminal before the console starts, or the console's panel. */
type PairUi = {
	secret: (label: string) => Promise<string | undefined>;
	confirm: (question: string) => Promise<boolean>;
	note: (text: string) => void;
};

/**
 * Pairs this device with the server `codeText` names, with a new device key of its own; the server becomes the
 * current one. Pairing again with a server already here replaces that pairing (after asking). Throws to refuse.
 */
async function pairWith(codeText: string, ui: PairUi, wanted?: string): Promise<Pairing> {
	let code: ReturnType<typeof parseCode>;
	try {
		code = parseCode(codeText);
	} catch (err) {
		throw new Error(`Not a pairing code: ${(err as Error).message}`);
	}
	if (code.expires * 1000 < Date.now()) throw new Error('This code has expired: make a new one on the server with "./yenapi pair"');
	const servers = readServers(dir);
	const same = servers.servers.find(p => p.url === code.url);
	if (same && !(await ui.confirm(`This device is already paired with ${same.name} (${same.url}). Pair again, in place of that pairing?`))) throw new Error('Nothing changed');
	const others = servers.servers.filter(p => p !== same).map(p => p.name);
	const name = wanted?.toLowerCase() ?? same?.name ?? nameFor(code.url, others);
	if (!validName(name)) throw new Error(`"${wanted}" cannot name a server: lowercase letters, digits, . _ - (up to 40)`);
	if (others.includes(name)) throw new Error(`Another server here is named ${name}: pick another name`);
	const key = generateKeyPair();
	ui.note(`Pairing with ${code.url}…`);
	let session: LinkSession | undefined;
	try {
		let first = true;
		session = new LinkSession({
			establish: () => {
				if (!first) throw new LinkError('The connection dropped while pairing: make a new code and try again', true);
				first = false;
				return pair(code, key.priv);
			},
			hello,
			onMessage: () => {},
		});
		await session.start();
	} finally {
		session?.stop();
	}
	// The key goes to the secure store when the machine has one; else to a file locked with a passphrase.
	const slot = randomBytes(4).toString('hex');
	let store: KeyStoreKind | undefined = platformStore({dir});
	if (store && !saveKey(store, key.priv, {dir, slot})) {
		ui.note(`Could not save the key in ${storeName(store)}; using a file locked with a passphrase instead`);
		store = undefined;
	}
	if (!store) {
		let pass: string | undefined;
		for (;;) {
			pass = await ui.secret('A passphrase for this device key (at least 10 characters): ');
			if (pass === undefined) throw new Error('Cancelled: the pairing is made on the server but not kept here; forget it there with ./yenapi forget');
			if ([...pass].length < 10) {
				ui.note('Too short');
				continue;
			}
			if ((await ui.secret('The same passphrase again: ')) === pass) break;
			ui.note('The two do not match');
		}
		saveLocked(key.priv, pass, dir, slot);
		store = 'file';
	}
	if (same) deleteKey(same.store, {dir, slot: same.slot});
	const p: Pairing = {v: 1, name, url: code.url, apiPub: code.apiPub.toString('base64'), devicePub: key.pub.toString('base64'), fingerprint: fingerprint(code.apiPub, key.pub), store, slot, pairedAt: new Date().toISOString()};
	writeServers(dir, {v: 1, current: name, servers: [...servers.servers.filter(x => x !== same), p]});
	return p;
}

const pairedNote = (p: Pairing): string =>
	`Compare these words with the ones "./yenapi devices" shows on the server:\n  ${p.fingerprint}\nDifferent words: run "./yenapi forget <device>" there and pair again.`;

async function cmdConnect(args: string[]): Promise<void> {
	// `yena connect <code>` of old still works; the code is asked otherwise (a code on the command line stays in the shell's history).
	let codeText = args.find(a => /^YL1/i.test(a));
	const wanted = args.find(a => a !== codeText);
	if (!codeText) codeText = (await readHidden('Pairing code from "./yenapi pair": ', '*'))?.trim();
	if (!codeText) return fail('No code: on the server run "./yenapi pair", then here: yena connect', 2);
	let p: Pairing;
	try {
		p = await pairWith(
			codeText,
			{
				secret: label => readHidden(label),
				confirm: async q => /^\s*y(es)?\s*$/i.test((await readLine({prompt: `${q} [y/N] `})) ?? ''),
				note: t => say(t, 'muted'),
			},
			wanted,
		);
	} catch (err) {
		return fail((err as Error).message);
	}
	say(`✓ Paired with ${p.url} as ${p.name}, now the current server; the key is in ${storeName(p.store)}`, 'ok');
	say(pairedNote(p));
}

function paired(): Pairing {
	const s = readServers(dir);
	const p = currentServer(s);
	if (p) return p;
	if (s.servers.length === 0) return fail('This device is not paired with a server yet. On the server run "./yenapi pair", then here: yena connect');
	return fail(`No current server: pick one with yena use <name> (${s.servers.map(x => x.name).join(', ')})`);
}

/** The servers, one a line, the current one marked. */
function serverList(): string {
	const s = readServers(dir);
	if (s.servers.length === 0) return 'No servers yet. On a server run "./yenapi pair", then: yena connect (in the console: server add)';
	const cur = currentServer(s)?.name;
	const w = Math.max(...s.servers.map(p => p.name.length));
	return s.servers.map(p => `${p.name === cur ? '●' : ' '} ${p.name.padEnd(w)}  ${p.url}  · paired ${p.pairedAt.slice(0, 10)}`).join('\n');
}

/** Makes `name` the current server; the reason it cannot, or undefined. */
function useServer(name: string): string | undefined {
	const s = readServers(dir);
	const p = findServer(s, name);
	if (!p) return `No server named ${name} here (${s.servers.map(x => x.name).join(', ') || 'none'})`;
	writeServers(dir, {...s, current: p.name});
	return undefined;
}

/** Removes the server and its device key here; when it was the current one, the first left becomes current. */
function forgetServer(p: Pairing): void {
	const s = readServers(dir);
	deleteKey(p.store, {dir, slot: p.slot});
	const servers = s.servers.filter(x => x.name !== p.name);
	const current = s.current === p.name ? servers[0]?.name : s.current;
	writeServers(dir, {v: 1, ...(current && {current}), servers});
}

async function openSession(p: Pairing, app: {current?: App}, onStatus: (s: Status) => void): Promise<LinkSession> {
	const priv = await deviceKey(p);
	if (!devicePublic(priv).equals(Buffer.from(p.devicePub, 'base64'))) fail('The stored device key does not match this pairing: pair again with "yena connect"');
	const apiPub = Buffer.from(p.apiPub, 'base64');
	const session = new LinkSession({
		establish: () => connect(p.url, apiPub, priv),
		hello,
		onMessage: m => app.current?.handle(m),
		onFresh: () => app.current?.onFresh(),
		onBlocked: (m, pattern, dir) => app.current?.blocked(m, pattern, dir),
		onStatus,
	});
	return session;
}

async function cmdRun(line: string): Promise<void> {
	if (line.trim() === '') return fail('Usage: yena run <line…>', 2);
	const holder: {current?: App} = {};
	const session = await openSession(paired(), holder, s => {
		if (s.state === 'waiting' && s.ms > 0) process.stderr.write(`${s.reason}; trying again…\n`);
	});
	const app = new App(session, lineIo(t => process.stdout.write(t), style));
	holder.current = app;
	try {
		await session.start();
	} catch (err) {
		return fail((err as Error).message);
	}
	const {id, done} = app.run(line);
	const onInt = () => app.cancel(id);
	process.on('SIGINT', onInt);
	const d = await done;
	process.off('SIGINT', onInt);
	await app.settled();
	session.stop();
	if (!d.ok) {
		process.stderr.write(`${d.message ?? 'Failed'}\n`);
		process.exit(d.kind === 'usage' ? 2 : 1);
	}
	process.exit(0);
}

/** The app's own commands in the Ink console. */
function localCommands(session: LinkSession, app: App, p: Pairing, restart: () => void): Command[] {
	const names = () => readServers(dir).servers.map(x => x.name);
	return [
		{
			name: 'server',
			description: 'The servers this app is paired with: list them, switch, pair another, forget one',
			usage: 'server [use <name> | add [name] | rename <name> <new> | forget <name>]',
			agent: 'deny',
			subcommands: [
				{name: 'use', usage: 'server use <name>', description: 'Switch to another server: the console starts again connected to it'},
				{name: 'add', usage: 'server add [name]', description: 'Pair with another server: paste the code "./yenapi pair" made there (hidden)'},
				{name: 'rename', usage: 'server rename <name> <new>', description: 'Rename a server here (only on this device)'},
				{name: 'forget', usage: 'server forget <name>', description: "Remove this device's key for a server (not the one connected now); on the server: ./yenapi forget <device>"},
			],
			run: async (args, ctx) => {
				const [sub, a, b] = args;
				const io = ctxIo(ctx);
				const switchTo = (name: string) => {
					const why = useServer(name);
					if (why) throw new Error(why);
					restart();
					ctx.exit();
				};
				if (!sub || sub === 'list') return ctx.print(serverList());
				if (sub === 'use') {
					if (!a) {
						const pick = await io.prompt({kind: 'choice', label: 'Switch to', choices: names().filter(n => n !== p.name)});
						if (pick) switchTo(pick);
						return;
					}
					if (a.toLowerCase() === p.name) return ctx.print(`Already on ${p.name}`);
					return switchTo(a);
				}
				if (sub === 'add') {
					const code = (await io.prompt({kind: 'secret', label: 'Pairing code from "./yenapi pair"'}))?.trim();
					if (!code) return ctx.print('Nothing changed');
					const added = await pairWith(code, {secret: label => io.prompt({kind: 'secret', label}), confirm: async q => (await io.ask(q)) === true, note: t => ctx.print(t)}, a);
					// pairWith made it the current server: this console stays on the one it is connected to until a switch.
					const back = useServer(p.name);
					if (back) throw new Error(back);
					ctx.print(`✓ Paired with ${added.url} as ${added.name}; the key is in ${storeName(added.store)}\n${pairedNote(added)}`);
					if ((await io.ask(`Switch to ${added.name} now?`)) === true) switchTo(added.name);
					return;
				}
				if (sub === 'rename') {
					if (!a || !b) throw new Error('Usage: server rename <name> <new>');
					const s = readServers(dir);
					const x = findServer(s, a);
					if (!x) throw new Error(`No server named ${a} here`);
					const to = b.toLowerCase();
					if (!validName(to)) throw new Error(`"${b}" cannot name a server: lowercase letters, digits, . _ - (up to 40)`);
					if (findServer(s, to)) throw new Error(`Another server here is named ${to}`);
					writeServers(dir, {...s, ...(s.current === x.name && {current: to}), servers: s.servers.map(y => (y === x ? {...y, name: to} : y))});
					if (x.name === p.name) p.name = to;
					return ctx.print(`${x.name} is now ${to}`);
				}
				if (sub === 'forget') {
					if (!a) throw new Error('Usage: server forget <name>');
					const x = findServer(readServers(dir), a);
					if (!x) throw new Error(`No server named ${a} here`);
					if (x.name === p.name) throw new Error(`The console is connected to ${x.name}: switch to another server first (server use <name>), or exit and run yena forget ${x.name}`);
					if ((await io.ask(`Remove the device key for ${x.name} (${x.url}) from this machine?`)) !== true) return ctx.print('Nothing changed');
					forgetServer(x);
					return ctx.print(`Removed ${x.name} here. On that server, end its access too: ./yenapi forget <device>  (./yenapi devices lists them)`);
				}
				throw new Error(`Unknown: server ${sub}. server use <name>, server add [name], server rename <name> <new>, server forget <name>`);
			},
		},
		{
			name: 'status',
			description: 'The server this app is paired with and the connection',
			usage: 'status',
			agent: 'safe',
			run: (_a, ctx) =>
				ctx.print(
					[
						`Server:       ${p.name} · ${p.url}${session.api ? ` (yenapi ${session.api})` : ''}`,
						`Connection:   ${session.connected ? 'connected' : 'reconnecting'}`,
						`Fingerprint:  ${p.fingerprint}`,
						`Paired:       ${p.pairedAt.slice(0, 10)}`,
						`App:          Yena ${VERSION} · ${dir}`,
					].join('\n'),
				),
		},
		{
			name: 'notify',
			description: 'Notifications of this computer when the chat is ready or waits for you and the window is not in front',
			usage: 'notify [on | off | test]',
			agent: 'deny',
			run: (args, ctx) => {
				const [sub] = args;
				if (args.length > 1 || (sub !== undefined && !['on', 'off', 'test'].includes(sub))) throw new Error('Usage: notify [on | off | test]');
				if (sub === 'test') {
					showNotice('Yena', 'Notifications work');
					return ctx.print('Sent one. Nothing came? Allow notifications for your terminal (or Script Editor) in the system settings');
				}
				if (sub !== undefined) setNotify(dir, sub === 'on');
				ctx.print(`Notifications are ${notifyOn(dir) ? 'on' : 'off'}`);
			},
		},
		{
			name: 'update',
			description: 'Install the newest version of this app (it starts next time)',
			usage: 'update',
			agent: 'deny',
			run: async (_a, ctx) => {
				const r = await update({version: VERSION});
				ctx.print(r.updated ? `Updated ${r.from} → ${r.to}; it starts next time` : `Not updated: ${r.reason}`);
			},
		},
	];
}

async function cmdConsole(): Promise<void> {
	const p = paired();
	if (process.stdin.isTTY && process.stdout.isTTY && process.env['YENA_UI_LINE'] !== '1') return cmdShell(p);
	const holder: {current?: App} = {};
	let shownDrop = false;
	let stopped: string | undefined;
	const session = await openSession(p, holder, s => {
		if (s.state === 'waiting' && !shownDrop) {
			shownDrop = true;
			say(`${s.reason}; reconnecting…`, 'warn');
		} else if (s.state === 'connected' && shownDrop) {
			shownDrop = false;
			say(s.resumed ? 'Reconnected' : 'Reconnected (a new session: what ran meanwhile shows from here)', 'ok');
		} else if (s.state === 'stopped') {
			stopped = s.error.message;
			say(s.error.message, 'error');
		}
	});
	const app = new App(session, lineIo(t => process.stdout.write(t), style));
	holder.current = app;
	app.onNotice = n => say(n.detail ? `${n.text} (${n.detail})` : n.text, n.alert ? 'warn' : 'accent');
	say(`Connecting to ${p.url}…`, 'muted');
	try {
		await session.start();
	} catch (err) {
		return fail((err as Error).message);
	}
	say(`Yena ${VERSION} · server ${session.api} · ${p.url}  (exit to leave)`, 'muted');
	ensureDir(dir);
	void backgroundUpdate({version: VERSION, stateFile: path.join(dir, 'update.json')}).then(note => note && say(note, 'ok'));
	void app.requestCatalog();
	const history: string[] = [];
	for (;;) {
		if (stopped) process.exit(1);
		const line = await readLine({prompt: style().color ? '\x1b[36myena›\x1b[0m ' : 'yena› ', history, completer: l => app.complete(l)});
		if (line === undefined) {
			say('(exit to leave)', 'muted');
			continue;
		}
		const t = line.trim();
		if (t === '') continue;
		if (t === 'exit' || t === 'quit') break;
		const chatLine = /^chat(?:\s+(new|continue))?$/.exec(t);
		if (chatLine) {
			const chat = new ChatClient(session, {write: x => process.stdout.write(x), style});
			app.onChat = m => chat.handle(m);
			if (await chat.open(chatLine[1] === 'new')) await chat.run();
			app.onChat = undefined;
			continue;
		}
		if (t === 'clear') {
			process.stdout.write('\x1b[2J\x1b[H');
			continue;
		}
		if (!session.connected) say('Not connected: the line goes out when the connection is back', 'muted');
		const {id, done} = app.run(t);
		let interrupts = 0;
		let detach: (() => void) | undefined;
		const detached = new Promise<void>(r => (detach = r));
		const onInt = () => {
			if (app.inTerminal) return;
			interrupts++;
			if (interrupts === 1) {
				app.cancel(id);
				say('(cancelling; Ctrl-C again to stop waiting)', 'muted');
			} else detach?.();
		};
		process.on('SIGINT', onInt);
		const d = await Promise.race([done, detached.then(() => undefined)]);
		process.off('SIGINT', onInt);
		await app.settled();
		if (d && !d.ok) say(d.message ?? 'Failed', d.lost ? 'warn' : 'error');
		if (t.split(/\s+/)[0] === 'mod') void app.requestCatalog();
	}
	session.stop();
	process.exit(0);
}

async function cmdShell(p: Pairing): Promise<void> {
	const holder: {current?: App} = {};
	let notice: ((text: string, detail?: string, needs?: boolean) => void) | undefined;
	let away = false;
	const session = await openSession(p, holder, s => {
		if (s.state === 'waiting' && !away) {
			away = true;
			notice?.(`${s.reason}; reconnecting…`);
		} else if (s.state === 'connected' && away) {
			away = false;
			notice?.(s.resumed ? 'Reconnected' : 'Reconnected (a new session: what ran meanwhile shows from here)');
		} else if (s.state === 'stopped') {
			notice?.(s.error.message, 'The app cannot reach the server any more; exit and start it again');
		}
	});
	const app = new App(session, lineIo(t => process.stdout.write(t), style));
	holder.current = app;
	// Updates offered at the start (the server's report, the app's own) go in the banner; later notices wait until the
	// console can show them.
	const bannerNotes = createBannerNotes();
	const early: {text: string; detail?: string; needs?: true}[] = [];
	app.onNotice = ({text, detail, alert, needs}) => {
		const n = {text, ...(needs && {needs}), ...(detail !== undefined && {detail})};
		if (alert) bannerNotes.add(n);
		else if (notice) notice(text, detail, needs);
		else early.push(n);
	};
	say(`Connecting to ${p.name} (${p.url})…`, 'muted');
	try {
		await session.start();
	} catch (err) {
		return fail(`${(err as Error).message}\n(another server: yena servers, then yena use <name>)`);
	}
	ensureDir(dir);
	const {reload} = await runShell({
		session,
		app,
		dir,
		local: restart => localCommands(session, app, p, restart),
		bannerNotes,
		ready: n => {
			notice = n;
			for (const e of early.splice(0)) n(e.text, e.detail, e.needs);
			void backgroundUpdate({version: VERSION, stateFile: path.join(dir, 'update.json')}).then(note => note && bannerNotes.add({text: note}));
		},
	});
	session.stop();
	if (reload) {
		// The same app again: a new connection, the server's commands read anew.
		const argv = process.argv[0] === process.execPath && process.argv[1] && !process.argv[1].startsWith('/$bunfs') ? process.argv.slice(0, 2) : [process.execPath];
		// This process lets go of the terminal: every key is the new app's.
		process.stdin.removeAllListeners('readable');
		process.stdin.removeAllListeners('data');
		if (process.stdin.isTTY) process.stdin.setRawMode(false);
		process.stdin.pause();
		const child = Bun.spawn([...argv], {stdio: ['inherit', 'inherit', 'inherit']});
		process.exit(await child.exited);
	}
	process.exit(0);
}

async function cmdStatus(): Promise<void> {
	const s = readServers(dir);
	const p = currentServer(s);
	if (!p) return say(s.servers.length ? `No current server: yena use <name>\n${serverList()}` : 'Not paired. On the server run "./yenapi pair", then here: yena connect');
	say(`Server:       ${p.name} · ${p.url}\nPaired:       ${p.pairedAt.slice(0, 10)}\nFingerprint:  ${p.fingerprint}\nKey:          ${storeName(p.store)}\nApp folder:   ${dir}`);
	if (s.servers.length > 1) say(`Others:       ${s.servers.filter(x => x !== p).map(x => x.name).join(', ')}`, 'muted');
	const holder: {current?: App} = {};
	const session = await openSession(p, holder, () => {});
	try {
		await Promise.race([session.start(), new Promise((_, rej) => setTimeout(() => rej(new Error('no answer within 15 s')), 15_000))]);
		say(`Answers:      yes (yenapi ${session.api})`, 'ok');
	} catch (err) {
		say(`Answers:      no: ${(err as Error).message}`, 'warn');
	}
	session.stop();
	process.exit(0);
}

async function cmdForget(name: string | undefined): Promise<void> {
	const s = readServers(dir);
	const p = name ? findServer(s, name) : currentServer(s);
	if (!p) return say(name ? `No server named ${name} here\n${serverList()}` : s.servers.length ? `Which one? yena forget <name>\n${serverList()}` : 'This device is not paired');
	const a = await readLine({prompt: `Remove this device's key for ${p.name} (${p.url}) from this machine? [y/N] `});
	if (!/^\s*y(es)?\s*$/i.test(a ?? '')) return say('Nothing changed');
	forgetServer(p);
	say('Removed here. On the server, end its access too: ./yenapi forget <device>  (./yenapi devices lists them)', 'ok');
	const left = currentServer(readServers(dir));
	if (left) say(`The current server is now ${left.name}`, 'muted');
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
	case undefined:
		await cmdConsole();
		break;
	case 'connect':
		await cmdConnect(rest);
		break;
	case 'servers':
		say(serverList());
		break;
	case 'use': {
		if (!rest[0]) fail(`Usage: yena use <name>\n${serverList()}`, 2);
		const why = useServer(rest[0]!);
		if (why) fail(why);
		say(`The current server is now ${rest[0]!.toLowerCase()}`, 'ok');
		break;
	}
	case 'run':
		await cmdRun(rest.join(' '));
		break;
	case 'status':
		await cmdStatus();
		break;
	case 'forget':
		await cmdForget(rest[0]);
		break;
	case 'update':
		try {
			const r = await update({version: VERSION});
			say(r.updated ? `Updated ${r.from} → ${r.to}; it starts next time` : `Not updated: ${r.reason}`, r.updated ? 'ok' : 'muted');
		} catch (err) {
			fail(`The update failed: ${(err as Error).message}`);
		}
		break;
	case '--version':
	case '-v':
		console.log(VERSION);
		break;
	case '--help':
	case '-h':
	case 'help':
		console.log(USAGE);
		break;
	default:
		fail(`Unknown: ${cmd}\n\n${USAGE}`, 2);
}
