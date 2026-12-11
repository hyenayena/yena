import {appendFileSync} from 'node:fs';
import type {EventBus, LogFields, Logger, LogLevel} from '../api.js';

/** The app's event bus (core's activity row, alerts): in-process only. */
export function createBus(): EventBus {
	const handlers = new Map<string, Set<(p: unknown) => void>>();
	return {
		emit(topic, payload) {
			for (const h of [...(handlers.get(topic) ?? [])]) {
				try {
					h(payload);
				} catch {}
			}
		},
		on(topic, handler) {
			let set = handlers.get(topic);
			if (!set) handlers.set(topic, (set = new Set()));
			set.add(handler);
			return () => void set.delete(handler);
		},
	};
}

const ORDER: Record<LogLevel, number> = {error: 0, warn: 1, info: 2, debug: 3};

/** A logger writing one JSON line per entry to a file (never the screen: the Ink app owns it). */
export function createLogger(file: string | undefined, level: LogLevel = 'info', scope = 'app'): Logger {
	const redactors: ((t: string) => string)[] = [];
	const redact = (t: string) => redactors.reduce((s, r) => r(s), t);
	const write = (l: LogLevel, message: string, fields?: LogFields) => {
		if (!file || ORDER[l] > ORDER[level]) return;
		try {
			appendFileSync(file, `${redact(JSON.stringify({t: new Date().toISOString(), level: l, scope, message, ...fields}))}\n`, {mode: 0o600});
		} catch {}
	};
	const log: Logger = {
		error: (m, f) => write('error', m, f),
		warn: (m, f) => write('warn', m, f),
		info: (m, f) => write('info', m, f),
		debug: (m, f) => write('debug', m, f),
		child: s => {
			const c = createLogger(file, level, `${scope}.${s}`);
			for (const r of redactors) c.addRedactor(r);
			return c;
		},
		addRedactor: r => void redactors.push(r),
		redact,
		level: () => level,
	};
	return log;
}
