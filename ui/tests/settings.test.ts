import {expect, test} from 'bun:test';
import type {MountControl} from '../src/api.js';
import {remoteTabs} from '../src/shell/settings.js';

test('the server\'s tabs as core\'s: values from the server, set by calls, an action\'s line handed over', async () => {
	const calls: [string, unknown][] = [];
	const lines: string[] = [];
	const [tab] = remoteTabs(
		[
			{
				title: 'Demo',
				settings: [
					{key: 'mode', label: 'Mode', options: [{value: 'a', label: 'A'}, {value: 'b', label: 'B'}], value: 'a'},
					{key: 'broken', label: 'Broken', options: [{value: 'x', label: 'X'}], error: 'no disk'},
				],
				actions: [{key: 'add', label: 'Add…', line: 'demo new'}, {key: 'other', label: 'Other…'}],
			},
		],
		async (op, arg) => void calls.push([op, arg]),
		line => void lines.push(line),
	);
	const [mode, broken] = tab!.settings;
	expect(await mode!.get()).toBe('a');
	await mode!.set('b');
	expect(await mode!.get()).toBe('b');
	expect(calls).toEqual([['set', {tab: 'Demo', key: 'mode', value: 'b'}]]);
	expect(() => broken!.get()).toThrow('no disk');
	tab!.actions![0]!.open({close() {}} as MountControl);
	expect(lines).toEqual(['demo new']);
	expect(() => tab!.actions![1]!.open({close() {}} as MountControl)).toThrow(/only the console on the server/);
});
