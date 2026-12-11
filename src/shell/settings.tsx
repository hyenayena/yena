import React, {useState} from 'react';
import {Box, Text} from 'ink';
import type {Command, Logger, MountControl, Setting, SettingAction, SettingsTab} from '../api.js';

import Settings from '../../.modules/core/src/components/Settings.js';
import {TextField} from '../../.modules/core/src/kit/TextField.js';

type RemoteSetting = Omit<Setting, 'get' | 'set'> & {value?: string; error?: string};
type RemoteAction = {key: string; label: string; description?: string; line?: string; text?: {label: string; hint?: string; maxLength?: number; initial: string}};
type RemoteTab = {title: string; settings: RemoteSetting[]; actions: RemoteAction[]};
type Call = (op: string, arg?: unknown) => Promise<unknown>;

/** An action's text asked in the app and set on the server; the form stays open with the server's reason. */
function TextAction({control, field, submit}: {control: MountControl; field: NonNullable<RemoteAction['text']>; submit: (v: string) => Promise<unknown>}) {
	const [error, setError] = useState<string | undefined>();
	const [attempt, setAttempt] = useState(0);
	return (
		<Box flexDirection="column">
			<TextField
				key={attempt}
				label={field.label}
				{...(field.hint && {hint: field.hint})}
				initial={field.initial}
				optional
				{...(field.maxLength !== undefined && {maxLength: field.maxLength})}
				onSubmit={v =>
					void submit(v).then(
						() => control.close(),
						(e: Error) => {
							setError(e.message);
							setAttempt(n => n + 1);
						},
					)
				}
				onCancel={() => control.close()}
				{...(control.host && {host: control.host})}
			/>
			{error !== undefined && <Text color="red">{error}</Text>}
		</Box>
	);
}

/** The server's tabs as core's: values read there, set by calls; an action runs its console line or asks its text. */
export function remoteTabs(tabs: RemoteTab[], call: Call, onLine: (line: string) => void, onText: () => Promise<void> = async () => {}): SettingsTab[] {
	return tabs.map(t => ({
		title: t.title,
		settings: t.settings.map(({value, error, ...s}): Setting => {
			let current = value;
			return {
				...s,
				get: () => {
					if (error !== undefined) throw new Error(error);
					return current;
				},
				set: async v => {
					await call('set', {tab: t.title, key: s.key, value: v});
					current = v;
				},
			};
		}),
		actions: t.actions.map(
			(a): SettingAction => ({
				key: a.key,
				label: a.label,
				...(a.description !== undefined && {description: a.description}),
				open: control => {
					if (a.text) return <TextAction control={control} field={a.text} submit={v => call('text', {tab: t.title, key: a.key, value: v}).then(onText)} />;
					if (a.line) {
						onLine(a.line);
						return <Text dimColor>{a.line}</Text>;
					}
					throw new Error('only the console on the server opens it');
				},
			}),
		),
	}));
}

/**
 * core's `settings` in the app: its own Appearance and the server's tabs (core's `tabs` call). An action with a
 * console line closes the settings and runs the line.
 */
export function withRemoteSettings(local: Command, call: Call, log: Logger): Command {
	return {
		...local,
		run: async (_args, ctx) => {
			if (!ctx.mount) throw new Error('"settings" needs an interface that can show views');
			const own = local.settings ? [local.settings] : [];
			let line: string | undefined;
			let close: (() => void) | undefined;
			const onLine = (l: string) => {
				line = l;
				queueMicrotask(() => close?.());
			};
			// After a text is set: the tabs read again before its form closes (the settings show them then).
			const again = async () => void (tabs = sorted(await load()));
			const load = async (): Promise<SettingsTab[]> => {
				try {
					return remoteTabs((await call('tabs')) as RemoteTab[], call, onLine, again);
				} catch (error) {
					log.warn('server settings not read', {err: error});
					ctx.print(`The server's settings could not be read: ${(error as Error).message}`);
					return [];
				}
			};
			const sorted = (remote: SettingsTab[]) => [...own, ...remote].sort((a, b) => a.title.localeCompare(b.title, 'en', {sensitivity: 'base'}));
			let tabs: SettingsTab[] = [];
			tabs = sorted(await load());
			let host: MountControl['host'];
			await ctx.mount(
				control => {
					close = () => control.close();
					host = control.host;
					return <Settings tabs={tabs} control={control} reload={() => tabs} />;
				},
				{target: 'panel'},
			);
			tabs = [];
			if (line !== undefined && !(host as {runLine?: (l: string) => boolean} | undefined)?.runLine?.(line)) ctx.print(`Run: ${line}`);
		},
	};
}
