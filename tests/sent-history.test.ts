import {expect, test} from 'bun:test';
import {appendFileSync, mkdtempSync, readFileSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {Logger} from '../src/api.js';
import {sentHistory} from '../src/shell/sent-history.js';

const log = {warn: () => {}} as unknown as Logger;

test('sent messages outlive a run, in a file only the user reads, and it does not grow without end', () => {
	const dir = path.join(mkdtempSync(path.join(tmpdir(), 'yena-sent-')), 'yena');
	const h = sentHistory(dir, log);
	expect(h.load()).toEqual([]);
	h.add('one\ntwo');
	h.add('x'.repeat(40_000));
	const file = path.join(dir, 'sent.jsonl');
	expect(statSync(file).mode & 0o777).toBe(0o600);
	appendFileSync(file, 'not json\n');
	h.add('three');
	expect(sentHistory(dir, log).load()).toEqual(['one\ntwo', 'three']);
	for (let i = 0; i < 1000; i++) h.add(`m${i}`);
	const last = h.load();
	expect(last.length).toBe(200);
	expect(last.at(-1)).toBe('m999');
	expect(readFileSync(file, 'utf8').trim().split('\n').length).toBe(200);
});
