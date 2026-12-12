import {expect, test} from 'bun:test';
import {generateKeyPairSync, sign} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {currentTarget, older, sha256, verifyManifest, type Manifest} from '../src/update/manifest.js';
import {installed, layout, update, type Fetch, type Layout} from '../src/update/updater.js';

const keys = () => {
	const {privateKey, publicKey} = generateKeyPairSync('ed25519');
	return {privateKey, pub: publicKey.export({format: 'der', type: 'spki'}).subarray(12).toString('base64')};
};

function release(version: string, bin: Uint8Array, k = keys()) {
	const m: Manifest = {v: 1, version, date: '2026-12-11T00:00:00Z', files: {'linux-x64': {name: 'yena-linux-x64', sha256: sha256(bin), size: bin.length}}};
	const bytes = Buffer.from(JSON.stringify(m));
	return {bytes, sig: sign(null, bytes, k.privateKey).toString('base64'), pub: k.pub, k};
}

test('only a manifest signed with a release key is taken; a changed byte or another key is refused', () => {
	const r = release('0.2.0', Buffer.from('bin'));
	expect(verifyManifest(r.bytes, r.sig, [r.pub]).version).toBe('0.2.0');
	const changed = Buffer.from(r.bytes);
	changed[10] = changed[10]! ^ 1;
	expect(() => verifyManifest(changed, r.sig, [r.pub])).toThrow(/not signed/);
	expect(() => verifyManifest(r.bytes, r.sig, [keys().pub])).toThrow(/not signed/);
	expect(() => verifyManifest(r.bytes, r.sig, [])).toThrow(/no release key/);
});

test('versions, targets and the installed layout', () => {
	expect(older('0.1.0', '0.1.1')).toBe(true);
	expect(older('0.10.0', '0.9.9')).toBe(false);
	expect(older('1.0.0', '1.0.0')).toBe(false);
	expect(currentTarget('linux', 'x64', () => true)).toBe('linux-x64-musl');
	expect(currentTarget('darwin', 'arm64')).toBe('darwin-arm64');
	expect(currentTarget('win32', 'arm64')).toBeUndefined();
	const l = layout('linux', {}, '/h');
	expect(l).toEqual({kind: 'unix', versions: '/h/.local/share/yena/versions', link: '/h/.local/bin/yena'});
	expect(installed(l, '/h/.local/share/yena/versions/0.1.0/yena')).toBe(true);
	expect(installed(l, '/usr/local/bin/bun')).toBe(false);
});

function fakeHome(version: string) {
	const home = mkdtempSync(path.join(os.tmpdir(), 'yena-upd-'));
	const l: Layout = {kind: 'unix', versions: path.join(home, 'versions'), link: path.join(home, 'bin', 'yena')};
	const dir = path.join(l.versions, version);
	mkdirSync(dir, {recursive: true});
	mkdirSync(path.dirname(l.link), {recursive: true});
	writeFileSync(path.join(dir, 'yena'), 'old');
	symlinkSync(path.join(dir, 'yena'), l.link);
	return {l, exe: path.join(dir, 'yena')};
}

const serve = (files: Record<string, Uint8Array | string>): Fetch => async url => {
	const name = url.split('/').slice(-2).join('/');
	const body = files[name] ?? files[url.split('/').at(-1)!];
	return {ok: body !== undefined, status: body === undefined ? 404 : 200, bytes: async () => Buffer.from(body ?? '')};
};

test('an update installs the newer version beside the old one and moves the link; the running app is untouched', async () => {
	const bin = Buffer.from('new binary');
	const r = release('0.3.0', bin);
	const h = fakeHome('0.2.0');
	const f = serve({'download/manifest.json': r.bytes, 'download/manifest.json.sig': r.sig, 'ui-v0.3.0/yena-linux-x64': bin});
	const res = await update({version: '0.2.0', layout: h.l, fetch: f, keys: [r.pub], target: 'linux-x64', execPath: h.exe});
	expect(res).toEqual({updated: true, from: '0.2.0', to: '0.3.0'});
	expect(readlinkSync(h.l.link)).toBe(path.join(h.l.versions, '0.3.0', 'yena'));
	expect(readFileSync(path.join(h.l.versions, '0.3.0', 'yena'), 'utf8')).toBe('new binary');
	expect(readFileSync(h.exe, 'utf8')).toBe('old');
	expect(await update({version: '0.3.0', layout: h.l, fetch: f, keys: [r.pub], target: 'linux-x64', execPath: path.join(h.l.versions, '0.3.0', 'yena')})).toEqual({updated: false, reason: '0.3.0 is the newest'});
});

test('a binary that does not match the signed manifest is not installed; an app run from elsewhere does not update', async () => {
	const r = release('0.3.0', Buffer.from('good'));
	const h = fakeHome('0.2.0');
	const f = serve({'download/manifest.json': r.bytes, 'download/manifest.json.sig': r.sig, 'ui-v0.3.0/yena-linux-x64': Buffer.from('evil')});
	await expect(update({version: '0.2.0', layout: h.l, fetch: f, keys: [r.pub], target: 'linux-x64', execPath: h.exe})).rejects.toThrow(/does not match/);
	expect(readlinkSync(h.l.link)).toBe(h.exe);
	expect(existsSync(path.join(h.l.versions, '0.3.0', 'yena'))).toBe(false);
	const other = await update({version: '0.2.0', layout: h.l, fetch: f, keys: [r.pub], target: 'linux-x64', execPath: '/usr/local/bin/bun'});
	expect(other.updated).toBe(false);
});

test('old versions are pruned: the current one and the one before stay', async () => {
	const h = fakeHome('0.1.0');
	for (const v of ['0.2.0', '0.3.0']) mkdirSync(path.join(h.l.versions, v));
	const bin = Buffer.from('x');
	const r = release('0.4.0', bin);
	const f = serve({'download/manifest.json': r.bytes, 'download/manifest.json.sig': r.sig, 'ui-v0.4.0/yena-linux-x64': bin});
	await update({version: '0.1.0', layout: h.l, fetch: f, keys: [r.pub], target: 'linux-x64', execPath: h.exe});
	expect(['0.1.0', '0.2.0', '0.3.0', '0.4.0'].filter(v => existsSync(path.join(h.l.versions, v)))).toEqual(['0.3.0', '0.4.0']);
});

test('a repository without a release is no failure: nothing to update; other HTTP errors still fail', async () => {
	const h = fakeHome('0.2.0');
	expect(await update({version: '0.2.0', layout: h.l, fetch: serve({}), target: 'linux-x64', execPath: h.exe})).toEqual({updated: false, reason: 'no release of Yena is published yet'});
	const down: Fetch = async () => ({ok: false, status: 503, bytes: async () => new Uint8Array()});
	await expect(update({version: '0.2.0', layout: h.l, fetch: down, target: 'linux-x64', execPath: h.exe})).rejects.toThrow(/HTTP 503/);
});
