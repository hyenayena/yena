import {chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {currentTarget, latestUrl, older, sha256, verifyManifest, versionUrl, type Manifest, type Target} from './manifest.js';

const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const KEEP = 2;

/**
 * Where an installed app lives (the installers make the same layout):
 * - macOS and Linux: `~/.local/share/yena/versions/<version>/yena`, and `~/.local/bin/yena` a link to the current one;
 * - Windows: `%LOCALAPPDATA%\yena\bin\yena.exe`, the current version itself (a running .exe can be renamed, not replaced).
 */
export type Layout = {kind: 'unix'; versions: string; link: string} | {kind: 'windows'; bin: string; exe: string};

export function layout(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env, home = os.homedir()): Layout {
	if (platform === 'win32') {
		const bin = path.join(env['LOCALAPPDATA'] ?? path.join(home, 'AppData', 'Local'), 'yena', 'bin');
		return {kind: 'windows', bin, exe: path.join(bin, 'yena.exe')};
	}
	return {kind: 'unix', versions: path.join(env['XDG_DATA_HOME'] || path.join(home, '.local', 'share'), 'yena', 'versions'), link: path.join(home, '.local', 'bin', 'yena')};
}

/** Is this process the installed app (not `bun src/cli.ts`, not a copy somewhere else)? */
export function installed(l: Layout, execPath = process.execPath): boolean {
	let real = path.resolve(execPath);
	try {
		real = realpathSync(real);
	} catch {}
	if (l.kind === 'windows') return real.toLowerCase() === l.exe.toLowerCase();
	let versions = l.versions;
	try {
		versions = realpathSync(versions);
	} catch {}
	return real.startsWith(`${versions}${path.sep}`);
}

export type Fetch = (url: string) => Promise<{ok: boolean; status: number; bytes: () => Promise<Uint8Array>}>;
const defaultFetch: Fetch = async url => {
	const r = await fetch(url, {redirect: 'follow', headers: {'user-agent': 'yena-app'}});
	return {ok: r.ok, status: r.status, bytes: async () => new Uint8Array(await r.arrayBuffer())};
};

/** GitHub answers 404 for releases/latest while the repository has no release yet. */
export class NoRelease extends Error {}

async function get(f: Fetch, url: string, max: number): Promise<Uint8Array> {
	const r = await f(url);
	if (r.status === 404 && url === latestUrl('manifest.json')) throw new NoRelease(`${url}: no release`);
	if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
	const b = await r.bytes();
	if (b.length > max) throw new Error(`${url}: larger than expected`);
	return b;
}

/** The newest release's manifest, checked against the release keys. */
export async function latest(f: Fetch = defaultFetch, keys?: readonly string[]): Promise<Manifest> {
	// The manifest first: its 404 (no release yet) is told apart from the other failures.
	const bytes = await get(f, latestUrl('manifest.json'), 64 * 1024);
	const sig = await get(f, latestUrl('manifest.json.sig'), 1024);
	return verifyManifest(bytes, Buffer.from(sig).toString('utf8'), keys);
}

export type UpdateResult = {updated: false; reason: string} | {updated: true; from: string; to: string};

export type UpdateDeps = {
	version: string;
	layout?: Layout;
	fetch?: Fetch;
	keys?: readonly string[];
	target?: Target;
	execPath?: string;
};

/** Downloads, checks and installs the newest version when it is newer; the running app goes on, the next start is new. */
export async function update(d: UpdateDeps): Promise<UpdateResult> {
	const l = d.layout ?? layout();
	if (!installed(l, d.execPath)) return {updated: false, reason: 'this app was not installed by the installer (it runs from somewhere else)'};
	const target = d.target ?? currentTarget();
	if (!target) return {updated: false, reason: 'there is no build for this machine'};
	const f = d.fetch ?? defaultFetch;
	let m: Manifest;
	try {
		m = await latest(f, d.keys);
	} catch (err) {
		if (err instanceof NoRelease) return {updated: false, reason: 'no release of Yena is published yet'};
		throw err;
	}
	if (!older(d.version, m.version)) return {updated: false, reason: `${d.version} is the newest`};
	const file = m.files[target];
	if (!file) return {updated: false, reason: `release ${m.version} has no build for ${target}`};
	const bin = await get(f, versionUrl(m.version, file.name), file.size);
	if (bin.length !== file.size || sha256(bin) !== file.sha256) throw new Error('The downloaded app does not match the signed manifest; nothing was changed');
	if (l.kind === 'windows') {
		const next = `${l.exe}.new`;
		const old = path.join(l.bin, 'yena.old.exe');
		writeFileSync(next, bin);
		rmSync(old, {force: true});
		// The running yena.exe moves aside (Windows allows that), the new one takes its name.
		renameSync(l.exe, old);
		renameSync(next, l.exe);
	} else {
		const dir = path.join(l.versions, m.version);
		mkdirSync(dir, {recursive: true, mode: 0o755});
		const exe = path.join(dir, 'yena');
		const tmp = `${exe}.${process.pid}.tmp`;
		writeFileSync(tmp, bin, {mode: 0o755});
		chmodSync(tmp, 0o755);
		renameSync(tmp, exe);
		const tmpLink = `${l.link}.${process.pid}.tmp`;
		rmSync(tmpLink, {force: true});
		symlinkSync(exe, tmpLink);
		renameSync(tmpLink, l.link);
		prune(l, m.version);
	}
	return {updated: true, from: d.version, to: m.version};
}

/** Keeps the current version and the one before it. */
function prune(l: Extract<Layout, {kind: 'unix'}>, current: string): void {
	const all = readdirSync(l.versions).filter(v => /^\d+\.\d+\.\d+$/.test(v));
	all.sort((a, b) => (older(a, b) ? 1 : older(b, a) ? -1 : 0));
	let kept = 0;
	for (const v of all) {
		if (v === current || kept < KEEP) {
			kept++;
			continue;
		}
		rmSync(path.join(l.versions, v), {recursive: true, force: true});
	}
}

/** The version the link points at (unix). */
export function linkedVersion(l: Layout): string | undefined {
	if (l.kind !== 'unix' || !existsSync(l.link) || !lstatSync(l.link).isSymbolicLink()) return undefined;
	return path.basename(path.dirname(readlinkSync(l.link)));
}

/** Checks in the background at most once a day; resolves with a line to show, or undefined. Never throws. */
export async function backgroundUpdate(d: UpdateDeps & {stateFile: string; now?: number}): Promise<string | undefined> {
	try {
		const now = d.now ?? Date.now();
		let last = 0;
		try {
			last = (JSON.parse(readFileSync(d.stateFile, 'utf8')) as {checked?: number}).checked ?? 0;
		} catch {}
		if (now - last < CHECK_EVERY_MS) return undefined;
		const l = d.layout ?? layout();
		if (!installed(l, d.execPath)) return undefined;
		writeFileSync(d.stateFile, `${JSON.stringify({checked: now})}\n`, {mode: 0o600});
		const r = await update(d);
		return r.updated ? `Yena ${r.to} is installed; it starts next time (now ${r.from})` : undefined;
	} catch {
		return undefined;
	}
}
