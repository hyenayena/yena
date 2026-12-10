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

/** What the app knows about its server; the device key itself is in `store`. */
export type Pairing = {
	v: 1;
	url: string;
	/** The server's static key, base64: pinned at pairing. */
	apiPub: string;
	devicePub: string;
	fingerprint: string;
	store: KeyStoreKind;
	pairedAt: string;
};

const FILE = 'server.json';

export function readPairing(dir: string): Pairing | undefined {
	let text: string;
	try {
		if (!lstatSync(path.join(dir, FILE)).isFile()) throw new Error(`${FILE} is not a plain file`);
		text = readFileSync(path.join(dir, FILE), 'utf8');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw err;
	}
	const p = JSON.parse(text) as Pairing;
	if (p.v !== 1 || typeof p.url !== 'string' || Buffer.from(p.apiPub, 'base64').length !== 32) throw new Error(`${path.join(dir, FILE)} is damaged: pair again with "yena connect <code>"`);
	return p;
}

export const writePairing = (dir: string, p: Pairing): void => writePrivate(path.join(dir, FILE), `${JSON.stringify(p, null, '\t')}\n`);
export const removePairing = (dir: string): void => rmSync(path.join(dir, FILE), {force: true});
