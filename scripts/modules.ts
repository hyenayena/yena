#!/usr/bin/env bun
/**
 * The modules whose ui part is built into the app (core: the Ink app itself), at the commits modules.lock.json names.
 *
 *   bun scripts/modules.ts        clone or move each one to its commit in .modules/<name>
 *
 * YENA_MODULES_FROM=<folder> clones from <folder>/<name> (a local checkout, e.g. yenapi's modules) instead of the repo.
 * A .modules/<name> that is a link to a working checkout is left as it is (development); a different commit is reported.
 * The checkouts leave out the modules' .yenarules (see below).
 */
import {existsSync, lstatSync, mkdirSync, readFileSync} from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const lock = JSON.parse(readFileSync(path.join(root, 'modules.lock.json'), 'utf8')) as Record<string, {repo: string; commit: string}>;
const from = process.env['YENA_MODULES_FROM'];

function git(args: string[], cwd?: string): string {
	const p = Bun.spawnSync(['git', ...args], {cwd, stdout: 'pipe', stderr: 'pipe'});
	if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString().trim()}`);
	return p.stdout.toString().trim();
}

let failed = false;
mkdirSync(path.join(root, '.modules'), {recursive: true});
for (const [name, {repo, commit}] of Object.entries(lock)) {
	if (!/^[a-z][a-z0-9-]*$/.test(name) || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`modules.lock.json: bad entry ${name}`);
	const dir = path.join(root, '.modules', name);
	const source = from ? path.resolve(from, name) : repo;
	try {
		if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
			const head = git(['rev-parse', 'HEAD'], dir);
			console.log(head === commit ? `${name}: linked, at ${commit.slice(0, 7)}` : `${name}: linked, at ${head.slice(0, 7)} (the lock names ${commit.slice(0, 7)})`);
			continue;
		}
		const fresh = !existsSync(dir);
		if (fresh) git(['clone', '--quiet', '--no-checkout', source, dir]);
		// Without their .yenarules: these are sources to build from, not installed modules, and a rules file's "@" (the
		// module's data folder) outside an installed module makes the server's rules module close the folder and warn.
		git(['sparse-checkout', 'set', '--no-cone', '/*', '!.yenarules'], dir);
		if (!fresh && git(['status', '--porcelain'], dir) !== '') throw new Error(`.modules/${name} has local changes; not touched`);
		try {
			git(['cat-file', '-e', `${commit}^{commit}`], dir);
		} catch {
			git(['fetch', '--quiet', source], dir);
		}
		git(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', commit], dir);
		console.log(`${name}: ${commit.slice(0, 7)}`);
	} catch (err) {
		failed = true;
		console.error(`${name}: ${(err as Error).message}`);
	}
}
process.exit(failed ? 1 : 0);
