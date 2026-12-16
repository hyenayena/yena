import React from 'react';
import type {CommandContext, MountControl, StyledBlock as CoreBlock} from '../api.js';
import type {PromptSpec, RunIo} from '../app.js';
import {copyToClipboard, editText} from '../term/system.js';
import {ListPicker} from '../../.modules/core/src/kit/ListPicker.js';
import {SecretInput} from '../../.modules/core/src/kit/SecretInput.js';
import {TextField} from '../../.modules/core/src/kit/TextField.js';
import {asciiGlyphs, glyph} from '../../.modules/core/src/kit/glyphs.js';
import type {StyledBlock} from '../term/render.js';

type View = (control: MountControl, done: (value: string | undefined) => void) => React.ReactElement;

/** Shows one view in the panel until it answers; resolves with the answer (undefined: cancelled). */
async function ask(ctx: CommandContext, view: View): Promise<string | undefined> {
	if (!ctx.mount) throw new Error('This console cannot show a question here');
	let value: string | undefined;
	await ctx.mount(
		control =>
			view(control, v => {
				value = v;
				control.close();
			}),
		{target: 'panel'},
	);
	return value;
}

/** A choice as this terminal shows it: the marks the server puts first (⚠ a question waits, ● at work) as ASCII where it has no such glyphs. */
export function choiceLabel(choice: string, ascii = asciiGlyphs(process.env)): string {
	if (!ascii) return choice;
	if (choice.startsWith('⚠ ')) return `${glyph('warning', {ascii})}${choice.slice(1)}`;
	if (choice.startsWith('● ')) return `${glyph('bullet', {ascii})}${choice.slice(1)}`;
	return choice;
}

const host = (control: MountControl) => (control.host ? {host: control.host} : {});

/** The views the server's questions are asked with: the same kit pieces the monolith's modules used. */
export function promptView(p: PromptSpec): View {
	switch (p.kind) {
		case 'secret':
			return (control, done) => <SecretInput label={p.label} onSubmit={v => done(v)} onCancel={() => done(undefined)} {...host(control)} />;
		case 'choice':
			return (control, done) => (
				<ListPicker
					title={p.label}
					empty="Nothing to choose from"
					action="Choose"
					items={(p.choices ?? []).map(c => ({id: c, label: choiceLabel(c)}))}
					onPick={id => done(id)}
					close={() => done(undefined)}
					{...host(control)}
				/>
			);
		case 'typed': {
			const word = p.expect ?? '';
			return (control, done) => (
				<TextField
					label={p.label}
					{...(!p.label.includes(word) && {hint: `Type ${word} and press Enter · Esc cancel`})}
					validate={v => (v === word ? undefined : `Type exactly: ${word}`)}
					onSubmit={v => done(v)}
					onCancel={() => done(undefined)}
					{...host(control)}
				/>
			);
		}
		default:
			return (control, done) => (
				<TextField label={p.label} optional {...(p.initial !== undefined && {initial: p.initial})} onSubmit={v => done(v)} onCancel={() => done(undefined)} {...host(control)} />
			);
	}
}

/** One run's io in the Ink app: its console section, the panel for questions, the terminal handed over by suspend. */
/** `view`: shows one of the app's views for the run (the server asks with `view`). */
export function ctxIo(ctx: CommandContext, view?: RunIo['view']): RunIo {
	const styled = (blocks: StyledBlock[]) => (ctx.printStyled ? ctx.printStyled(blocks as unknown as CoreBlock[]) : ctx.print(blocks.map(b => ('text' in b ? String(b.text) : '')).join('\n')));
	return {
		print: text => ctx.print(text),
		styled,
		note: (text, tone) => styled([{kind: 'text', text, tone}]),
		async ask(question) {
			const v = await ask(ctx, (control, done) => (
				<ListPicker
					title={question}
					empty=""
					action="Answer"
					items={[
						{id: 'yes', label: 'Yes'},
						{id: 'no', label: 'No'},
					]}
					onPick={id => done(id)}
					close={() => done(undefined)}
					{...host(control)}
				/>
			));
			return v === undefined ? undefined : v === 'yes';
		},
		prompt: p => ask(ctx, promptView(p)),
		edit: (name, text) => (ctx.suspend ? ctx.suspend(() => editText(name, text)) : editText(name, text)),
		clipboard: text => (ctx.copyToClipboard ? ctx.copyToClipboard(text) : copyToClipboard(text)),
		terminal: session => (ctx.suspend ? ctx.suspend(session) : session()),
		...(view && {view}),
	};
}
