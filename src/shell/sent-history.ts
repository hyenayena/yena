import {appendFileSync, readFileSync} from 'node:fs';
import path from 'node:path';
import type {Logger} from '../api.js';
import type {SentHistory} from '../../.modules/chat/src/public-ui.js';
import {ensureDir, writePrivate} from '../store/paths.js';

const KEEP = 200;
const MAX_CHARS = 32_000;
/** Lines after which the file is written anew with the last ones; until then a message is only added, so several windows can. */
const REWRITE = 1000;

/** The messages sent in the chat (↑, Ctrl+R), kept for the next run in the app's own folder, one JSON string a line. */
export function sentHistory(dir: string, log: Logger): SentHistory {
	const file = path.join(dir, 'sent.jsonl');
	return {
		load: () => {
			let lines: string[];
			try {
				lines = readFileSync(file, 'utf8').split('\n').filter(l => l !== '');
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('sent messages unreadable', {code: (err as NodeJS.ErrnoException).code});
				return [];
			}
			const last = lines.slice(-KEEP).flatMap((l): string[] => {
				try {
					const text = JSON.parse(l) as unknown;
					return typeof text === 'string' && text !== '' ? [text] : [];
				} catch {
					return [];
				}
			});
			try {
				if (lines.length > REWRITE) writePrivate(file, last.map(t => `${JSON.stringify(t)}\n`).join(''));
			} catch (err) {
				log.warn('sent messages not shortened', {code: (err as NodeJS.ErrnoException).code});
			}
			return last;
		},
		add: text => {
			if (text.length > MAX_CHARS) return;
			try {
				ensureDir(dir);
				appendFileSync(file, `${JSON.stringify(text)}\n`, {mode: 0o600});
			} catch (err) {
				log.warn('sent message not kept', {code: (err as NodeJS.ErrnoException).code});
			}
		},
	};
}
