// The chat's code highlighter, built into the app: the modules it would import by name (chat/src/ui/highlight.ts).
// Generated from chat's HIGHLIGHT_LANGUAGES; a language missing here is shown plain.
import core from 'highlight.js/lib/core';
import l0 from 'highlight.js/lib/languages/typescript';
import l1 from 'highlight.js/lib/languages/javascript';
import l2 from 'highlight.js/lib/languages/json';
import l3 from 'highlight.js/lib/languages/xml';
import l4 from 'highlight.js/lib/languages/css';
import l5 from 'highlight.js/lib/languages/scss';
import l6 from 'highlight.js/lib/languages/markdown';
import l7 from 'highlight.js/lib/languages/yaml';
import l8 from 'highlight.js/lib/languages/ini';
import l9 from 'highlight.js/lib/languages/bash';
import l10 from 'highlight.js/lib/languages/python';
import l11 from 'highlight.js/lib/languages/go';
import l12 from 'highlight.js/lib/languages/rust';
import l13 from 'highlight.js/lib/languages/java';
import l14 from 'highlight.js/lib/languages/kotlin';
import l15 from 'highlight.js/lib/languages/swift';
import l16 from 'highlight.js/lib/languages/c';
import l17 from 'highlight.js/lib/languages/cpp';
import l18 from 'highlight.js/lib/languages/csharp';
import l19 from 'highlight.js/lib/languages/php';
import l20 from 'highlight.js/lib/languages/ruby';
import l21 from 'highlight.js/lib/languages/sql';
import l22 from 'highlight.js/lib/languages/dockerfile';
import l23 from 'highlight.js/lib/languages/makefile';
import l24 from 'highlight.js/lib/languages/lua';
import l25 from 'highlight.js/lib/languages/diff';

export const HIGHLIGHT_MODULES: Readonly<Record<string, unknown>> = {
	'highlight.js/lib/core': core,
	'highlight.js/lib/languages/typescript': l0,
	'highlight.js/lib/languages/javascript': l1,
	'highlight.js/lib/languages/json': l2,
	'highlight.js/lib/languages/xml': l3,
	'highlight.js/lib/languages/css': l4,
	'highlight.js/lib/languages/scss': l5,
	'highlight.js/lib/languages/markdown': l6,
	'highlight.js/lib/languages/yaml': l7,
	'highlight.js/lib/languages/ini': l8,
	'highlight.js/lib/languages/bash': l9,
	'highlight.js/lib/languages/python': l10,
	'highlight.js/lib/languages/go': l11,
	'highlight.js/lib/languages/rust': l12,
	'highlight.js/lib/languages/java': l13,
	'highlight.js/lib/languages/kotlin': l14,
	'highlight.js/lib/languages/swift': l15,
	'highlight.js/lib/languages/c': l16,
	'highlight.js/lib/languages/cpp': l17,
	'highlight.js/lib/languages/csharp': l18,
	'highlight.js/lib/languages/php': l19,
	'highlight.js/lib/languages/ruby': l20,
	'highlight.js/lib/languages/sql': l21,
	'highlight.js/lib/languages/dockerfile': l22,
	'highlight.js/lib/languages/makefile': l23,
	'highlight.js/lib/languages/lua': l24,
	'highlight.js/lib/languages/diff': l25,
};

/** Answers the highlighter's imports from what is built in. */
export const highlightImporter = async (specifier: string): Promise<unknown> => {
	if (!Object.hasOwn(HIGHLIGHT_MODULES, specifier)) throw new Error(`${specifier} is not built into the app`);
	return {default: HIGHLIGHT_MODULES[specifier]};
};
