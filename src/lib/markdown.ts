/**
 * Deterministic Markdown subset -> HTML for note previews.
 *
 * The renderer is deliberately small: it supports exactly the constructs a
 * note uses (ATX headings h1-h4, bold, italic, inline code, fenced code,
 * unordered/ordered lists, blockquotes, and `[text](url)` links) and nothing
 * else. Raw HTML is escaped before any construct is applied, so a note can
 * never inject markup: `<script>alert(1)</script>` renders as text. Links are
 * the only generated attributes and their scheme is allowlisted to `http(s)`.
 *
 * `renderNotePreview` layers the note screen's citation chips on top of that
 * escaped output; the renderer itself stays unaware of citations.
 *
 * Pure and synchronous: no DOM, no dependencies, no configuration.
 */

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes the five HTML-significant characters; the renderer's only trust boundary. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

/** `[text](url)`; the URL stops at whitespace or the closing parenthesis. */
const LINK = /\[([^\]]*)\]\(([^)\s]+)\)/g;
const BOLD = /\*\*(\S(?:[^*]*?\S)?)\*\*/g;
const ITALIC = /(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?!\*)/g;
const UNDERSCORE = /(^|[^\w_])_(?=\S)([^_]*?\S)_(?!_)/g;
/** Only these schemes become anchors; anything else keeps the link text only. */
const SAFE_URL = /^https?:\/\/\S+$/i;

const ATX_HEADING = /^(#{1,4})\s+(.*)$/;
const H1 = /^#\s+(.*)$/;
const FENCE = /^```([A-Za-z0-9_+-]*)\s*$/;
const CLOSING_FENCE = /^```\s*$/;
const BLOCKQUOTE = /^>\s?(.*)$/;
const UNORDERED_ITEM = /^[-*+]\s+(.*)$/;
const ORDERED_ITEM = /^(\d{1,9})[.)]\s+(.*)$/;

function isBlockStart(line: string): boolean {
  return (
    FENCE.test(line) ||
    ATX_HEADING.test(line) ||
    BLOCKQUOTE.test(line) ||
    UNORDERED_ITEM.test(line) ||
    ORDERED_ITEM.test(line)
  );
}

