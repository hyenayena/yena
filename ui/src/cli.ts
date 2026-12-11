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
import {configDir, ensureDir, readPairing, removePairing, writePairing, type Pairing} from './store/paths.js';
import {backgroundUpdate, update} from './update/updater.js';
import path from 'node:path';
import {holdStdin, readHidden, readLine} from './term/input.js';
import {renderBlocks, sanitize, type Style} from './term/render.js';
import {runShell} from './shell/start.js';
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

  yena                    the console of the server this device is paired with
  yena connect <code>     pair with a server: the code comes from "./yenapi pair" there
  yena run <line…>        run one console line, print its output, exit with its result
  yena status             the server this device is paired with, and whether it answers
  yena forget             remove this device's key and server here (on the server: ./yenapi forget <name>)
  yena update             install the newest version now (it also checks by itself once a day)
  yena --version`;

/** The device key, from the secure store or the locked file (asks for the passphrase). */
async function deviceKey(p: Pairing): Promise<Buffer> {
	if (p.store !== 'file') {
		const key = loadKey(p.store, {dir});
		if (!key) return fail(`The device key is missing from ${storeName(p.store)}: pair again with "yena connect <code>"`);
		return key;
	}
	for (let i = 0; i < 3; i++) {
		const pass = await readHidden('Passphrase of the device key: ');
		if (pass === undefined) return fail('Cancelled');
		const key = loadLocked(pass, dir);
		if (key) return key;
		say('Wrong passphrase', 'warn');
	}
	return fail('Wrong passphrase three times');
}

const storeName = (k: KeyStoreKind): string =>
	({keychain: 'the macOS Keychain', 'secret-service': 'the Secret Service keyring', dpapi: 'the Windows data protection store', file: 'a file locked with your passphrase'})[k];

async function cmdConnect(codeText: string | undefined): Promise<void> {
	if (!codeText) return fail('Usage: yena connect <code>   (the code comes from "./yenapi pair" on the server)', 2);
	let code;
	try {
		code = parseCode(codeText);
	} catch (err) {
		return fail((err as Error).message, 2);
	}
	if (code.expires * 1000 < Date.now()) return fail('This code has expired: make a new one on the server with "./yenapi pair"');
	const old = readPairing(dir);
	if (old) {
		const a = await readLine({prompt: `This device is paired with ${old.url}. Pair with ${code.url} instead? [y/N] `});
		if (!/^\s*y(es)?\s*$/i.test(a ?? '')) return fail('Nothing changed');
	}
	const key = generateKeyPair();
	say(`Pairing with ${code.url}…`, 'muted');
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
	} catch (err) {
		session?.stop();
		return fail((err as Error).message);
	}
	session.stop();
	// The key goes to the secure store when the machine has one; else to a file locked with a passphrase.
	let store: KeyStoreKind | undefined = platformStore({dir});
	if (store && !saveKey(store, key.priv, {dir})) {
		say(`Could not save the key in ${storeName(store)}; using a file locked with a passphrase instead`, 'warn');
		store = undefined;
	}
	if (!store) {
		let pass: string | undefined;
		for (;;) {
			pass = await readHidden('A passphrase for this device key (at least 10 characters): ');
			if (pass === undefined) return fail('Cancelled: the pairing is made on the server but not kept here; forget it there with ./yenapi forget');
			if ([...pass].length < 10) {
				say('Too short', 'warn');
				continue;
			}
			if ((await readHidden('The same passphrase again: ')) === pass) break;
			say('The two do not match', 'warn');
		}
		saveLocked(key.priv, pass, dir);
		store = 'file';
	}
	if (old && old.store !== store) deleteKey(old.store, {dir});
	const words = fingerprint(code.apiPub, key.pub);
	writePairing(dir, {v: 1, url: code.url, apiPub: code.apiPub.toString('base64'), devicePub: key.pub.toString('base64'), fingerprint: words, store, pairedAt: new Date().toISOString()});
	say(`✓ Paired with ${code.url}; the key is in ${storeName(store)}`, 'ok');
	say(`Compare these words with the ones "./yenapi devices" shows on the server:\n  ${words}\nDifferent words: run "./yenapi forget <name>" there and pair again.`);
}

function paired(): Pairing {
	const p = readPairing(dir);
	if (!p) return fail('This device is not paired with a server yet. On the server run "./yenapi pair", then here: yena connect <code>');
	return p;
}

async function openSession(p: Pairing, app: {current?: App}, onStatus: (s: Status) => void): Promise<LinkSession> {
	const priv = await deviceKey(p);
	if (!devicePublic(priv).equals(Buffer.from(p.devicePub, 'base64'))) fail('The stored device key does not match this pairing: pair again with "yena connect <code>"');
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
function localCommands(session: LinkSession, app: App, p: Pairing): Command[] {
	return [
		{
			name: 'status',
			description: 'The server this app is paired with and the connection',
			usage: 'status',
			agent: 'safe',
			run: (_a, ctx) =>
				ctx.print(
					[
						`Server:       ${p.url}${session.api ? ` (yenapi ${session.api})` : ''}`,
						`Connection:   ${session.connected ? 'connected' : 'reconnecting'}`,
						`Fingerprint:  ${p.fingerprint}`,
						`Paired:       ${p.pairedAt.slice(0, 10)}`,
						`App:          Yena ${VERSION} · ${dir}`,
					].join('\n'),
				),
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
		{
			name: 'chat',
			description: 'Talk to the assistant (for now in the plain chat; its full view comes next)',
			usage: 'chat [new|continue]',
			args: [{name: 'new|continue', description: 'Start a new chat, or continue the last one (the default)', optional: true}],
			agent: 'deny',
			run: async (a, ctx) => {
				const fresh = a[0] === 'new';
				// Opening is buffered: a refusal shows in this console; an open chat takes the terminal with what it printed.
				let buffered = '';
				let write = (x: string) => void (buffered += x);
				const chat = new ChatClient(session, {write: x => write(x), style});
				app.onChat = m => chat.handle(m);
				try {
					if (!(await chat.open(fresh))) {
						ctx.print(sanitize(buffered).replace(/\n+$/, ''));
						return;
					}
					const go = async () => {
						write = x => void process.stdout.write(x);
						write(buffered);
						const release = holdStdin();
						try {
							await chat.run();
						} finally {
							release();
						}
					};
					await (ctx.suspend ? ctx.suspend(go) : go());
				} finally {
					app.onChat = undefined;
				}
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
	let notice: ((text: string, detail?: string) => void) | undefined;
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
	say(`Connecting to ${p.url}…`, 'muted');
	try {
		await session.start();
	} catch (err) {
		return fail((err as Error).message);
	}
	ensureDir(dir);
	const {reload} = await runShell({
		session,
		app,
		dir,
		local: localCommands(session, app, p),
		ready: n => {
			notice = n;
			void backgroundUpdate({version: VERSION, stateFile: path.join(dir, 'update.json')}).then(note => note && n(note));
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
	const p = readPairing(dir);
	if (!p) return say('Not paired. On the server run "./yenapi pair", then here: yena connect <code>');
	say(`Server:       ${p.url}\nPaired:       ${p.pairedAt.slice(0, 10)}\nFingerprint:  ${p.fingerprint}\nKey:          ${storeName(p.store)}\nApp folder:   ${dir}`);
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

async function cmdForget(): Promise<void> {
	const p = readPairing(dir);
	if (!p) return say('This device is not paired');
	const a = await readLine({prompt: `Remove this device's key and ${p.url} from this machine? [y/N] `});
	if (!/^\s*y(es)?\s*$/i.test(a ?? '')) return say('Nothing changed');
	deleteKey(p.store, {dir});
	removePairing(dir);
	say('Removed here. On the server, end its access too: ./yenapi forget <name>  (./yenapi devices lists the names)', 'ok');
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
	case undefined:
		await cmdConsole();
		break;
	case 'connect':
		await cmdConnect(rest.join(''));
		break;
	case 'run':
		await cmdRun(rest.join(' '));
		break;
	case 'status':
		await cmdStatus();
		break;
	case 'forget':
		await cmdForget();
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
