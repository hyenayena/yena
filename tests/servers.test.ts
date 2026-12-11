import {expect, test} from 'bun:test';
import {existsSync, mkdtempSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadLocked, saveLocked} from '../src/store/keys.js';
import {currentServer, findServer, nameFor, readServers, writeServers, type Pairing} from '../src/store/paths.js';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'yena-servers-'));
const apiPub = Buffer.alloc(32, 7).toString('base64');
const server = (name: string, url: string, slot = 'aabbccdd'): Pairing => ({v: 1, name, url, apiPub, devicePub: apiPub, fingerprint: 'a b c d e f', store: 'file', slot, pairedAt: '2026-12-11T00:00:00.000Z'});

test('the one server of an older app becomes the current server, its key where it was', () => {
	const dir = tmp();
	writeFileSync(path.join(dir, 'server.json'), JSON.stringify({v: 1, url: 'wss://yena.example.com/ui', apiPub, devicePub: apiPub, fingerprint: 'w', store: 'keychain', pairedAt: 'x'}));
	const s = readServers(dir);
	expect(s.current).toBe('yena.example.com');
	expect(s.servers).toHaveLength(1);
	expect(s.servers[0]).toMatchObject({name: 'yena.example.com', slot: '', store: 'keychain'});
	expect(existsSync(path.join(dir, 'server.json'))).toBe(false);
	expect(readServers(dir)).toEqual(s);
});

test('no servers yet', () => {
	const s = readServers(tmp());
	expect(s.servers).toEqual([]);
	expect(currentServer(s)).toBeUndefined();
});

test('the current server, or the only one', () => {
	const dir = tmp();
	const a = server('a', 'wss://a.example/ui');
	const b = server('b', 'ws://localhost/ui', '11223344');
	writeServers(dir, {v: 1, current: 'b', servers: [a, b]});
	expect(currentServer(readServers(dir))?.name).toBe('b');
	expect(currentServer({v: 1, servers: [a, b]})).toBeUndefined();
	expect(currentServer({v: 1, servers: [a]})?.name).toBe('a');
	expect(findServer(readServers(dir), 'B')?.url).toBe('ws://localhost/ui');
});

test('a server is named after its host, and never as another is', () => {
	expect(nameFor('wss://Yena.Example.com/ui', [])).toBe('yena.example.com');
	expect(nameFor('ws://localhost/ui', ['localhost'])).toBe('localhost-2');
	expect(nameFor('ws://localhost/ui', ['localhost', 'localhost-2'])).toBe('localhost-3');
	expect(nameFor('ws://[::1]:8080/ui', [])).toBe('1');
	expect(nameFor('not a url', [])).toBe('server');
});

test('a damaged list is refused', () => {
	const dir = tmp();
	writeFileSync(path.join(dir, 'servers.json'), JSON.stringify({v: 1, servers: [{...server('a', 'wss://a/ui'), name: 'Bad Name'}]}));
	expect(() => readServers(dir)).toThrow(/damaged/);
});

test('each server keeps its own locked key', () => {
	const dir = tmp();
	const k1 = Buffer.alloc(32, 1);
	const k2 = Buffer.alloc(32, 2);
	saveLocked(k1, 'correct horse battery', dir, 'aaaa0001');
	saveLocked(k2, 'correct horse battery', dir, 'aaaa0002');
	expect(loadLocked('correct horse battery', dir, 'aaaa0001')).toEqual(k1);
	expect(loadLocked('correct horse battery', dir, 'aaaa0002')).toEqual(k2);
	expect(existsSync(path.join(dir, 'device-key-aaaa0001.locked'))).toBe(true);
	expect(existsSync(path.join(dir, 'device-key.locked'))).toBe(false);
});
