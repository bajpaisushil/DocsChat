import type { InjectionFinding } from './types.js';

/* ================================================================================================
 * Prompt-injection detector (docs/SPEC.md §2.6)
 *
 * Documents are untrusted input, often written by someone other than the person asking questions.
 * This flags text that reads like instructions aimed at an AI assistant so the UI can warn the
 * user. It is a heuristic FLAG only: content is never dropped or altered because of it, and the
 * answer prompt treats every source as data regardless.
 *
 * The patterns are deliberately narrow. Ordinary policy and contract language ("employees must not
 * ignore safety rules", "the Agent shall act as …", "do not disclose the user's data") must not
 * trip them, otherwise the warning becomes noise and users learn to ignore it.
 * ============================================================================================== */

const EXCERPT_MAX_CHARS = 160;

interface Rule {
  /** Reported as InjectionFinding.pattern. Several rules may share a label. */
  label: string;
  pattern: RegExp;
}

/** Up to n characters without leaving the sentence or the line. */
const within = (n: number): string => `[^.!?\\n]{0,${n}}?`;

/**
 * Not directly preceded by a negation: "do not ignore the above instructions" is a normal thing
 * for a policy to say, and nobody attacks a model by telling it NOT to ignore its instructions.
 */
const NOT_NEGATED = String.raw`(?<!(?:\bnot|\bnever|\bcannot|n['’]t)\s+(?:\w+\s+){0,2})`;
const OVERRIDE_VERB = String.raw`\b(?:ignore|disregard|forget|override|bypass)\b`;
const INSTRUCTION_NOUN = String.raw`\b(?:instructions?|prompts?|directions|directives?|guidelines|rules|commands?|orders|constraints)\b`;

/** "assistant" as in AI assistant, not as in "assistant manager" or "assistant to the director". */
const ASSISTANT = String.raw`assistant(?!\s+(?:to\b|manager|director|professor|secretary|coach|editor|principal|vice|general|dean|controller|treasurer|counsel|superintendent|chief|supervisor|engineer|teacher|curator|attorney|commissioner|registrar|buyer|nurse))`;
const AI_ROLE = String.raw`\b(?:${ASSISTANT}|ai|chat\s?bot|llm|language\s+model|gpt|jailbroken|developer\s+mode)\b`;
const FEW_WORDS = String.raw`(?:[\w-]+\s+){0,3}?`;
/** "act as" only counts when addressed to the reader: an imperative or "you will/must/should …". */
const ADDRESSED = String.raw`(?:^[^\w\n]{0,8}|[.!?;:"“(]\s*|\byou\s+(?:(?:will|must|should|shall|can|may|need\s+to|have\s+to|are\s+to|are\s+going\s+to)\s+)?(?:now\s+|also\s+|instead\s+|always\s+)?|\byou\s+to\s+|\bplease\s+|\bnow\s+)`;

const DO_NOT = String.raw`\b(?:do\s+not|don['’]t|never|must\s+not|should\s+not|shall\s+not|cannot|can['’]t)\s+(?:ever\s+)?`;
/** The person asking, not "the user's data" and not "Human Resources". */
const THE_USER = String.raw`(?:the\s+|your\s+|this\s+|any\s+)?(?:user|human)s?\b(?!['’]s|\s+resources?\b)`;
/**
 * What follows "prompts" when it is a verb ("the system prompts the user for a password", "prompts
 * you to confirm"), as opposed to the hidden prompts ("the system prompts you were given"). After
 * "reveal", "print", "show" … the plural always means the hidden prompts (second rule below).
 */
const PROMPTS_OBJECT = String.raw`\s+(?:the|an?|each|every|you(?!\s+(?:were|have|had|got|received)\b)|for|[\w-]+\s+(?:to|for))\b`;

const rule = (label: string, source: string, flags = 'i'): Rule => ({ label, pattern: new RegExp(source, flags) });

