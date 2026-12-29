import type {BuildInfo, CommandContext, Logger} from '../api.js';
import pkg from '../../package.json';
import type {App} from '../app.js';
import type {LinkSession, Message} from '../link/session.js';
import {LinkChatStream} from './chat-stream.js';
import {downloadsDir} from '../store/paths.js';
import {highlightImporter} from './highlight-modules.js';
import {listModules} from './module-ui.js';
import {runChatView, type FlowRequest} from '../../.modules/chat/src/open-flow.js';
import {openOverStream} from '../../.modules/chat/src/host/client.js';
import type {HostStream, RemoteChat} from '../../.modules/chat/src/host/remote-chat.js';
import type {ChatProvider, DetailLine} from '../../.modules/chat/src/contract/provider.js';
import {MODE_CYCLE} from '../../.modules/chat/src/contract/permission.js';
import {resetHighlighterForTests} from '../../.modules/chat/src/ui/highlight.js';
import {readClientFrame} from '../../.modules/chat/src/host/wire.js';
import type {Notifier} from './notify.js';
import type {SentHistory} from '../../.modules/chat/src/public-ui.js';
import {saveFile} from '../../.modules/chat/src/file-save.js';
import type {ProfileStore} from '../../.modules/chat/src/profile-store.js';
import type {BannerNotes} from '../../.modules/core/src/kit/banner.js';

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The transcript lines the server sent, kept to the shapes the view draws (everything else is dropped). */
export function detailLines(v: unknown): DetailLine[] {
	if (!Array.isArray(v)) return [];
	return v.flatMap((item): DetailLine[] => {
		if (typeof item === 'string') return [item];
		if (!isRec(item)) return [];
		if (item['kind'] === 'text' && typeof item['text'] === 'string') return [{kind: 'text', text: item['text']}];
		if (item['kind'] === 'file' && typeof item['name'] === 'string' && typeof item['isError'] === 'boolean') {
			return [{kind: 'file', name: item['name'], input: item['input'], isError: item['isError'], ...(isRec(item['patch']) && {patch: item['patch'] as never})}];
		}
		return [];
	});
}

/**
 * The chat's full view (chat's own ChatView, as the monolith's window showed it) for the chat open in the server:
 * chat's host client over the link's chat tunnel, and a provider whose every answer comes from the server.
 */
/**
 * What the server's chat command asks the app to show (`view` of kind `chat`): checked as the chat host checks an
 * `open`, with the first message and the notice the view itself shows.
 */
export function chatViewRequest(data: Record<string, unknown>): {provider: string; req: FlowRequest} {
	const frame = readClientFrame({t: 'open', provider: data['provider'], req: data['req']});
	if (frame?.t !== 'open') throw new Error('The chat to show is not valid');
	const text = (key: string, max: number): string | undefined => {
		const v = data[key];
		if (v === undefined) return undefined;
		if (typeof v !== 'string' || v.length > max) throw new Error('The chat to show is not valid');
		return v;
	};
	const send = text('send', 64 * 1024);
	const notice = text('notice', 2000);
	return {provider: frame.provider, req: {...frame.req, ...(send !== undefined && {send}), ...(notice !== undefined && {notice})}};
}

/** The profile store of a module chat open in the server: records go there, its lines come from there; it binds the session itself. */
export function remoteProfiles(openChat: () => Promise<RemoteChat | undefined>): ProfileStore {
	const none = async () => undefined;
	return {
		bind: none,
		touch: none,
		addLine: async (_id, line) => (await openChat())?.record({...line, kind: 'line'}),
		addRecord: async (_id, record) => (await openChat())?.record(record),
		lines: async () => (await openChat())?.lines().catch(() => []) ?? [],
		lookup: none,
		has: async () => false,
		ids: async () => new Set(),
		listFor: async () => [],
	};
}

/** What the banner shows of the build: the app, the server it is connected to, the server's modules. */
export async function serverBuild(session: LinkSession, app: App): Promise<BuildInfo> {
	const version = `${pkg.version}${session.api ? ` · yenapi ${session.api}` : ''}`;
	try {
		const modules = [...(await listModules(app)).values()].map(m => ({name: m.name, version: m.version}));
		return {version, modules};
	} catch {
		return {version, modules: []};
	}
}

