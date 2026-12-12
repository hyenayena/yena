import {mkdirSync, readdirSync, readFileSync, rmSync, watch} from 'node:fs';
import path from 'node:path';
import {systemCopy} from '../term/system.js';

/** Where core's console writes what it copies besides OSC 52 (core's `CLIPBOARD_DIR_ENV`). */
export const CLIPBOARD_DIR_ENV = 'YENA_CLIPBOARD_DIR';

export type ClipboardBridgeOptions = {
	env?: NodeJS.ProcessEnv;
	/** Puts the text on the clipboard; false when it could not. */
	copy?: (text: string) => boolean;
	/** Is there a tool to copy with at all? Without one the bridge does not start (OSC 52 alone, as before). */
	available?: () => boolean;
};

const canCopy = (): boolean => {
	const has = (cmd: string): boolean => Bun.which(cmd) !== null;
	if (process.platform === 'darwin') return has('pbcopy');
	if (process.platform === 'win32') return has('clip');
	return (Boolean(process.env['WAYLAND_DISPLAY']) && has('wl-copy')) || has('xclip') || has('xsel');
};

/**
 * Text copied in the console (a mouse selection, a copy action) reaches the clipboard even where the terminal ignores
 * OSC 52 (macOS Terminal, JetBrains' terminal, many over ssh), as the monolith's ./yena did: core writes each copy as a
 * file into `dir` (YENA_CLIPBOARD_DIR), and this hands it to the platform's copy tool and deletes it.
 * `YENA_CLIPBOARD=off` turns it off. Returns the function that stops it.
 */
export function startClipboardBridge(dir: string, o: ClipboardBridgeOptions = {}): () => void {
	const env = o.env ?? process.env;
	if (env['YENA_CLIPBOARD'] === 'off' || !(o.available ?? canCopy)()) return () => {};
	const copy = o.copy ?? systemCopy;
	rmSync(dir, {recursive: true, force: true});
	mkdirSync(dir, {recursive: true, mode: 0o700});
	const drain = (): void => {
		let names: string[];
		try {
			names = readdirSync(dir).filter(n => n.endsWith('.txt')).sort();
		} catch {
			return;
		}
		// Only the newest matters: the clipboard holds one text.
		const last = names.at(-1);
		for (const n of names) {
			const file = path.join(dir, n);
			try {
				if (n === last) copy(readFileSync(file, 'utf8'));
			} catch {}
			rmSync(file, {force: true});
		}
	};
	let watcher: ReturnType<typeof watch> | undefined;
	try {
		watcher = watch(dir, () => drain());
	} catch {}
	// A watcher can miss an event (or not start): a slow look as well.
	const timer = setInterval(drain, 1000);
	timer.unref();
	env[CLIPBOARD_DIR_ENV] = dir;
	return () => {
		if (env[CLIPBOARD_DIR_ENV] === dir) delete env[CLIPBOARD_DIR_ENV];
		watcher?.close();
		clearInterval(timer);
		drain();
		rmSync(dir, {recursive: true, force: true});
	};
}
