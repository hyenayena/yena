#!/usr/bin/env bun
/**
 * Builds the app into one binary.
 *
 *   bun scripts/build.ts [--target=bun-linux-x64] [--outfile=dist/yena] [--entry=src/cli.ts]
 *
 * Ink imports react-devtools-core only when DEV is set; the package is not installed, so the build gives it an empty module.
 */
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const arg = (name: string): string | undefined => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);

export async function buildApp(opts: {entry?: string; outfile: string; target?: string}): Promise<void> {
	const r = await Bun.build({
		entrypoints: [path.resolve(root, opts.entry ?? 'src/cli.ts')],
		compile: {outfile: path.resolve(root, opts.outfile), ...(opts.target && {target: opts.target as Bun.Build.CompileTarget})},
		minify: true,
		plugins: [
			{
				name: 'no-devtools',
				setup(b) {
					b.onResolve({filter: /^react-devtools-core$/}, () => ({path: 'react-devtools-core', namespace: 'stub'}));
					b.onLoad({filter: /.*/, namespace: 'stub'}, () => ({contents: 'export default {connectToDevTools() {}};', loader: 'js'}));
				},
			},
		],
	});
	if (!r.success) throw new Error(r.logs.map(l => String(l)).join('\n'));
}

if (import.meta.main) {
	try {
		await buildApp({outfile: arg('outfile') ?? 'dist/yena', ...(arg('target') && {target: arg('target')}), ...(arg('entry') && {entry: arg('entry')})});
	} catch (err) {
		console.error((err as Error).message);
		process.exit(1);
	}
}
