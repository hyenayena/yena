import React from 'react';
import {render} from 'ink';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import type {Command, CommandContext} from '../api.js';
import {ctxIo} from './io.js';
import {doneError, remoteCommands, replaceRemote} from './remote.js';
import {createBus, createLogger} from './host.js';
import {createChatView} from './chat-view.js';
import type {FlowRequest} from '../../.modules/chat/src/open-flow.js';
import type {App} from '../app.js';
import type {LinkSession} from '../link/session.js';
import App_ from '../../.modules/core/src/app.js';
import {createRegistry} from '../../.modules/core/src/commands.js';
import {NOTICE_TOPIC} from '../../.modules/core/src/app.js';
import {APP_TITLE, setTerminalTitle} from '../../.modules/core/src/view/title.js';
import {loadPrefs} from '../../.modules/core/src/view/prefs.js';
import {createInputProxy} from '../../.modules/core/src/mouse/input.js';
import {createMouseTerminal} from '../../.modules/core/src/mouse/terminal.js';
import {frameMetrics, startFrameMetrics} from '../../.modules/core/src/kit/frame-metrics.js';

const NEW_USAGE = 'Usage: chat new [--provider <id>] [model]';

/** What `chat`, `chat new …` and `chat continue` open (as the monolith's chat command did); undefined: a line for the server. */
export function chatOpen(args: readonly string[]): {req: FlowRequest; provider: string} | undefined {
	if (args.length === 0) return {req: {origin: 'user', fresh: true, attach: true}, provider: ''};
	if (args[0] === 'continue') {
		if (args.length > 1) throw new Error('Usage: chat continue');
		return {req: {origin: 'user', fresh: false, attach: true}, provider: ''};
	}
	if (args[0] !== 'new') return undefined;
	let provider = '';
	const rest: string[] = [];
	for (let i = 1; i < args.length; i++) {
		const a = args[i]!;
		if (a === '--provider') provider = args[++i] ?? '';
		else if (a.startsWith('--provider=')) provider = a.slice('--provider='.length);
		else rest.push(a);
	}
	if (rest.length > 1 || (provider !== '' && !/^[a-z][a-z0-9-]{0,31}$/.test(provider)) || args.at(-1) === '--provider') throw new Error(NEW_USAGE);
	return {req: {origin: 'user', fresh: true, attach: false, ...(rest[0] !== undefined && {model: rest[0]})}, provider};
}

/** The server's `chat`, with its view here: `chat`, `chat new …` and `chat continue` open it; the other subcommands run on the server. */
export function withChatView(commands: Command[], view: (req: FlowRequest, ctx: CommandContext, provider: string) => Promise<void>): Command[] {
	return commands.map(c => {
		if (c.name !== 'chat') return c;
		const serverRun = c.run;
		return {
			...c,
			run: (args, ctx) => {
				const open = chatOpen(args);
				return open ? view(open.req, ctx, open.provider) : serverRun(args, ctx);
			},
		};
	});
}

export type ShellDeps = {
	session: LinkSession;
	app: App;
	dir: string;
	/** The app's own console commands (status, update, chat until its view comes). */
	local: Command[];
	/** Called once the shell can show notices: hands back the function that shows one. */
	ready?: (notice: (text: string, detail?: string) => void) => void;
};

/**
 * The Yena console as the monolith had it: core's Ink app, its commands from the server's catalogue,
 * each run over the link and drawn in the app (questions in the panel, the editor and terminal programs
 * in the foreground). Resolves when the user leaves (reload: they asked to start the app again).
 */
export async function runShell(d: ShellDeps): Promise<{reload: boolean}> {
	const dataDir = path.join(d.dir, 'data', 'core');
	mkdirSync(dataDir, {recursive: true, mode: 0o700});
	const log = createLogger(path.join(d.dir, 'yena.log'));
	const events = createBus();
	startFrameMetrics({log});
	setTerminalTitle(process.stdout, APP_TITLE);
	loadPrefs(dataDir);

	let remote: Command[] = [];
	const run = async (line: string, ctx: CommandContext): Promise<void> => {
		const r = d.app.run(line, ctxIo(ctx));
		const done = await r.done;
		await d.app.settled();
		// A module installed, updated or removed changes the server's commands: core reads the list again after this run.
		if (/^\s*mod\s/.test(line)) await refresh();
		if (!done.ok) throw doneError(done);
	};
	let reload = false;
	const chatView = createChatView(d.session, d.app, log.child('chat'));
	const fromServer = (catalog: unknown[]) => withChatView(remoteCommands(catalog, run), chatView);
	remote = fromServer(await d.app.requestCatalog());
	const registry = createRegistry([...d.local, ...remote], log, {events, reload: () => void (reload = true)});
	/** Puts the server's current commands in place of the old ones in core's list (core builds its catalogue from it). */
	async function refresh(): Promise<void> {
		const next = fromServer(await d.app.requestCatalog());
		replaceRemote(registry.commands, remote, next);
		remote = next;
	}
	d.app.afterFresh = () => void refresh().catch(() => {});

	const proxy = process.stdin.isTTY ? createInputProxy(process.stdin) : undefined;
	const mouse = proxy ? createMouseTerminal(process.stdout, proxy) : undefined;
	const instance = render(<App_ registry={registry} log={log} mouse={mouse} input={proxy} alerts={[]} events={events} />, {
		...(proxy ? {stdin: proxy.stream as unknown as NodeJS.ReadStream} : {}),
		exitOnCtrlC: false,
		onRender: ({renderTime}: {renderTime: number}) => frameMetrics().render(renderTime),
		alternateScreen: true,
		incrementalRendering: true,
	});
	d.ready?.((text, detail) => events.emit(NOTICE_TOPIC, {text, ...(detail && {detail})}));
	try {
		await instance.waitUntilExit();
	} finally {
		mouse?.shutdown();
		d.app.afterFresh = undefined;
		d.app.cancelAll();
	}
	return {reload};
}
