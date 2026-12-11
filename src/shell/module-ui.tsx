import {createHash} from 'node:crypto';
import {mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as Ink from 'ink';
import type {CommandContext, Logger, UiModule, UiViewProps} from '../api.js';
import type {App} from '../app.js';
import type {Message} from '../link/session.js';
import * as kit from '../../.modules/core/src/kit/ui.js';
import * as text from '../../.modules/core/src/kit/text.js';

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VIEW = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const BUNDLE_BYTES = 8 * 1024 * 1024;
const CALL_MS = 5 * 60_000;
// What a module's bundle may `require`: the app's own copies, so its views draw in the app's tree.
const SHARED: Record<string, unknown> = {
	react: React,
	'react/jsx-runtime': jsxRuntime,
	'react/jsx-dev-runtime': jsxRuntime,
	ink: Ink,
	'yena:kit': kit,
	'yena:text': text,
};

export type ModuleEntry = {name: string; version: string; ui?: {sha256: string; size: number}; uiError?: string};

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/** Runs a module's bundle (CommonJS) with the app's react, ink and kit; its default export is the module's views. */
export function loadBundle(code: string, name: string): UiModule {
	const module = {exports: {} as Record<string, unknown>};
	const require = (spec: string): unknown => {
		if (Object.hasOwn(SHARED, spec)) return SHARED[spec];
		throw new Error(`module "${name}"'s views need "${spec}", which the app does not give`);
	};
	new Function('require', 'module', 'exports', code)(require, module, module.exports);
	const out = (module.exports['default'] ?? module.exports) as Partial<UiModule> | undefined;
	if (!out || typeof out.views !== 'object' || out.views === null) throw new Error(`module "${name}"'s ui file exports no views`);
	return out as UiModule;
}

/** The server's modules, by name, with each one's version and views bundle. */
export const listModules = (app: App): Promise<Map<string, ModuleEntry>> =>
	new Promise((resolve, reject) => {
		app.request({t: 'modules'}, m => {
			if (m.t === 'error') reject(new Error(String(m.message ?? 'the server did not list its modules')));
			else resolve(new Map(((m.modules ?? []) as ModuleEntry[]).filter(e => typeof e?.name === 'string').map(e => [e.name, e])));
			return true;
		});
	});

/** Shows a module's view the server asked for; `warm` fetches the bundles the app does not have yet, ahead of any view. */
export type ModuleUi = ((data: Record<string, unknown>, ctx: CommandContext) => Promise<void>) & {warm: () => Promise<void>};

/**
 * The modules' views in the app: the list (with each bundle's hash) from the server, bundles kept on disk by their hash
 * (so a change on the server, versioned or not, is fetched again once), checked before they run, and their calls.
 * The bundles are fetched in the background when the console starts (`warm`), so a view opens without a download.
 */
export function createModuleUi(app: App, dir: string, log: Logger): ModuleUi {
	const cache = path.join(dir, 'bundles');
	// By module: the hash its views were run from and those views (an older hash's are let go).
	const loaded = new Map<string, {hash: string; ui: UiModule}>();
	// Code by hash, once read or fetched and checked: a view opened again neither reads nor hashes it again.
	const codes = new Map<string, Promise<string>>();

	const list = (): Promise<Map<string, ModuleEntry>> => listModules(app);

	const fetch = (name: string, hash: string): Promise<Buffer> =>
		new Promise((resolve, reject) => {
			const pieces: Buffer[] = [];
			let size = 0;
			let next = 0;
			const stop = app.request({t: 'bundle', name, sha256: hash}, (m: Message) => {
				if (m.t === 'error') {
					reject(new Error(String(m.message ?? 'the bundle did not come')));
					return true;
				}
				if (m.t === 'data') {
					if (m.n !== next++) {
						reject(new Error('the bundle came out of order'));
						return true;
					}
					const piece = Buffer.from(String(m.b64 ?? ''), 'base64');
					size += piece.length;
					if (size > BUNDLE_BYTES) {
						reject(new Error('the bundle is too large'));
						return true;
					}
					pieces.push(piece);
					return false;
				}
				if (m.t === 'bundle.done') {
					resolve(Buffer.concat(pieces));
					return true;
				}
				return false;
			});
			setTimeout(() => {
				stop();
				reject(new Error('the bundle did not come in a minute'));
			}, 60_000).unref();
		});

	/** The bundle with this hash: from disk when it is there and whole, else from the server (then kept). */
	const read = async (name: string, hash: string): Promise<string> => {
		const file = path.join(cache, `${hash}.js`);
		try {
			const kept = readFileSync(file);
			if (sha256(kept) === hash) return kept.toString();
			rmSync(file, {force: true});
		} catch {}
		const got = await fetch(name, hash);
		if (sha256(got) !== hash) throw new Error(`module "${name}"'s views came damaged (their hash does not match)`);
		mkdirSync(cache, {recursive: true, mode: 0o700});
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, got, {mode: 0o600});
		renameSync(tmp, file);
		log.info('module ui fetched', {module: name, bytes: got.length});
		return got.toString();
	};

	/** The code with this hash, read or fetched once however many ask for it at the same time. */
	const codeOf = (name: string, hash: string): Promise<string> => {
		if (!HASH.test(hash)) return Promise.reject(new Error(`module "${name}" sent a bad hash`));
		const have = codes.get(hash);
		if (have) return have;
		const job = read(name, hash);
		codes.set(hash, job);
		job.catch(() => codes.delete(hash));
		return job;
	};

	/** Lets go of kept bundles (on disk and in memory) no module of this server lists any more. */
	const prune = (entries: Map<string, ModuleEntry>): void => {
		const live = new Set([...entries.values()].flatMap(e => (e.ui ? [e.ui.sha256] : [])));
		for (const h of codes.keys()) if (!live.has(h)) codes.delete(h);
		for (const [name, l] of loaded) if (!live.has(l.hash)) loaded.delete(name);
		try {
			for (const f of readdirSync(cache)) if (f.endsWith('.js') && !live.has(f.slice(0, -3))) rmSync(path.join(cache, f), {force: true});
		} catch {}
	};

	const moduleOf = async (name: string): Promise<UiModule> => {
		// Listed again for each view: a module installed or changed since shows its new views.
		const entries = await list();
		const entry = entries.get(name);
		if (!entry) throw new Error(`module "${name}" is not on the server`);
		if (!entry.ui) throw new Error(entry.uiError ? `module "${name}"'s views did not build on the server: ${entry.uiError}` : `module "${name}" has no views for the app`);
		const hash = entry.ui.sha256;
		const have = loaded.get(name);
		if (have?.hash === hash) return have.ui;
		const ui = loadBundle(await codeOf(name, hash), name);
		loaded.set(name, {hash, ui});
		prune(entries);
		return ui;
	};

	const warm = async (): Promise<void> => {
		const entries = await list();
		prune(entries);
		const started = Date.now();
		const want = [...entries.values()].filter(e => e.ui && HASH.test(e.ui.sha256));
		const got = await Promise.allSettled(want.map(e => codeOf(e.name, e.ui!.sha256)));
		const failed = got.filter(r => r.status === 'rejected').length;
		log.info('module ui warmed', {modules: want.length, failed, ms: Date.now() - started});
	};

	const call = (module: string, op: string, arg?: unknown) => callModule(app, module, op, arg);

	/** Shows a module's view the server asked for (`view` of kind `module`) until the view closes. */
	const show = async (data: Record<string, unknown>, ctx: CommandContext): Promise<void> => {
		const {module, view, props} = data;
		if (typeof module !== 'string' || !NAME.test(module) || typeof view !== 'string' || !VIEW.test(view)) throw new Error('The view to show is not valid');
		if (!ctx.mount) throw new Error('This console shows no views');
		const ui = await moduleOf(module);
		const make = Object.hasOwn(ui.views, view) ? ui.views[view] : undefined;
		if (typeof make !== 'function') throw new Error(`module "${module}" has no view "${view}"`);
		const viewProps = (control: UiViewProps['control']): UiViewProps => ({props, call: (op, arg) => call(module, op, arg), control});
		await ctx.mount(control => make(viewProps(control)), {target: 'panel'});
	};
	return Object.assign(show, {warm});
}

/** Asks a module on the server (`call`): its answer, or the error it gave. */
export const callModule = (app: App, module: string, op: string, arg?: unknown): Promise<unknown> =>
	new Promise((resolve, reject) => {
		const stop = app.request({t: 'call', module, op, ...(arg !== undefined && {arg})}, m => {
			if (m.t === 'call.result') {
				if (m.ok === true) resolve(m.value);
				else reject(new Error(String(m.error ?? 'the call failed')));
				return true;
			}
			if (m.t === 'error') {
				reject(new Error(String(m.message ?? 'the call failed')));
				return true;
			}
			return false;
		});
		setTimeout(() => {
			stop();
			reject(new Error(`"${op}" did not answer in 5 minutes`));
		}, CALL_MS).unref();
	});
