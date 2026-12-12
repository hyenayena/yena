import {expect, test} from 'bun:test';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {CLIPBOARD_DIR_ENV, startClipboardBridge} from '../src/shell/clipboard.js';
import {copyToClipboard as coreCopy} from '../.modules/core/src/view/clipboard.js';

test('what core copies reaches the platform clipboard through the folder, and the folder goes with the console', async () => {
	const root = mkdtempSync(path.join(tmpdir(), 'yena-clip-'));
	const dir = path.join(root, 'clipboard');
	const env: NodeJS.ProcessEnv = {};
	const copied: string[] = [];
	writeFileSync(path.join(root, 'x'), '');
	const stop = startClipboardBridge(dir, {env, copy: t => (copied.push(t), true), available: () => true});
	expect(env[CLIPBOARD_DIR_ENV]).toBe(dir);
	const osc: string[] = [];
	expect(coreCopy({write: s => osc.push(s)}, 'selected text', env)).toBe(true);
	expect(osc[0]).toContain(']52;c;');
	for (let i = 0; i < 100 && copied.length === 0; i++) await Bun.sleep(20);
	expect(copied).toEqual(['selected text']);
	stop();
	expect(env[CLIPBOARD_DIR_ENV]).toBeUndefined();
	expect(existsSync(dir)).toBe(false);
	rmSync(root, {recursive: true, force: true});
});

test('off, or no tool to copy with: core keeps OSC 52 alone', () => {
	const env: NodeJS.ProcessEnv = {YENA_CLIPBOARD: 'off'};
	startClipboardBridge('/nonexistent/x', {env, available: () => true})();
	expect(env[CLIPBOARD_DIR_ENV]).toBeUndefined();
	const env2: NodeJS.ProcessEnv = {};
	startClipboardBridge('/nonexistent/x', {env: env2, available: () => false});
	expect(env2[CLIPBOARD_DIR_ENV]).toBeUndefined();
});
