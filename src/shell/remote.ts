import type {ArgumentDoc, Command, CommandContext, CommandErrorKind, OptionDoc, Subcommand} from '../api.js';
import type {Done} from '../app.js';
import {quoteWord} from '../../.modules/core/src/parse-line.js';
import {commandError} from '../../.modules/core/src/kit/command-error.js';

/** Core's own console commands: the app's, never the server's of the same name. */
export const LOCAL_NAMES = new Set(['help', 'echo', 'ui', 'settings', 'clear', 'exit', 'reload']);

type Arg = {name?: unknown; description?: unknown; optional?: unknown; repeatable?: unknown};
type Opt = {name?: unknown; aliases?: unknown; value?: unknown; description?: unknown; repeatable?: unknown};
type Entry = {name?: unknown; aliases?: unknown; description?: unknown; usage?: unknown; agent?: unknown; subs?: unknown; args?: unknown; options?: unknown; notes?: unknown; autostart?: unknown};

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const policy = (v: unknown) => (v === 'safe' || v === 'confirm' || v === 'deny' ? v : 'confirm');
const KINDS = new Set<CommandErrorKind>(['usage', 'not-found', 'not-isolated', 'invalid', 'failed']);

const args = (v: unknown): ArgumentDoc[] =>
	list<Arg>(v).map(a => ({name: str(a.name), description: str(a.description), ...(a.optional === true && {optional: true}), ...(a.repeatable === true && {repeatable: true})}));
const options = (v: unknown): OptionDoc[] =>
	list<Opt>(v).map(o => ({
		name: str(o.name),
		description: str(o.description),
		...(Array.isArray(o.aliases) && {aliases: o.aliases.filter((x): x is string => typeof x === 'string')}),
		...(typeof o.value === 'string' && {value: o.value}),
		...(o.repeatable === true && {repeatable: true}),
	}));
const subs = (v: unknown): Subcommand[] =>
	list<Entry>(v).map(s => ({
		name: str(s.name),
		usage: str(s.usage),
		description: str(s.description),
		...(Array.isArray(s.aliases) && {aliases: s.aliases.filter((x): x is string => typeof x === 'string')}),
		...(s.agent !== undefined && {agent: policy(s.agent)}),
		args: args(s.args),
		options: options(s.options),
		notes: list<unknown>(s.notes).filter((x): x is string => typeof x === 'string'),
		subcommands: subs(s.subs),
	}));

/** The line that runs `name args` on the server, quoted as core's console reads it. */
export const lineOf = (name: string, a: readonly string[]): string => [name, ...a].map(quoteWord).join(' ');

/** A run that failed on the server becomes the error core's console shows (`Error: …`). */
export function doneError(d: Done): Error {
	const kind = (d.kind && KINDS.has(d.kind as CommandErrorKind) ? d.kind : 'failed') as CommandErrorKind;
	return commandError(kind, d.message ?? 'Failed');
}

/** The server's commands, from its catalogue, as core's commands: running one sends its line to the server. */
export function remoteCommands(entries: readonly unknown[], run: (line: string, ctx: CommandContext) => Promise<void>): Command[] {
	const out: Command[] = [];
	for (const raw of entries) {
		const e = raw as Entry;
		const name = str(e.name);
		if (!name || LOCAL_NAMES.has(name)) continue;
		out.push({
			name,
			description: str(e.description),
			...(typeof e.usage === 'string' && {usage: e.usage}),
			agent: policy(e.agent),
			args: args(e.args),
			options: options(e.options),
			notes: list<unknown>(e.notes).filter((x): x is string => typeof x === 'string'),
			subcommands: subs(e.subs),
			// Run when the console starts, as the monolith's window did (the chat opens).
			...(e.autostart === true && {autostart: true}),
			run: (a, ctx) => run(lineOf(name, a), ctx),
		});
	}
	return out;
}

/** Puts `next` where the `old` server commands stood in core's list, in place (core keeps the same array). */
export function replaceRemote(list: Command[], old: readonly Command[], next: readonly Command[]): void {
	const gone = new Set(old);
	const first = list.findIndex(c => gone.has(c));
	const kept = list.filter(c => !gone.has(c));
	const at = first < 0 ? kept.length : first;
	list.splice(0, list.length, ...kept.slice(0, at), ...next, ...kept.slice(at));
}
