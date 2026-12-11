import type {CommandContext, Logger} from '../api.js';
import type {App} from '../app.js';
import type {LinkSession, Message} from '../link/session.js';
import {LinkChatStream} from './chat-stream.js';
import {highlightImporter} from './highlight-modules.js';
import {runChatView, type FlowRequest} from '../../.modules/chat/src/open-flow.js';
import {openOverStream, type HostStream, type RemoteChat} from '../../.modules/chat/src/host/client.js';
import type {ChatProvider, DetailLine} from '../../.modules/chat/src/contract/provider.js';
import {MODE_CYCLE} from '../../.modules/chat/src/contract/permission.js';
import {resetHighlighterForTests} from '../../.modules/chat/src/ui/highlight.js';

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
export function createChatView(session: LinkSession, app: App, log: Logger): (req: FlowRequest, ctx: CommandContext, providerId?: string) => Promise<void> {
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
			const stream = new LinkChatStream(session);
			const route = (m: Message) => stream.handle(m);
			app.onChat = route;
			stream.on('close', () => {
				if (app.onChat === route) app.onChat = undefined;
			});
			const {profile: _profile, ...rest} = req;
			chat = undefined;
			opening = new Promise(r => (ready = r));
			const done = openOverStream(stream as unknown as HostStream, providerId, rest, env, {
				log,
				onChat: c => {
					chat = c;
					ready(c);
				},
			});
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
	return (req, ctx, id = '') => {
		providerId = id;
		return runChatView(provider, req, ctx, {
			log,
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
	};
}
