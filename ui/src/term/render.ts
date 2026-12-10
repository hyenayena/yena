export type SpanTone = 'accent' | 'muted' | 'ok' | 'warn' | 'error';
export type StyledSpan = {text: string; tone?: SpanTone; bold?: boolean; decor?: boolean};
export type StyledCell = string | StyledSpan | readonly (string | StyledSpan)[];
export type StyledBlock =
	| {kind: 'line'; spans: readonly (string | StyledSpan)[]; decor?: boolean}
	| {kind: 'rule'}
	| {kind: 'table'; head?: readonly string[]; rows: readonly (readonly StyledCell[])[]; flex?: number}
	| {kind: 'text'; text: string; tone?: SpanTone};

/**
 * Text from the server is shown, never obeyed: escape sequences, other control characters and bidi overrides
 * go (a file or a command's output must not move the cursor, change the title or set the clipboard).
 */
export function sanitize(text: string): string {
	return String(text)
		.replace(/\r\n/g, '\n')
		.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, '')
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b[PX^_][^\x1b]*(\x1b\\)?/g, '')
		.replace(/\x1b./g, '')
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f‪-‮⁦-⁩]/g, '');
}

const TONE: Record<SpanTone, string> = {accent: '36', muted: '2', ok: '32', warn: '33', error: '31'};

export type Style = {color: boolean; width: number};

const paint = (text: string, s: Style, tone?: SpanTone, bold?: boolean): string => {
	if (!s.color || (!tone && !bold) || text === '') return text;
	const codes = [...(bold ? ['1'] : []), ...(tone ? [TONE[tone]] : [])].join(';');
	return `\x1b[${codes}m${text}\x1b[0m`;
};

const spanText = (sp: string | StyledSpan, s: Style, decor = false): string =>
	typeof sp === 'string' ? paint(sanitize(sp), s, decor ? 'muted' : undefined) : paint(sanitize(sp.text), s, sp.tone ?? (sp.decor || decor ? 'muted' : undefined), sp.bold);

const plainOf = (c: StyledCell): string => (typeof c === 'string' ? sanitize(c) : Array.isArray(c) ? c.map(x => plainOf(x as StyledCell)).join('') : sanitize((c as StyledSpan).text));
const cellText = (c: StyledCell, s: Style): string => (typeof c === 'string' ? sanitize(c) : Array.isArray(c) ? c.map(x => spanText(x as string | StyledSpan, s)).join('') : spanText(c as StyledSpan, s));

const width = (text: string): number => Bun.stringWidth(text);

/** Core's styled blocks as terminal lines. */
export function renderBlocks(blocks: readonly StyledBlock[], s: Style): string[] {
	const out: string[] = [];
	for (const b of blocks) {
		if (b.kind === 'line') out.push(b.spans.map(sp => spanText(sp, s, b.decor)).join(''));
		else if (b.kind === 'rule') out.push(paint('─'.repeat(Math.max(1, Math.min(s.width, 120))), s, 'muted'));
		else if (b.kind === 'text') for (const l of sanitize(b.text).split('\n')) out.push(paint(l, s, b.tone));
		else if (b.kind === 'table') {
			const rows = b.rows.map(r => r.map(c => ({plain: plainOf(c).replace(/\n/g, ' '), shown: cellText(c, s).replace(/\n/g, ' ')})));
			const head = b.head?.map(h => sanitize(h));
			const cols = Math.max(head?.length ?? 0, ...rows.map(r => r.length));
			const widths = Array.from({length: cols}, (_, i) => Math.max(width(head?.[i] ?? ''), ...rows.map(r => width(r[i]?.plain ?? ''))));
			const line = (cells: {plain: string; shown: string}[]) =>
				cells
					.map((c, i) => (i === cells.length - 1 ? c.shown : c.shown + ' '.repeat(Math.max(0, (widths[i] as number) - width(c.plain)))))
					.join('  ')
					.trimEnd();
			if (head) out.push(paint(line(head.map(h => ({plain: h, shown: h}))), s, 'muted', true));
			for (const r of rows) out.push(line(r));
		}
	}
	return out;
}
