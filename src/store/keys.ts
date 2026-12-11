import {createCipheriv, createDecipheriv, randomBytes, scryptSync} from 'node:crypto';
import {existsSync, readFileSync, rmSync} from 'node:fs';
import path from 'node:path';
import {writePrivate} from './paths.js';

/** Where the device's private key lives: the platform's secure store, or a file locked with a passphrase. */
export type KeyStoreKind = 'keychain' | 'secret-service' | 'dpapi' | 'file';

const SERVICE = 'yena-link';
// Each server has its own device key, kept under its slot; the empty slot is the one key of an app from before
// several servers (its names stay as they were, so an update keeps working with it).
const account = (slot = ''): string => (slot ? `device-${slot}` : 'device');
const dpapiFile = (slot = ''): string => (slot ? `device-key-${slot}.dpapi` : 'device-key.dpapi');
const lockedFile = (slot = ''): string => (slot ? `device-key-${slot}.locked` : 'device-key.locked');
// scrypt N=2^17, r=8, p=1: about 0.3 s and 128 MiB, so a stolen file is slow to guess.
const KDF = {N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024} as const;

type Run = (cmd: string[], input?: string) => {ok: boolean; out: string};

export const run: Run = (cmd, input) => {
	try {
		const r = Bun.spawnSync(cmd, {stdin: input === undefined ? 'ignore' : Buffer.from(input), stdout: 'pipe', stderr: 'pipe'});
		return {ok: r.exitCode === 0, out: r.stdout.toString()};
	} catch {
		return {ok: false, out: ''};
	}
};

export type KeyStoreDeps = {dir: string; slot?: string; platform?: NodeJS.Platform; run?: Run; env?: Record<string, string | undefined>};

/** The secure store this machine offers, if any (the file is the fallback, chosen by the caller). */
export function platformStore(deps: KeyStoreDeps): Exclude<KeyStoreKind, 'file'> | undefined {
	const platform = deps.platform ?? process.platform;
	const exec = deps.run ?? run;
	const env = deps.env ?? process.env;
	if (env['YENA_UI_KEYSTORE'] === 'file') return undefined;
	if (platform === 'darwin') return existsSync('/usr/bin/security') ? 'keychain' : undefined;
	if (platform === 'win32') return 'dpapi';
	if (env['DBUS_SESSION_BUS_ADDRESS'] && exec(['secret-tool', '--version']).ok) return 'secret-service';
	return undefined;
}

const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/** Saves the key; false when the store refused it (then the caller falls back to the file). */
export function saveKey(kind: Exclude<KeyStoreKind, 'file'>, key: Uint8Array, deps: KeyStoreDeps): boolean {
	const exec = deps.run ?? run;
	const b64 = Buffer.from(key).toString('base64');
	if (kind === 'keychain') {
		// Through `security -i` on stdin: the key never appears in a process list.
		return exec(['/usr/bin/security', '-i'], `add-generic-password -U -s ${SERVICE} -a ${account(deps.slot)} -l "Yena device key" -w ${b64}\n`).ok && loadKey(kind, deps)?.equals(Buffer.from(key)) === true;
	}
	if (kind === 'secret-service') return exec(['secret-tool', 'store', '--label=Yena device key', 'service', SERVICE, 'account', account(deps.slot)], b64).ok;
	const file = path.join(deps.dir, dpapiFile(deps.slot));
	const script = `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $p=[Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'); [IO.File]::WriteAllBytes(${psQuote(file)},$p)`;
	return exec(['powershell', '-NoProfile', '-NonInteractive', '-Command', script], b64).ok;
}

export function loadKey(kind: Exclude<KeyStoreKind, 'file'>, deps: KeyStoreDeps): Buffer | undefined {
	const exec = deps.run ?? run;
	let out: {ok: boolean; out: string};
	if (kind === 'keychain') out = exec(['/usr/bin/security', 'find-generic-password', '-s', SERVICE, '-a', account(deps.slot), '-w']);
	else if (kind === 'secret-service') out = exec(['secret-tool', 'lookup', 'service', SERVICE, 'account', account(deps.slot)]);
	else {
		const file = path.join(deps.dir, dpapiFile(deps.slot));
		if (!existsSync(file)) return undefined;
		const script = `Add-Type -AssemblyName System.Security; $p=[IO.File]::ReadAllBytes(${psQuote(file)}); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($p,$null,'CurrentUser'))`;
		out = exec(['powershell', '-NoProfile', '-NonInteractive', '-Command', script]);
	}
	if (!out.ok) return undefined;
	const key = Buffer.from(out.out.trim(), 'base64');
	return key.length === 32 ? key : undefined;
}

export function deleteKey(kind: KeyStoreKind, deps: KeyStoreDeps): void {
	const exec = deps.run ?? run;
	if (kind === 'keychain') exec(['/usr/bin/security', 'delete-generic-password', '-s', SERVICE, '-a', account(deps.slot)]);
	else if (kind === 'secret-service') exec(['secret-tool', 'clear', 'service', SERVICE, 'account', account(deps.slot)]);
	else rmSync(path.join(deps.dir, kind === 'dpapi' ? dpapiFile(deps.slot) : lockedFile(deps.slot)), {force: true});
}

type Locked = {v: 1; kdf: 'scrypt'; N: number; r: number; p: number; salt: string; iv: string; data: string; tag: string};

/** The fallback: the key in a file, AES-256-GCM under a key scrypt makes from the passphrase. */
export function saveLocked(key: Uint8Array, passphrase: string, dir: string, slot = ''): void {
	const salt = randomBytes(16);
	const iv = randomBytes(12);
	const k = scryptSync(passphrase.normalize('NFC'), salt, 32, KDF);
	const c = createCipheriv('aes-256-gcm', k, iv);
	c.setAAD(Buffer.from('yena device key v1'));
	const data = Buffer.concat([c.update(key), c.final()]);
	const locked: Locked = {v: 1, kdf: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString('base64'), iv: iv.toString('base64'), data: data.toString('base64'), tag: c.getAuthTag().toString('base64')};
	writePrivate(path.join(dir, lockedFile(slot)), `${JSON.stringify(locked)}\n`);
}

/** The key, or undefined for a wrong passphrase; throws when the file is missing or damaged. */
export function loadLocked(passphrase: string, dir: string, slot = ''): Buffer | undefined {
	const raw = JSON.parse(readFileSync(path.join(dir, lockedFile(slot)), 'utf8')) as Locked;
	if (raw.v !== 1 || raw.kdf !== 'scrypt' || raw.N > 1 << 20 || raw.r > 16 || raw.p > 4) throw new Error('The locked key file is damaged');
	const k = scryptSync(passphrase.normalize('NFC'), Buffer.from(raw.salt, 'base64'), 32, {N: raw.N, r: raw.r, p: raw.p, maxmem: KDF.maxmem * 4});
	const d = createDecipheriv('aes-256-gcm', k, Buffer.from(raw.iv, 'base64'));
	d.setAAD(Buffer.from('yena device key v1'));
	d.setAuthTag(Buffer.from(raw.tag, 'base64'));
	try {
		return Buffer.concat([d.update(Buffer.from(raw.data, 'base64')), d.final()]);
	} catch {
		return undefined;
	}
}
