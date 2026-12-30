import React from 'react';
import {render} from 'ink';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import type {Command, CommandContext} from '../api.js';
import {ctxIo} from './io.js';
import {callModule, createModuleUi} from './module-ui.js';
import {withRemoteSettings} from './settings.js';
import {doneError, remoteCommands, replaceRemote} from './remote.js';
import {createBus, createLogger} from './host.js';
import {createChatView, serverBuild} from './chat-view.js';
import {sentHistory} from './sent-history.js';
import {configDir} from '../store/paths.js';
import {startClipboardBridge} from './clipboard.js';
import {createNotifier, notifyOn, showNotice, watchFocus} from './notify.js';
import type {FlowRequest} from '../../.modules/chat/src/open-flow.js';
import type {App} from '../app.js';
import type {LinkSession} from '../link/session.js';
import App_ from '../../.modules/core/src/app.js';
import {createRegistry} from '../../.modules/core/src/commands.js';
import {NOTICE_TOPIC} from '../../.modules/core/src/app/notices.js';
import {APP_TITLE, setTerminalTitle} from '../../.modules/core/src/view/title.js';
import {loadPrefs} from '../../.modules/core/src/view/prefs.js';
import {createInputProxy} from '../../.modules/core/src/mouse/input.js';
import {createMouseTerminal} from '../../.modules/core/src/mouse/terminal.js';
import {createScreen} from '../../.modules/core/src/view/screen.js';
import {frameMetrics, startFrameMetrics} from '../../.modules/core/src/kit/frame-metrics.js';
import type {BannerNotes} from '../../.modules/core/src/kit/banner.js';

export type ShellDeps = {
	session: LinkSession;
	app: App;
	dir: string;
	/** The app's own console commands (status, server, update); `restart` starts the console again when it closes. */
	local: (restart: () => void) => Command[];
	/** Updates the banner offers (the server's at the start, the app's own): the console's and the chat's banner. */
	bannerNotes?: BannerNotes;
	/** Called once the shell can show notices: hands back the function that shows one. */
	ready?: (notice: (text: string, detail?: string, needs?: boolean) => void) => void;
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
		const r = d.app.run(line, ctxIo(ctx, (kind, data) => (kind === 'chat' ? chatView(data, ctx) : kind === 'module' ? moduleView(data, ctx) : Promise.reject(new Error(`This app has no "${kind}" view; update it`)))));
		const done = await r.done;
		await d.app.settled();
		// A module installed, updated or removed changes the server's commands: core reads the list again after this run.
		if (/^\s*mod\s/.test(line)) {
			await refresh();
			warm();
		}
		if (!done.ok) throw doneError(done);
	};
	let reload = false;
	const focus = process.stdin.isTTY && process.stdout.isTTY ? watchFocus(process.stdin, process.stdout) : undefined;
	const notifier = createNotifier({show: showNotice, focused: () => focus?.focused(), on: () => notifyOn(d.dir)});
	const chatView = createChatView(d.session, d.app, log.child('chat'), d.bannerNotes, notifier, sentHistory(configDir(), log.child('chat')));
	const moduleView = createModuleUi(d.app, d.dir, log.child('modules'));
	const fromServer = (catalog: unknown[]) => remoteCommands(catalog, run);
	remote = fromServer(await d.app.requestCatalog());
	const restart = () => void (reload = true);
	const registry = createRegistry([...d.local(restart), ...remote], log, {events, reload: restart});
	// core's settings show the server's tabs beside the app's Appearance.
	const at = registry.commands.findIndex(c => c.name === 'settings');
	if (at >= 0) registry.commands[at] = withRemoteSettings(registry.commands[at]!, (op, arg) => callModule(d.app, 'core', op, arg), log.child('settings'));
	/** Puts the server's current commands in place of the old ones in core's list (core builds its catalogue from it). */
	async function refresh(): Promise<void> {
		const next = fromServer(await d.app.requestCatalog());
		replaceRemote(registry.commands, remote, next);
		remote = next;
	}
	/** Fetches the modules' views in the background, so the first one opens without waiting for its download. */
	const warm = () => void moduleView.warm().catch(err => log.warn('module ui not warmed', {err}));
	d.app.afterFresh = () => {
		void refresh().catch(() => {});
		warm();
	};
	warm();

	// What the console copies reaches the clipboard even where the terminal ignores OSC 52.
	const stopClipboard = startClipboardBridge(path.join(d.dir, 'clipboard'));
	// The console's banner (when it starts without the chat): the versions and the server's modules, a second at most.
	const build = await Promise.race([serverBuild(d.session, d.app), Bun.sleep(1000).then(() => undefined)]);
	const proxy = process.stdin.isTTY ? createInputProxy(focus?.source ?? process.stdin) : undefined;
	const terminal = proxy ? createMouseTerminal(process.stdout, proxy) : undefined;
	// Another program in the foreground (the editor) gets neither mouse nor focus reports.
	const mouse = terminal && {
		...terminal,
		pause: () => {
			focus?.pause();
			terminal.pause();
		},
		resume: () => {
			terminal.resume();
			focus?.resume();
		},
		shutdown: () => {
			focus?.shutdown();
			terminal.shutdown();
		},
	};
	const instance = render(<App_ registry={registry} log={log} mouse={mouse} input={proxy} alerts={[]} events={events} {...(build && {build})} {...(d.bannerNotes && {bannerNotes: d.bannerNotes})} />, {
		...(proxy ? {stdin: proxy.stream as unknown as NodeJS.ReadStream} : {}),
		stdout: createScreen(process.stdout),
		exitOnCtrlC: false,
		onRender: ({renderTime}: {renderTime: number}) => frameMetrics().render(renderTime),
		alternateScreen: true,
		incrementalRendering: true,
	});
	d.ready?.((text, detail, needs) => {
		events.emit(NOTICE_TOPIC, {text, ...(detail && {detail})});
		if (needs) notifier.needed(text);
	});
	try {
		await instance.waitUntilExit();
	} finally {
		mouse?.shutdown();
		stopClipboard();
		d.app.afterFresh = undefined;
		d.app.cancelAll();
	}
	return {reload};
}
