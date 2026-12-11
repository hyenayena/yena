import {createInterface} from 'node:readline';

export type LineOptions = {
	prompt: string;
	initial?: string;
	history?: string[];
	completer?: (line: string) => [string[], string];
};

// Input from a pipe: one reader for the whole run, so a line read early does not swallow the ones after it.
let piped: {lines: string[]; ended: boolean; waiters: (() => void)[]} | undefined;
async function pipedLine(prompt: string): Promise<string | undefined> {
	if (!piped) {
		const state = {lines: [] as string[], ended: false, waiters: [] as (() => void)[]};
		piped = state;
		const rl = createInterface({input: process.stdin, terminal: false});
		rl.on('line', l => {
			state.lines.push(l);
			for (const w of state.waiters.splice(0)) w();
		});
		rl.on('close', () => {
			state.ended = true;
			for (const w of state.waiters.splice(0)) w();
		});
	}
	process.stdout.write(prompt);
	while (piped.lines.length === 0 && !piped.ended) await new Promise<void>(r => piped!.waiters.push(r));
	const line = piped.lines.shift();
	process.stdout.write('\n');
	return line;
}

/** One line from the user, or undefined on Ctrl-C or Ctrl-D. The history array is updated in place. */
export function readLine(o: LineOptions): Promise<string | undefined> {
	if (process.stdin.isTTY !== true) return pipedLine(o.prompt);
	return new Promise(resolve => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
			terminal: process.stdin.isTTY === true,
			history: o.history ? [...o.history] : [],
			historySize: 1000,
			removeHistoryDuplicates: true,
			...(o.completer && {completer: o.completer}),
		});
		let done = false;
		const finish = (v: string | undefined) => {
			if (done) return;
			done = true;
			rl.close();
			resolve(v);
		};
		rl.on('SIGINT', () => {
			process.stdout.write('\n');
			finish(undefined);
		});
		rl.on('close', () => finish(undefined));
		rl.question(o.prompt, answer => {
			if (o.history && answer.trim() !== '' && o.history[0] !== answer) {
				o.history.unshift(answer);
				o.history.length = Math.min(o.history.length, 1000);
			}
			finish(answer);
		});
		if (o.initial) rl.write(o.initial);
	});
}

const MASK_SHOWN = 40;

/**
 * A secret from the terminal, kept in no history; undefined on Ctrl-C or Ctrl-D. Nothing is echoed, or with `mask`
 * one mask character for each typed or pasted one (it shows that a paste arrived, never what).
 */
export function readHidden(prompt: string, mask?: string): Promise<string | undefined> {
	const stdin = process.stdin;
	if (!stdin.isTTY) return readLine({prompt});
	process.stdout.write(prompt);
	return new Promise(resolve => {
		let value = '';
		stdin.setRawMode(true);
		stdin.resume();
		const done = (v: string | undefined) => {
			stdin.off('data', onData);
			stdin.setRawMode(false);
			stdin.pause();
			process.stdout.write('\n');
			resolve(v);
		};
		const onData = (d: Buffer) => {
			for (const ch of d.toString('utf8')) {
				if (ch === '\r' || ch === '\n') return done(value);
				if (ch === '\x03' || ch === '\x04') return done(undefined);
				const had = [...value].length;
				if (ch === '\x7f' || ch === '\b') value = [...value].slice(0, -1).join('');
				else if (ch === '\x15') value = '';
				else if (ch >= ' ') value += ch;
				if (mask) {
					// At most MASK_SHOWN of them, so a long paste stays on one line and erasing it works.
					const shown = (n: number) => Math.min(n, MASK_SHOWN);
					const now = shown([...value].length);
					if (now > shown(had)) process.stdout.write(mask.repeat(now - shown(had)));
					else if (now < shown(had)) process.stdout.write('\b \b'.repeat(shown(had) - now));
				}
			}
		};
		stdin.on('data', onData);
	});
}

/**
 * Takes stdin from whoever else reads it (the Ink app's input proxy keeps a `readable` listener even while the
 * app is suspended), so a program or prompt in the foreground gets every key; the returned function gives it back.
 */
export function holdStdin(): () => void {
	const held = process.stdin.listeners('readable') as ((...a: unknown[]) => void)[];
	for (const l of held) process.stdin.removeListener('readable', l);
	let done = false;
	return () => {
		if (done) return;
		done = true;
		for (const l of held) process.stdin.on('readable', l);
	};
}
