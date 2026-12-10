import {expect, test} from 'bun:test';
import vectors from '../protocol/vectors.json';
import {CONNECT_PROTOCOL, HandshakeState, PAIR_PROTOCOL} from '../src/noise/handshake-state.js';
import {publicOf} from '../src/noise/primitives.js';
import {Transport} from '../src/noise/transport.js';
import {encodeCode, parseCode} from '../src/protocol/code.js';
import {fingerprint, words} from '../src/protocol/fingerprint.js';

type Vector = {
	protocol_name: string;
	init_prologue: string;
	init_static: string;
	init_ephemeral: string;
	init_remote_static?: string;
	init_psks?: string[];
	resp_static: string;
	resp_ephemeral: string;
	handshake_hash: string;
	messages: {payload: string; ciphertext: string}[];
};
const hex = (s: string) => Buffer.from(s, 'hex');
const noise = (vectors as unknown as {noise: Vector[]}).noise;

test('the vectors cover both link protocols', () => {
	expect(noise.map(v => v.protocol_name).sort()).toEqual([CONNECT_PROTOCOL, PAIR_PROTOCOL].sort());
});

for (const v of noise) {
	test(`${v.protocol_name} matches the shared vector byte for byte under Bun`, () => {
		const common = {protocol: v.protocol_name, prologue: hex(v.init_prologue), ...(v.init_psks && {psk: hex(v.init_psks[0] as string)})};
		const init = new HandshakeState({...common, initiator: true, staticKey: hex(v.init_static), ephemeral: hex(v.init_ephemeral), ...(v.init_remote_static && {remoteStatic: hex(v.init_remote_static)})});
		const resp = new HandshakeState({...common, initiator: false, staticKey: hex(v.resp_static), ephemeral: hex(v.resp_ephemeral)});
		let i = 0;
		for (; !init.finished; i++) {
			const m = v.messages[i]!;
			const [w, r] = i % 2 === 0 ? [init, resp] : [resp, init];
			const out = w.writeMessage(hex(m.payload));
			expect(out.toString('hex')).toBe(m.ciphertext);
			expect(r.readMessage(out).toString('hex')).toBe(m.payload);
		}
		expect(init.handshakeHash.toString('hex')).toBe(v.handshake_hash);
		expect(resp.rs?.toString('hex')).toBe(publicOf(hex(v.init_static)).toString('hex'));
		const [is, ir] = init.split();
		const [rs, rr] = resp.split();
		const a = new Transport(is, ir, resp.rs as Buffer);
		const b = new Transport(rs, rr, Buffer.alloc(32));
		for (; i < v.messages.length; i++) {
			const m = v.messages[i]!;
			const [w, r] = i % 2 === 0 ? [a, b] : [b, a];
			const c = w.encrypt(hex(m.payload));
			expect(c.toString('hex')).toBe(m.ciphertext);
			expect(r.decrypt(c).toString('hex')).toBe(m.payload);
		}
	});
}

test('the code and fingerprint vectors match byte for byte', () => {
	const v = vectors as unknown as {code: {apiPub: string; psk: string; id: string; expires: number; url: string; code: string}; fingerprint: {apiPub: string; uiPub: string; words: string}};
	const p = {apiPub: hex(v.code.apiPub), psk: hex(v.code.psk), id: hex(v.code.id), expires: v.code.expires, url: v.code.url};
	expect(encodeCode(p)).toBe(v.code.code);
	expect(parseCode(v.code.code)).toEqual(p);
	expect(fingerprint(hex(v.fingerprint.apiPub), hex(v.fingerprint.uiPub))).toBe(v.fingerprint.words);
	expect(words().length).toBe(256);
});

test('the scanner vectors: every hit is found with its pattern id, no miss is', async () => {
	const {scanText} = await import('../src/protocol/scan.js');
	const s = (vectors as unknown as {scanner: {hits: {parts: string[]; pattern: string}[]; misses: string[]}}).scanner;
	for (const h of s.hits) expect(scanText(`x ${h.parts.join('')} y`)).toBe(h.pattern);
	for (const m of s.misses) expect(scanText(m)).toBeUndefined();
});
