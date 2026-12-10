import {CONNECT_PROTOCOL, HandshakeState, PAIR_PROTOCOL} from '../noise/handshake-state.js';
import {publicOf} from '../noise/primitives.js';
import {Transport} from '../noise/transport.js';
import type {Pairing} from '../protocol/code.js';
import {buildHello, prologue, VERSION_MAX, VERSION_MIN} from '../protocol/hello.js';
import {LinkSocket} from './socket.js';

const STEP_MS = 10_000;
export const CLOSE = {auth: 4001, version: 4002, protocol: 4003, replaced: 4004, forgotten: 4005} as const;

/** Why a connection could not be made; `final` ones need the user (pair again, update the app), the rest are retried. */
export class LinkError extends Error {
	constructor(
		message: string,
		readonly final: boolean,
		readonly code?: number,
	) {
		super(message);
	}
}

export const closeMessage = (code: number | undefined): LinkError => {
	if (code === CLOSE.auth) return new LinkError('The server does not know this device any more: pair it again with "yena connect <code>" (on the server: ./yenapi pair)', true, code);
	if (code === CLOSE.forgotten) return new LinkError('The server forgot this device: pair it again with "yena connect <code>" (on the server: ./yenapi pair)', true, code);
	if (code === CLOSE.version) return new LinkError('This app and the server speak different protocol versions: update the older one', true, code);
	if (code === CLOSE.replaced) return new LinkError('Another yena on this device connected to the server and took over', true, code);
	return new LinkError(`The server closed the connection${code ? ` (${code})` : ''}`, false, code);
};

export type Established = {socket: LinkSocket; transport: Transport; version: number};

async function open(url: string, mode: 'pair' | 'connect', id?: Uint8Array): Promise<{socket: LinkSocket; hello: Buffer; version: number}> {
	let socket: LinkSocket;
	try {
		socket = await LinkSocket.open(url, STEP_MS);
	} catch (err) {
		throw new LinkError((err as Error).message, false);
	}
	const hello = buildHello(mode, id);
	socket.send(hello);
	const v = await socket.next(STEP_MS);
	if (!v) {
		socket.close();
		throw socket.closeCode ? closeMessage(socket.closeCode) : new LinkError('The server did not answer the hello', false);
	}
	const version = v[0] as number;
	if (v.length !== 1 || version < VERSION_MIN || version > VERSION_MAX) {
		socket.close(CLOSE.protocol);
		throw new LinkError('The server answered the hello with something else', false);
	}
	return {socket, hello, version};
}

async function read(socket: LinkSocket): Promise<Buffer> {
	const m = await socket.next(STEP_MS);
	if (!m) {
		socket.close();
		throw socket.closeCode ? closeMessage(socket.closeCode) : new LinkError('The server stopped answering during the handshake', false);
	}
	return m;
}

/** Pairs with the code: XXpsk3, and the server's key must be the key in the code. */
export async function pair(code: Pairing, devicePriv: Uint8Array): Promise<Established> {
	const {socket, hello, version} = await open(code.url, 'pair', code.id);
	try {
		const hs = new HandshakeState({protocol: PAIR_PROTOCOL, initiator: true, prologue: prologue(hello, version), staticKey: devicePriv, psk: code.psk});
		socket.send(hs.writeMessage(Buffer.alloc(0)));
		hs.readMessage(await read(socket));
		if (!hs.rs || !hs.rs.equals(code.apiPub)) throw new LinkError('The server answered with a key other than the one in the code: someone may be in between. Nothing was paired', true);
		socket.send(hs.writeMessage(Buffer.alloc(0)));
		const [send, recv] = hs.split();
		return {socket, transport: new Transport(send, recv, hs.rs), version};
	} catch (err) {
		socket.close(CLOSE.auth);
		if (err instanceof LinkError) throw err;
		throw new LinkError('The pairing handshake failed: the code may be used, expired or mistyped', true);
	}
}

/** Connects a paired device: IK with the pinned server key. */
export async function connect(url: string, apiPub: Uint8Array, devicePriv: Uint8Array): Promise<Established> {
	const {socket, hello, version} = await open(url, 'connect');
	try {
		const hs = new HandshakeState({protocol: CONNECT_PROTOCOL, initiator: true, prologue: prologue(hello, version), staticKey: devicePriv, remoteStatic: apiPub});
		socket.send(hs.writeMessage(Buffer.alloc(0)));
		hs.readMessage(await read(socket));
		const [send, recv] = hs.split();
		return {socket, transport: new Transport(send, recv, Buffer.from(apiPub)), version};
	} catch (err) {
		socket.close(CLOSE.auth);
		if (err instanceof LinkError) throw err;
		throw new LinkError('The server failed the handshake: its key is not the one this device paired with', true);
	}
}

export const devicePublic = (priv: Uint8Array): Buffer => publicOf(priv);
