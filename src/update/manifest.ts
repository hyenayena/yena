import {createHash, createPublicKey, verify} from 'node:crypto';
import {RELEASE_KEYS} from './release-key.js';

/** Where releases are published: GitHub releases of the yena repository. */
export const RELEASES = 'https://github.com/hyenayena/yena/releases';
export const latestUrl = (file: string): string => `${RELEASES}/latest/download/${file}`;
export const versionUrl = (version: string, file: string): string => `${RELEASES}/download/ui-v${version}/${file}`;

export const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'linux-x64-musl', 'linux-arm64-musl', 'windows-x64'] as const;
export type Target = (typeof TARGETS)[number];

export type ManifestFile = {name: string; sha256: string; size: number};
export type Manifest = {v: 1; version: string; date: string; files: Partial<Record<Target, ManifestFile>>};

const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const NAME = /^yena-[a-z0-9-]{3,40}(\.exe)?$/;
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');

/** Is the running C library musl (Alpine)? */
function isMusl(): boolean {
	const report = (process.report?.getReport?.() ?? {}) as {header?: {glibcVersionRuntime?: string}};
	return !report.header?.glibcVersionRuntime;
}

/** This machine's build, or undefined when there is none for it. */
export function currentTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch, musl: () => boolean = isMusl): Target | undefined {
	const a = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x64' : undefined;
	if (!a) return undefined;
	if (platform === 'darwin') return `darwin-${a}`;
	if (platform === 'win32') return a === 'x64' ? 'windows-x64' : undefined;
	if (platform === 'linux') return musl() ? `linux-${a}-musl` : `linux-${a}`;
	return undefined;
}

/** a < b for x.y.z versions. */
export function older(a: string, b: string): boolean {
	const pa = a.split('.').map(Number);
	const pb = b.split('.').map(Number);
	for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
	return false;
}

/**
 * Checks the manifest's signature with the release keys built into this app, then its shape. A manifest that
 * fails is never used: an update comes only from whoever holds the release key, not from whoever can upload.
 */
export function verifyManifest(bytes: Uint8Array, sigBase64: string, keys: readonly string[] = RELEASE_KEYS): Manifest {
	if (keys.length === 0) throw new Error('This build has no release key: it does not update itself');
	const sig = Buffer.from(sigBase64.trim(), 'base64');
	const ok = keys.some(k => {
		try {
			const key = createPublicKey({key: Buffer.concat([ED25519_SPKI, Buffer.from(k, 'base64')]), format: 'der', type: 'spki'});
			return verify(null, bytes, key, sig);
		} catch {
			return false;
		}
	});
	if (!ok) throw new Error('The release manifest is not signed with the release key');
	const m = JSON.parse(Buffer.from(bytes).toString('utf8')) as Manifest;
	if (m.v !== 1 || typeof m.version !== 'string' || !SEMVER.test(m.version) || typeof m.files !== 'object' || m.files === null) throw new Error('The release manifest is damaged');
	for (const [t, f] of Object.entries(m.files)) {
		if (!TARGETS.includes(t as Target) || !f || !NAME.test(f.name) || !/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size <= 0 || f.size > 512 * 1024 * 1024) throw new Error('The release manifest is damaged');
	}
	return m;
}

export const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
