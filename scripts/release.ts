#!/usr/bin/env bun
/**
 * Releases of the yena app.
 *
 *   bun scripts/release.ts keygen    make the release key (once): the private half outside the repository
 *   bun scripts/release.ts build     build every target into dist/release/<version>/, write and sign manifest.json
 *
 * GitHub Actions runs build and publishes on a tag ui-v<version> on main (.github/workflows/release.yml); by hand: a GitHub
 * release tagged ui-v<version> on hyenayena/yena with every file of dist/release/<version>/ (the binaries,
 * manifest.json, manifest.json.sig, install.sh, install.ps1).
 * The release key's private half: $YENA_RELEASE_KEY, default ~/.config/yena-release/release-key.pem (mode 0600).
 */
import {createPrivateKey, createPublicKey, generateKeyPairSync, sign} from 'node:crypto';
import {chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pkg from '../package.json';
import {sha256, TARGETS, verifyManifest, type Manifest, type Target} from '../src/update/manifest.js';
import {RELEASE_KEYS} from '../src/update/release-key.js';
import {buildApp} from './build.js';

const root = path.resolve(import.meta.dir, '..');
const keyFile = process.env['YENA_RELEASE_KEY'] ?? path.join(os.homedir(), '.config', 'yena-release', 'release-key.pem');

const bunTarget = (t: Target): string => `bun-${t}`;
const fileName = (t: Target): string => `yena-${t}${t.startsWith('windows') ? '.exe' : ''}`;

function keygen(): void {
	if (existsSync(keyFile)) throw new Error(`${keyFile} exists; a second key would split the releases`);
	const {privateKey, publicKey} = generateKeyPairSync('ed25519');
	mkdirSync(path.dirname(keyFile), {recursive: true, mode: 0o700});
	writeFileSync(keyFile, privateKey.export({format: 'pem', type: 'pkcs8'}), {mode: 0o600, flag: 'wx'});
	const raw = publicKey.export({format: 'der', type: 'spki'}).subarray(12).toString('base64');
	console.log(`The private key: ${keyFile} (keep it; back it up somewhere safe; never commit it).`);
	console.log(`Its public half, for src/update/release-key.ts:\n  '${raw}'`);
}

function loadKey() {
	if (!existsSync(keyFile)) throw new Error(`No release key at ${keyFile}: bun scripts/release.ts keygen`);
	if ((statSync(keyFile).mode & 0o077) !== 0) throw new Error(`${keyFile} can be read by others: chmod 600 it`);
	const key = createPrivateKey(readFileSync(keyFile));
	const raw = createPublicKey(key).export({format: 'der', type: 'spki'}).subarray(12).toString('base64');
	if (!RELEASE_KEYS.includes(raw)) throw new Error(`The key at ${keyFile} is not in src/update/release-key.ts: apps built now could not check its signature. Add '${raw}'`);
	return key;
}

async function build(): Promise<void> {
	const key = loadKey();
	if (Bun.spawnSync(['bun', path.join(root, 'scripts', 'modules.ts')], {stdout: 'inherit', stderr: 'inherit'}).exitCode !== 0) throw new Error('The modules built into the app are not at their locked commits');
	const version = pkg.version;
	const out = path.join(root, 'dist', 'release', version);
	mkdirSync(out, {recursive: true});
	const files: Manifest['files'] = {};
	for (const t of TARGETS) {
		const name = fileName(t);
		const outfile = path.join(out, name);
		try {
			await buildApp({outfile, target: bunTarget(t)});
		} catch (err) {
			throw new Error(`The ${t} build failed: ${(err as Error).message}`);
		}
		const bytes = readFileSync(outfile);
		files[t] = {name, sha256: sha256(bytes), size: bytes.length};
	}
	const manifest: Manifest = {v: 1, version, date: new Date().toISOString(), files};
	const bytes = Buffer.from(`${JSON.stringify(manifest, null, '\t')}\n`);
	const sig = sign(null, bytes, key).toString('base64');
	verifyManifest(bytes, sig);
	writeFileSync(path.join(out, 'manifest.json'), bytes);
	writeFileSync(path.join(out, 'manifest.json.sig'), `${sig}\n`);
	for (const f of ['install.sh', 'install.ps1']) copyFileSync(path.join(root, f), path.join(out, f));
	chmodSync(path.join(out, 'install.sh'), 0o755);
	console.log(`Release ${version} in ${out}: publish every file there as GitHub release ui-v${version} on hyenayena/yena.`);
}

const cmd = process.argv[2];
try {
	if (cmd === 'keygen') keygen();
	else if (cmd === 'build') await build();
	else {
		console.error('Usage: bun scripts/release.ts keygen | build');
		process.exit(2);
	}
} catch (err) {
	console.error((err as Error).message);
	process.exit(1);
}
