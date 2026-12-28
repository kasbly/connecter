/**
 * Arabic spelling folding for text matching. `ILIKE` ignores letter case but not
 * the ways one Arabic word is typed, so «ساعه» missed «ساعة» and «ابل» missed
 * «أبل» (#44693). The same SQL fold wraps the column and the search term.
 *
 * It is a `replace()` chain, not one `translate()`: `translate()` scans its whole
 * character list for every multibyte character, which made a large Arabic
 * catalogue many times slower to search than plain `ILIKE`.
 */

/**
 * A merchant expression as text under the database's own collation. The cast
 * alone keeps the column's collation, and a nondeterministic (case-insensitive)
 * one rejects `ILIKE`, `replace()` and regular expressions with 0A000 (#45335).
 */
export function defaultCollationTextSql(expression: string): string {
  return `${expression}::text COLLATE "default"`;
}

/** U+0131 dotless i; `I`, which makes its `replace()` a no-op, where unknown. */
const DOTLESS_I_SQL =
  "chr(CASE getdatabaseencoding() WHEN 'UTF8' THEN 305 WHEN 'LATIN5' THEN 253 WHEN 'WIN1254' THEN 253 ELSE 73 END)";

/**
 * Makes `I`, `ı` and `i` one letter. Turkish and Azeri locales lowercase `I` to
 * `ı`, so there `'KIA' ILIKE 'kia'` is false (#45334). `ı` folds too, or a
 * Turkish `KIRMIZI` would stop matching `kırmızı`. `İ` already lowercases to `i`.
 */
export function dotlessIFoldSql(expression: string): string {
  return `replace(replace(${expression}, 'I', 'i'), ${DOTLESS_I_SQL}, 'i')`;
}

/** Encodings that can hold the Arabic letters; only UTF8 holds the rest. */
const ARABIC_ENCODINGS = `getdatabaseencoding() IN ('UTF8', 'WIN1256', 'ISO_8859_6')`;
const UTF8_ENCODING = `getdatabaseencoding() = 'UTF8'`;

const ALEF = '\u0627';
const HEH = '\u0647';
const YEH = '\u064A';

/** Tatweel and the vowel marks fathatan…sukun. */
const COMMON_MARKS = '\u0640\u064B\u064C\u064D\u064E\u064F\u0650\u0651\u0652';
/** Combining maddah and hamza, and the superscript alef. */
const UTF8_MARKS = '\u0653\u0654\u0655\u0670';

const ARABIC_INDIC_ZERO = 0x0660;
const PERSIAN_ZERO = 0x06f0;

/**
 * A text constant sent as hex bytes: an Arabic literal fails to parse on a
 * database whose encoding cannot hold it, even in a branch that never runs.
 * `convert_from` is not immutable, so the planner does not evaluate it early.
 */
function utf8TextSql(value: string): string {
  return `convert_from(decode('${Buffer.from(value, 'utf8').toString('hex')}', 'hex'), 'UTF8')`;
}

/** `''` where the encoding cannot hold `value`, which leaves `replace()` a no-op. */
function encodedTextSql(value: string, encodings: string): string {
  return `CASE WHEN ${encodings} THEN ${utf8TextSql(value)} ELSE '' END`;
}

interface Replacement {
  from: string;
  to: string;
  encodings: string;
}

interface LetterFold {
  /** A term holding any of these needs the fold. */
  trigger: RegExp;
  replacements: Replacement[];
}

function letterFold(to: string, variants: string, utf8Variants = ''): LetterFold {
  return {
    trigger: new RegExp(`[${to}${variants}${utf8Variants}]`, 'u'),
    replacements: [
      ...[...variants].map((from) => ({ from, to, encodings: ARABIC_ENCODINGS })),
      ...[...utf8Variants].map((from) => ({ from, to, encodings: UTF8_ENCODING })),
    ],
  };
}

const LETTER_FOLDS: LetterFold[] = [
  // أ إ آ and alef wasla
  letterFold(ALEF, '\u0623\u0625\u0622', '\u0671'),
  // ة
  letterFold(HEH, '\u0629'),
  // ى
  letterFold(YEH, '\u0649'),
  // Arabic-Indic and Persian digits
  ...Array.from({ length: 10 }, (_, digit): LetterFold => {
    const variants =
      String.fromCodePoint(ARABIC_INDIC_ZERO + digit) + String.fromCodePoint(PERSIAN_ZERO + digit);
    return letterFold(String(digit), '', variants);
  }),
];

const MARKS_PATTERN_SQL =
  `CASE WHEN ${UTF8_ENCODING} THEN ${utf8TextSql(`[${COMMON_MARKS}${UTF8_MARKS}]`)} ` +
  `WHEN ${ARABIC_ENCODINGS} THEN ${utf8TextSql(`[${COMMON_MARKS}]`)} ELSE '' END`;

/**
 * Arabic letters, without tatweel. Marks can only matter between letters, and a
 * term of nothing but marks or tatweel would match every row if folded away.
 */
const ARABIC_LETTER = /[\u0621-\u063F\u0641-\u064A\u0671-\u06D3]/u;

/**
 * SQL that folds one text expression the way matching `term` requires, or
 * `undefined` when no spelling rule can change the result (a Latin word).
 * Without a `term` every rule applies, which is what the health probe checks.
 */
export function arabicFoldFor(term?: string): ((expression: string) => string) | undefined {
  const letters = LETTER_FOLDS.filter((fold) => term === undefined || fold.trigger.test(term));
  const marks = term === undefined || ARABIC_LETTER.test(term);
  if (letters.length === 0 && !marks) return undefined;

  return (expression) => {
    let folded = marks
      ? `regexp_replace(${expression}, ${MARKS_PATTERN_SQL}, '', 'g')`
      : expression;
    for (const { from, to, encodings } of letters.flatMap((fold) => fold.replacements)) {
      const target = /^\d$/.test(to) ? `'${to}'` : encodedTextSql(to, encodings);
      folded = `replace(${folded}, ${encodedTextSql(from, encodings)}, ${target})`;
    }
    return folded;
  };
}
