import {afterAll, beforeAll, expect, test} from 'bun:test';
import {createHash} from 'node:crypto';
import {createServer, type Server, type Socket} from 'node:net';
import type {AddressInfo} from 'node:net';
import {ALIVE, LinkSession, type Status} from '../src/link/session.js';
import {LinkSocket} from '../src/link/socket.js';

/** A server that takes connections, welcomes a device in plain text and answers pings until told to fall silent (a cut link looks so). */
let silent = false;
let server: Server;
let url = '';
let opened = 0;
const sockets = new Set<Socket>();
const kept = {...ALIVE};

beforeAll(async () => {
	Object.assign(ALIVE, {tickMs: 20, quietMs: 100, answerMs: 150, wakeAnswerMs: 100});
	server = createServer(sock => {
		sockets.add(sock);
		opened++;
		sock.on('error', () => {});
		let ready = false;
		const mute = () => silent && ready;
		sock.on('data', d => {
			if (!ready) {
				const key = /Sec-WebSocket-Key: (\S+)/i.exec(d.toString('latin1'))?.[1] ?? '';
				const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
				sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
				ready = true;
				return;
			}
			if (mute()) return;
			const op = (d[0] as number) & 0x0f;
			if (op === 9) sock.write(Buffer.from([0x8a, 0]));
			if (op === 2) {
				const w = Buffer.from(JSON.stringify({t: 'welcome', api: '0.0.1', session: 'a'.repeat(32), resumed: opened > 1, acked: 0}));
				sock.write(Buffer.concat([Buffer.from([0x82, w.length]), w]));
			}
		});
	});
	await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
	url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
	Object.assign(ALIVE, kept);
	for (const s of sockets) s.destroy();
	server.close();
});

const plain = {encrypt: (b: Buffer) => b, decrypt: (b: Buffer) => b, dueRekey: () => false};

test('a silent connection that still answers stays; one whose other end is gone is dropped and made again', async () => {
	const seen: Status[] = [];
	const s = new LinkSession({
		establish: async () => ({socket: await LinkSocket.open(url, 1000), transport: plain as never, version: 1}),
		hello: {ui: '0.1.0', platform: 'macos', arch: 'aarch64'},
		onMessage: () => {},
		onStatus: x => {
			seen.push(x);
			if (x.state === 'waiting') silent = false;
		},
	});
	await s.start();
	await Bun.sleep(600);
	expect(seen.filter(x => x.state === 'connected').length).toBe(1);
	silent = true;
	const end = Date.now() + 3000;
	while (seen.filter(x => x.state === 'connected').length < 2 && Date.now() < end) await Bun.sleep(20);
	expect(seen.at(-1)).toEqual({state: 'connected', resumed: true, api: '0.0.1'});
	s.stop();
});

test('after the computer slept a wait for the next try ends at once', async () => {
	let tries = 0;
	const s = new LinkSession({
		establish: () => (tries++, Promise.reject(new Error('offline'))),
		hello: {ui: '0.1.0', platform: 'macos', arch: 'aarch64'},
		onMessage: () => {},
		sleep: () => new Promise(() => {}),
	});
	void s.start().catch(() => {});
	await Bun.sleep(60);
	expect(tries).toBe(1);
	const real = Date.now;
	Date.now = () => real() + 60_000;
	try {
		await Bun.sleep(60);
		expect(tries).toBe(2);
	} finally {
		Date.now = real;
		s.stop();
	}
});
