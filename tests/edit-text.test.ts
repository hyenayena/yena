import {afterEach, expect, test} from 'bun:test';
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {editText} from '../src/term/system.js';

const dir = mkdtempSync(path.join(tmpdir(), 'yena-edit-test-'));
const before = {VISUAL: process.env['VISUAL'], EDITOR: process.env['EDITOR']};
afterEach(() => {
	for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});
process.on('exit', () => rmSync(dir, {recursive: true, force: true}));

const editor = (body: string): void => {
	const file = path.join(dir, `editor-${Math.random().toString(36).slice(2)}`);
	writeFileSync(file, `#!/bin/sh\n${body}\n`);
	chmodSync(file, 0o755);
	process.env['VISUAL'] = file;
};

test('the edited text comes back', async () => {
	editor('printf new > "$1"');
	expect(await editText('task.md', 'old')).toBe('new');
	editor('exit 0');
	expect(await editText('task.md', 'old')).toBe('old');
});

test('an editor that ends with an error loses nothing it saved', async () => {
	editor('printf saved > "$1"; exit 1');
	expect(await editText('task.md', 'old')).toBe('saved');
});

test('an editor that ends with an error and saved nothing is named', async () => {
	editor('exit 1');
	await expect(editText('task.md', 'old')).rejects.toThrow(/ended with an error \(1\) and saved no changes/);
});