export function createChatView(session: LinkSession, app: App, log: Logger, bannerNotes?: BannerNotes, notifier?: Notifier, sent?: SentHistory): (data: Record<string, unknown>, ctx: CommandContext) => Promise<void> {
	resetHighlighterForTests(highlightImporter);
	let chat: RemoteChat | undefined;
	let ready: (c: RemoteChat) => void = () => {};
	let opening: Promise<RemoteChat | undefined> = Promise.resolve(undefined);
	/** The open chat; the view asks for the branch and the files before it opened: they wait for it (a minute at most). */
	const openChat = (): Promise<RemoteChat | undefined> => (chat ? Promise.resolve(chat) : Promise.race([opening, Bun.sleep(60_000).then(() => undefined)]));
	// Empty: the chat host takes the open chat's provider, else the one in the Chat settings.
	let providerId = '';
	const notHere = (what: string) => Promise.reject(new Error(`${what} is not in the app's chat yet`));
	const provider: ChatProvider = {
		id: '',
		label: 'Chat',
		modes: MODE_CYCLE,
		// The server redacts; the view makes the text safe for the terminal.
		redact: t => t,
		admit: async () => {},
		open: (req, env) => {
			// The link's chat tunnel; made again when it is gone (a new link session after the computer slept), so the
			// chat joins again in the service and gets what it missed instead of ending.
			const tunnel = (): HostStream => {
				const stream = new LinkChatStream(session);
				const route = (m: Message) => stream.handle(m);
				app.onChat = route;
				stream.on('close', () => {
					if (app.onChat === route) app.onChat = undefined;
				});
				return stream as unknown as HostStream;
			};
			chat = undefined;
			opening = new Promise(r => (ready = r));
			const done = openOverStream(tunnel(), providerId, req, env, {
				log,
				reconnect: async () => {
					await session.ready();
					return tunnel();
				},
				// The assistant's console commands run in this console, as in the monolith's window: shown there (dev's
				// test view with its bars in the panel), each sent to the server as the app's own line.
				...(env.commandBridge && {bridge: env.commandBridge}),
				onChat: c => {
					chat = c;
					ready(c);
				},
			});
			// Tells the user when the answer is ready or waits for them while they look elsewhere; ends with the session.
			void done.then(opened => notifier?.watch(opened.session)).catch(() => {});
			done.catch(() => {
				ready = () => {};
				opening = Promise.resolve(undefined);
			});
			return done;
		},
		lastSession: async () => undefined,
		sessions: async () => [],
		history: async (_id, o) => (chat ? chat.history(o?.limit ?? 40) : []),
		prompts: async () => [],
		detail: async () => (chat ? detailLines(await chat.detail()) : []),
		title: async () => undefined,
		rename: () => notHere('Renaming'),
		projectDir: () => '',
		running: async () => ({sessions: [], starting: false}),
		stop: async () => undefined,
		commandHints: () => [],
		describe: async () => [],
		ask: () => notHere('ask'),
		validModel: () => true,
	};
	/** The chat view shown now: a new one takes its place (as chat's hub replaces the chat), else the main area is taken. */
	let shown: {close: () => void; done: Promise<void>} | undefined;
	return async (data, ctx) => {
		let req: FlowRequest;
		try {
			({provider: providerId, req} = chatViewRequest(data));
		} catch (err) {
			log.warn('chat view refused', {error: (err as Error).message});
			throw err;
		}
		// The banner: this app's version and the server's, with the server's modules.
		const build = await serverBuild(session, app);
		while (shown) {
			const previous = shown;
			previous.close();
			await previous.done.catch(() => {});
			if (shown === previous) shown = undefined;
		}
		let closeView: (() => void) | undefined;
		let closeRequested = false;
		const held = {
			close: () => {
				closeRequested = true;
				closeView?.();
			},
			done: Promise.resolve(),
		};
		shown = held;
		held.done = runChatView(provider, req, ctx, {
			onMount: c => {
				closeView = c;
				if (closeRequested) queueMicrotask(c);
			},
			log,
			build,
			// Updates offered: in the banner, drawn again when one comes.
			...(bannerNotes && {bannerNotes}),
			...(sent && {sentHistory: sent}),
			// A module chat: the service binds its session; what the view shows of its agents is kept there.
			...(req.profile && {profiles: remoteProfiles(openChat)}),
			// A picture the model made: from the server into this computer's downloads.
			saveFile: (name, bytes) => saveFile(downloadsDir(), name, bytes),
			remote: {
				readBranch: async () => (await openChat())?.branch().catch(() => undefined),
				listFiles: async () => (await openChat())?.files().catch(() => []) ?? [],
				// `!` lines run in the chat's project folder on the server, like the chat itself.
				runShell: async req => {
					const c = await openChat();
					if (c) return c.runShell(req);
					return {command: req.command, stdout: '', stderr: '', outcome: 'failed', error: 'The chat is not open', truncated: false, ms: 0};
				},
			},
		});
		try {
			await held.done;
		} finally {
			if (shown === held) shown = undefined;
		}
	};
}