/** Formats one line of inline Markdown; `raw` is not escaped yet. */
function renderInlineSegment(raw: string): string {
  return escapeHtml(raw)
    .replace(BOLD, (_match, inner: string) => `<strong>${inner}</strong>`)
    .replace(ITALIC, (_match, prefix: string, inner: string) => `${prefix}<em>${inner}</em>`)
    .replace(UNDERSCORE, (_match, prefix: string, inner: string) => `${prefix}<em>${inner}</em>`)
    .replace(LINK, (_match, text: string, url: string) => {
      const href = url.trim();
      return SAFE_URL.test(href)
        ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`
        : text;
    });
}

/**
 * Renders inline Markdown. Code spans are split off first so their content is
 * never treated as emphasis or a link.
 */
function renderInline(text: string): string {
  let output = '';
  let cursor = 0;

  while (cursor < text.length) {
    const open = text.indexOf('`', cursor);
    if (open === -1) {
      output += renderInlineSegment(text.slice(cursor));
      break;
    }

    output += renderInlineSegment(text.slice(cursor, open));
    const close = text.indexOf('`', open + 1);
    if (close === -1) {
      // An unmatched backtick is just text.
      output += renderInlineSegment(text.slice(open));
      break;
    }

    output += `<code>${escapeHtml(text.slice(open + 1, close))}</code>`;
    cursor = close + 1;
  }

  return output;
}

function collectItems(
  lines: string[],
  start: number,
  pattern: RegExp,
): { items: string[]; next: number } {
  const items: string[] = [];
  let cursor = start;
  while (cursor < lines.length) {
    const match = pattern.exec(lines[cursor] ?? '');
    if (match === null) break;
    items.push(match[match.length - 1] ?? '');
    cursor += 1;
  }
  return { items, next: cursor };
}

/**
 * Renders `markdown` to an HTML string.
 *
 * The output is deterministic: the same input always produces the same string.
 * Blocks are separated by a single newline and never wrapped in an outer
 * container; the caller decides where the HTML goes.
 */
export function renderMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';

    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence !== null) {
      let end = index + 1;
      while (end < lines.length && !CLOSING_FENCE.test(lines[end] ?? '')) {
        end += 1;
      }

      if (end < lines.length) {
        const code = lines.slice(index + 1, end).join('\n');
        const language = fence[1] ?? '';
        const attribute = language.length > 0 ? ` class="language-${language}"` : '';
        blocks.push(`<pre><code${attribute}>${escapeHtml(code)}</code></pre>`);
        index = end + 1;
        continue;
      }

      // Unterminated fence: the whole tail degrades to one literal paragraph.
      // Backticks stay visible as text instead of pairing into code spans.
      const literal = lines
        .slice(index)
        .map((part) => part.trim())
        .join(' ');
      blocks.push(`<p>${escapeHtml(literal)}</p>`);
      break;
    }

    const heading = ATX_HEADING.exec(line);
    if (heading !== null) {
      const level = (heading[1] ?? '#').length;
      blocks.push(`<h${level}>${renderInline(heading[2] ?? '')}</h${level}>`);
      index += 1;
      continue;
    }

    if (BLOCKQUOTE.test(line)) {
      const quoted: string[] = [];
      let cursor = index;
      while (cursor < lines.length) {
        const match = BLOCKQUOTE.exec(lines[cursor] ?? '');
        if (match === null) break;
        quoted.push(match[1] ?? '');
        cursor += 1;
      }
      blocks.push(`<blockquote>\n<p>${renderInline(quoted.join(' ').trim())}</p>\n</blockquote>`);
      index = cursor;
      continue;
    }

    if (UNORDERED_ITEM.test(line)) {
      const { items, next } = collectItems(lines, index, UNORDERED_ITEM);
      blocks.push(
        `<ul>\n${items.map((item) => `<li>${renderInline(item)}</li>`).join('\n')}\n</ul>`,
      );
      index = next;
      continue;
    }

    const ordered = ORDERED_ITEM.exec(line);
    if (ordered !== null) {
      const { items, next } = collectItems(lines, index, ORDERED_ITEM);
      const first = Number.parseInt(ordered[1] ?? '1', 10);
      const startAttribute = Number.isFinite(first) && first > 1 ? ` start="${first}"` : '';
      blocks.push(
        `<ol${startAttribute}>\n${items.map((item) => `<li>${renderInline(item)}</li>`).join('\n')}\n</ol>`,
      );
      index = next;
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? '';
      if (current.trim().length === 0) break;
      if (paragraph.length > 0 && isBlockStart(current)) break;
      paragraph.push(current.trim());
      index += 1;
    }
    blocks.push(`<p>${renderInline(paragraph.join(' '))}</p>`);
  }

  return blocks.join('\n');
}

/** A citation marker in rendered inline text: `[@key]` or `[@key, p. 12]`. */
const CITATION_MARKER = /\[@([^\]\s,]+)(?:,\s*[^\]]*)?\]/g;
const HTML_TAG = /<[^>]*>/g;
const CODE_OPEN = /<(?:code|pre)\b/i;
const CODE_CLOSE = /<\/(?:code|pre)>/i;

function renderCitationMarkers(text: string): string {
  return text.replace(
    CITATION_MARKER,
    (_match, key: string) => `<span class="citation-chip" data-cite-key="${key}">${key}</span>`,
  );
}

/**
 * Renders a note preview: `renderMarkdown`'s escaped HTML, with citation
 * markers outside code spans turned into inline chips.
 *
 * The substitution walks the generated tags, so only text between them is
 * rewritten; escaped user HTML and link attributes are left exactly as the
 * renderer produced them.
 */
export function renderNotePreview(markdown: string): string {
  const html = renderMarkdown(markdown);
  let output = '';
  let cursor = 0;
  let codeDepth = 0;

  for (const match of html.matchAll(HTML_TAG)) {
    const index = match.index ?? 0;
    const segment = html.slice(cursor, index);
    output += codeDepth === 0 ? renderCitationMarkers(segment) : segment;

    const tag = match[0];
    if (CODE_OPEN.test(tag)) codeDepth += 1;
    else if (CODE_CLOSE.test(tag)) codeDepth = Math.max(0, codeDepth - 1);

    output += tag;
    cursor = index + tag.length;
  }

  const tail = html.slice(cursor);
  output += codeDepth === 0 ? renderCitationMarkers(tail) : tail;
  return output;
}

/**
 * The text of the first level-one ATX heading, or `null`.
 *
 * The note editor derives its title from this while the title field is
 * untouched; emphasis markers are dropped because a title is plain text.
 */
export function firstHeading(markdown: string): string | null {
  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const match = H1.exec(line);
    if (match === null) continue;
    const text = (match[1] ?? '').replace(/\*\*/g, '').trim();
    return text.length > 0 ? text : null;
  }
  return null;
}
