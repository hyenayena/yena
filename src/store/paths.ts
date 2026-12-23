import {chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {KeyStoreKind} from './keys.js';

/** The app's own folder: never a project folder, never the server's data. */
export function configDir(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env, home = os.homedir()): string {
	// For tests and a second copy of the app; the app itself needs no environment variable.
	if (env['YENA_UI_DIR']) return path.resolve(env['YENA_UI_DIR']);
	if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'yena');
	if (platform === 'win32') return path.join(env['APPDATA'] ?? path.join(home, 'AppData', 'Roaming'), 'yena');
	return path.join(env['XDG_CONFIG_HOME'] || path.join(home, '.config'), 'yena');
}

/** Where the app puts files the user gets from a chat (a generated picture). */
export const downloadsDir = (home = os.homedir()): string => path.join(home, 'Downloads', 'Yena');

export function ensureDir(dir: string): void {
	mkdirSync(dir, {recursive: true, mode: 0o700});
	if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
	if (process.platform !== 'win32') chmodSync(dir, 0o700);
}

/** Writes a file only the user can read, atomically. */
export function writePrivate(file: string, text: string): void {
	ensureDir(path.dirname(file));
	const tmp = `${file}.${process.pid}.tmp`;
	rmSync(tmp, {force: true});
	writeFileSync(tmp, text, {mode: 0o600, flag: 'wx'});
	renameSync(tmp, file);
}

/** What the app knows about one server; the device key for it is in `store`, under `slot`. */
export type Pairing = {
	v: 1;
	/** What the user calls it: yena use <name>. */
	name: string;
	url: string;
	/** The server's static key, base64: pinned at pairing. */
	apiPub: string;
	devicePub: string;
	fingerprint: string;
	store: KeyStoreKind;
	/** Where the device key is kept in the store: '' is the one key of an app from before several servers. */
	slot: string;
	pairedAt: string;
};

/** Every server this device is paired with, and the one the app opens. */
export type Servers = {v: 1; current?: string; servers: Pairing[]};

const FILE = 'servers.json';
/** The one server of an app from before several servers: read once, then kept in servers.json. */
const OLD_FILE = 'server.json';
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export const validName = (name: string): boolean => NAME.test(name);

function readPlain(file: string): string | undefined {
	try {
		if (!lstatSync(file).isFile()) throw new Error(`${file} is not a plain file`);
		return readFileSync(file, 'utf8');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw err;
	}
}

function checked(p: Pairing, file: string): Pairing {
	if (p.v !== 1 || typeof p.url !== 'string' || !validName(p.name) || typeof p.slot !== 'string' || Buffer.from(p.apiPub, 'base64').length !== 32) {
		throw new Error(`${file} is damaged: pair again with "yena connect"`);
	}
	return p;
}

export function readServers(dir: string): Servers {
	const file = path.join(dir, FILE);
	const text = readPlain(file);
	if (text !== undefined) {
		const s = JSON.parse(text) as Servers;
		if (s.v !== 1 || !Array.isArray(s.servers)) throw new Error(`${file} is damaged: pair again with "yena connect"`);
		s.servers.forEach(p => checked(p, file));
		return s;
	}
	const old = readPlain(path.join(dir, OLD_FILE));
	if (old === undefined) return {v: 1, servers: []};
	const p = JSON.parse(old) as Omit<Pairing, 'name' | 'slot'>;
	const one = checked({...p, name: nameFor(p.url, []), slot: ''}, path.join(dir, OLD_FILE));
	const s: Servers = {v: 1, current: one.name, servers: [one]};
	writeServers(dir, s);
	rmSync(path.join(dir, OLD_FILE), {force: true});
	return s;
}

export const writeServers = (dir: string, s: Servers): void => writePrivate(path.join(dir, FILE), `${JSON.stringify(s, null, '\t')}\n`);

/** The server the app opens: the current one, or the only one. */
export function currentServer(s: Servers): Pairing | undefined {
	return s.servers.find(p => p.name === s.current) ?? (s.servers.length === 1 ? s.servers[0] : undefined);
}

export const findServer = (s: Servers, name: string): Pairing | undefined => s.servers.find(p => p.name === name.toLowerCase());

/** A name for a server at `url` that none of `taken` has: its host (yena.example.com), then host-2, host-3… */
export function nameFor(url: string, taken: readonly string[]): string {
	let base: string;
	try {
		base = new URL(url).hostname.toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 36);
	} catch {
		base = '';
	}
	if (!validName(base)) base = 'server';
	let name = base;
	for (let i = 2; taken.includes(name); i++) name = `${base}-${i}`;
	return name;
}
