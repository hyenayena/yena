import {createHash} from 'node:crypto';
// Built into the binary: the list is part of the protocol, not a file the app reads at run time.
import list from '../../protocol/words.txt' with {type: 'text'};

const DOMAIN = Buffer.from('yena link fingerprint v1\0', 'binary');
let cached: string[] | undefined;

export function words(): string[] {
	cached ??= list.split('\n').filter(w => w !== '');
	if (cached.length !== 256 || new Set(cached).size !== 256) throw new Error('protocol/words.txt is damaged');
	return cached;
}

/** Six words both sides show after pairing; different words mean someone else holds one of the keys. */
export function fingerprint(apiPub: Uint8Array, uiPub: Uint8Array): string {
	const d = createHash('sha256').update(DOMAIN).update(apiPub).update(uiPub).digest();
	const l = words();
	return [...d.subarray(0, 6)].map(b => l[b]).join(' ');
}
