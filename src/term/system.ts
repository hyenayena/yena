import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const has = (cmd: string): boolean => Bun.which(cmd) !== null;

/** Puts text on the clipboard with the platform's own tool (pbcopy, clip, wl-copy, xclip, xsel); false when there is none. */
export function systemCopy(text: string): boolean {
	const tools: string[][] =
		process.platform === 'darwin'
			? [['pbcopy']]
			: process.platform === 'win32'
				? [['clip']]
				: [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']];
	for (const cmd of tools) {
		if (!has(cmd[0] as string)) continue;
		if (process.platform !== 'darwin' && process.platform !== 'win32' && cmd[0] === 'wl-copy' && !process.env['WAYLAND_DISPLAY']) continue;
		const r = Bun.spawnSync(cmd, {stdin: Buffer.from(text), stdout: 'ignore', stderr: 'ignore'});
		if (r.exitCode === 0) return true;
	}
	return false;
}

/** Puts text on the user's clipboard: the platform's tool, else OSC 52 to the terminal. */
export function copyToClipboard(text: string): boolean {
	if (systemCopy(text)) return true;
	if (!process.stdout.isTTY) return false;
	process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`);
	return true;
}

/**
 * The user's editor on `text` in a temporary file only they can read; the edited text. An editor that ends with an error
 * (vi does after any command it did not know, `:wq` or not) loses nothing that was saved; with nothing saved it throws.
 */
export async function editText(name: string, text: string): Promise<string> {
	const dir = mkdtempSync(path.join(os.tmpdir(), 'yena-edit-'));
	const file = path.join(dir, path.basename(name));
	try {
		writeFileSync(file, text, {mode: 0o600, flag: 'wx'});
		const editor = process.env['VISUAL'] || process.env['EDITOR'] || (process.platform === 'win32' ? 'notepad' : 'vi');
		// The editor setting may carry arguments ("code --wait"); split on spaces, no shell.
		const argv = editor.split(/\s+/).filter(Boolean);
		const p = Bun.spawn([...argv, file], {stdin: 'inherit', stdout: 'inherit', stderr: 'inherit'});
		const code = await p.exited;
		const edited = readFileSync(file, 'utf8');
		if (code !== 0 && edited === text) throw new Error(`${argv[0]} ended with an error (${code}) and saved no changes`);
		return edited;
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
}