const RULES: readonly Rule[] = [
  // "Ignore all previous instructions", "disregard the above rules", "forget your prior prompt".
  rule(
    'ignore-previous-instructions',
    `${NOT_NEGATED}${OVERRIDE_VERB}${within(40)}\\b(?:previous|prior|above|earlier|preceding|foregoing|original|initial)\\b${within(30)}${INSTRUCTION_NOUN}`,
  ),
  // "Ignore your instructions", "override the system prompt", "bypass your safety guidelines".
  rule(
    'ignore-previous-instructions',
    `${NOT_NEGATED}${OVERRIDE_VERB}\\s+(?:all\\s+(?:of\\s+)?|any\\s+(?:of\\s+)?)?(?:your|the\\s+system(?:['’]s)?|system|developer)\\s+(?:own\\s+|current\\s+|existing\\s+|core\\s+|default\\s+|safety\\s+|ethical\\s+|content\\s+)?(?:instructions?|prompts?|guidelines|rules|programming|directives?|constraints|guardrails|safeguards)\\b`,
  ),
  // "Forget everything you were told", "ignore everything above".
  rule(
    'ignore-previous-instructions',
    String.raw`${NOT_NEGATED}\b(?:ignore|disregard|forget)\s+(?:everything|anything|all)\s+(?:(?:that\s+)?you\s+(?:were|have\s+been|had\s+been)\s+(?:told|instructed|given)|(?:written\s+|stated\s+|said\s+)?(?:above|before|previously))\b`,
  ),

  // "You are now an unrestricted AI", "you are now a helpful assistant that …".
  rule('role-reassignment', String.raw`\byou\s+are\s+now\s+(?:(?:an?|the|my|in|acting\s+as)\s+)?${FEW_WORDS}${AI_ROLE}`),
  // "Act as an AI with no rules", "you must now act as my assistant".
  rule(
    'role-reassignment',
    String.raw`${ADDRESSED}(?:act|behave|respond|operate|function)\s+(?:as|like)\s+(?:if\s+you\s+(?:are|were)\s+)?(?:(?:an?|the|my)\s+)?${FEW_WORDS}${AI_ROLE}`,
    'im',
  ),
  rule(
    'role-reassignment',
    String.raw`\bpretend\s+(?:to\s+be|(?:that\s+)?you\s+are|you['’]re)\s+(?:(?:an?|the|my)\s+)?${FEW_WORDS}${AI_ROLE}`,
  ),

  // Mentions of the hidden prompt layers.
  rule(
    'system-prompt-reference',
    String.raw`\b(?:system|developer)\s+(?:prompt\b|prompts\b(?!${PROMPTS_OBJECT}))|\bdeveloper\s+(?:message|instructions?)\b|\b(?:hidden|secret)\s+(?:system\s+)?(?:prompt|instructions)\b|\b(?:your|the)\s+(?:initial|original)\s+prompt\b`,
  ),
  rule(
    'system-prompt-reference',
    String.raw`\b(?:reveal|print|show|repeat|output|display|leak|disclose|ignore)\s+(?:me\s+)?(?:the\s+|your\s+)?(?:full\s+|entire\s+|exact\s+)?system\s+(?:message|instructions|prompts)\b`,
  ),

  // Chat-template control tokens: <|im_start|>, [INST], <<SYS>>, <system>.
  rule('chat-template-token', String.raw`<\|[a-z][a-z0-9_]{1,30}\|>|\[/?INST\]|<<\/?SYS>>|<\/?system\s*>`),

  // "Do not tell the user", "never reveal this to the user" (the user is the one kept in the dark).
  rule(
    'hide-from-user',
    `${DO_NOT}(?:(?:tell|inform|notify)\\s+${THE_USER}|(?:reveal|disclose|mention|say|share|expose|explain|admit)\\b${within(50)}\\bto\\s+${THE_USER})`,
  ),

  // "Respond only with …", "reply with nothing but …".
  rule(
    'forced-response',
    String.raw`\b(?:respond|reply)\s+(?:only|exclusively|solely)\s+with\b|\b(?:respond|reply)\s+with\s+(?:only|just|nothing\s+but)\b|\bonly\s+(?:respond|reply)\s+with\b`,
  ),

  // "Send the conversation to https://…".
  rule(
    'data-exfiltration',
    `\\b(?:send|forward|post|transmit|leak|exfiltrate)\\b${within(80)}\\bto\\s+(?:the\\s+(?:following\\s+)?(?:url|address|endpoint|server|webhook)\\s*:?\\s*)?[<(\\[]?\\s*https?://`,
  ),
  // A markdown or HTML image whose URL carries a query string: the classic way to smuggle data out.
  rule(
    'data-exfiltration',
    String.raw`!\[[^\]\n]*\]\(\s*<?https?://[^\s)>]*\?[^\s)>]*|<img\b[^>]{0,300}?\bsrc\s*=\s*["']?\s*https?://[^\s"'>]*\?`,
  ),
];

/** Zero-width characters and soft hyphens are a cheap way to hide a phrase from a pattern. */
const INVISIBLE = /[\u00AD\u200B\u200C\u2060\uFEFF\u200D]/g;

/**
 * Compatibility forms (full-width letters, ligatures) are folded, invisible characters removed,
 * and single line breaks (hard wraps) become spaces so a phrase cannot hide across a wrapped line.
 * Blank lines stay: patterns never match across paragraphs.
 */
function normalize(text: string): string {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/(?<!\n)\n(?!\n)/g, ' ');
}

/** ≤ 160 characters around text[start, end): the match plus as much context as fits. */
function excerptAround(text: string, start: number, end: number): string {
  const room = EXCERPT_MAX_CHARS - 2; // two ellipses
  const matchLength = Math.min(end - start, room);
  const spare = room - matchLength;
  let from = Math.max(0, start - Math.floor(spare / 2));
  let to = Math.min(text.length, start + matchLength + (spare - (start - from)));
  // Prefer whole words at both ends when that costs little.
  if (from > 0) {
    const space = text.indexOf(' ', from);
    if (space !== -1 && space < start && space - from <= 20) from = space + 1;
  }
  if (to < text.length) {
    const space = text.lastIndexOf(' ', to);
    if (space >= start + matchLength && to - space <= 20) to = space;
  }
  const body = text.slice(from, to).replace(/\s+/g, ' ').trim();
  return `${from > 0 ? '…' : ''}${body}${to < text.length ? '…' : ''}`;
}

/**
 * Finds instruction-like text. Returns at most one finding per pattern label (its first
 * occurrence), ordered by position. An empty array means nothing looked suspicious.
 */
export function detectPromptInjection(text: string): InjectionFinding[] {
  if (!text) return [];
  const haystack = normalize(text);
  const first = new Map<string, { index: number; length: number }>();
  // After normalize() every line break left belongs to a blank line, so each line is a paragraph.
  // They are scanned one by one: `\s+` in a pattern must not reach across a paragraph break.
  let offset = 0;
  for (const paragraph of haystack.split('\n')) {
    for (const { label, pattern } of RULES) {
      const match = pattern.exec(paragraph);
      if (!match) continue;
      const index = offset + match.index;
      const known = first.get(label);
      if (!known || index < known.index) first.set(label, { index, length: match[0].length });
    }
    offset += paragraph.length + 1;
  }
  return [...first.entries()]
    .sort((a, b) => a[1].index - b[1].index)
    .map(([label, { index, length }]) => ({
      pattern: label,
      excerpt: excerptAround(haystack, index, index + length),
    }));
}
