import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  firstHeading,
  renderMarkdown,
  renderNotePreview,
} from '../../../src/lib/markdown';

describe('escapeHtml', () => {
  it('escapes the five significant characters', () => {
    expect(escapeHtml('<a href="x">&\'</a>')).toBe(
      '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;',
    );
  });

  it('leaves ordinary text and unicode alone', () => {
    expect(escapeHtml('naïve — café')).toBe('naïve — café');
  });
});

describe('renderMarkdown blocks', () => {
  it.each([
    { label: 'h1', markdown: '# Title', html: '<h1>Title</h1>' },
    { label: 'h2', markdown: '## Section', html: '<h2>Section</h2>' },
    { label: 'h3', markdown: '### Detail', html: '<h3>Detail</h3>' },
    { label: 'h4', markdown: '#### Aside', html: '<h4>Aside</h4>' },
    { label: 'a fifth hash level', markdown: '##### Deep', html: '<p>##### Deep</p>' },
    { label: 'a hash without a space', markdown: '#NotATitle', html: '<p>#NotATitle</p>' },
    {
      label: 'an unordered list',
      markdown: '- one\n- two\n* three',
      html: '<ul>\n<li>one</li>\n<li>two</li>\n<li>three</li>\n</ul>',
    },
    {
      label: 'an ordered list',
      markdown: '1. one\n2. two',
      html: '<ol>\n<li>one</li>\n<li>two</li>\n</ol>',
    },
    {
      label: 'an ordered list that does not start at one',
      markdown: '3. three\n4. four',
      html: '<ol start="3">\n<li>three</li>\n<li>four</li>\n</ol>',
    },
    {
      label: 'a blockquote',
      markdown: '> quoted line\n> second line',
      html: '<blockquote>\n<p>quoted line second line</p>\n</blockquote>',
    },
    {
      label: 'a fenced code block',
      markdown: '```\nconst a = 1 < 2;\n```',
      html: '<pre><code>const a = 1 &lt; 2;</code></pre>',
    },
    {
      label: 'a fenced code block with a language',
      markdown: '```ts\nlet a = 1;\n```',
      html: '<pre><code class="language-ts">let a = 1;</code></pre>',
    },
    {
      label: 'consecutive lines in one paragraph',
      markdown: 'first line\nsecond line',
      html: '<p>first line second line</p>',
    },
    {
      label: 'two paragraphs',
      markdown: 'one\n\ntwo',
      html: '<p>one</p>\n<p>two</p>',
    },
    {
      label: 'a paragraph followed by a heading without a blank line',
      markdown: 'text\n# Heading',
      html: '<p>text</p>\n<h1>Heading</h1>',
    },
    {
      label: 'a paragraph followed by a list without a blank line',
      markdown: 'text\n- item',
      html: '<p>text</p>\n<ul>\n<li>item</li>\n</ul>',
    },
    { label: 'an empty string', markdown: '', html: '' },
    { label: 'only blank lines', markdown: '\n\n\n', html: '' },
    {
      label: 'CRLF input',
      markdown: '# Title\r\n\r\nBody',
      html: '<h1>Title</h1>\n<p>Body</p>',
    },
  ])('renders $label', ({ markdown, html }) => {
    expect(renderMarkdown(markdown)).toBe(html);
  });

  it('joins list and paragraph blocks in document order', () => {
    expect(renderMarkdown('# Log\n\n- a\n- b\n\ntail')).toBe(
      '<h1>Log</h1>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n<p>tail</p>',
    );
  });

  it('is deterministic', () => {
    const markdown = '# A\n\n**b** and [c](https://example.com)\n\n```\nd\n```';
    expect(renderMarkdown(markdown)).toBe(renderMarkdown(markdown));
  });
});

describe('renderMarkdown inline', () => {
  it.each([
    {
      label: 'bold',
      markdown: 'a **bold** word',
      html: '<p>a <strong>bold</strong> word</p>',
    },
    {
      label: 'star italic',
      markdown: 'an *italic* word',
      html: '<p>an <em>italic</em> word</p>',
    },
    {
      label: 'underscore italic',
      markdown: 'an _italic_ word',
      html: '<p>an <em>italic</em> word</p>',
    },
    {
      label: 'two italic spans on one line',
      markdown: '*one* and *two*',
      html: '<p><em>one</em> and <em>two</em></p>',
    },
    {
      label: 'snake_case identifiers untouched',
      markdown: 'call snake_case_name here',
      html: '<p>call snake_case_name here</p>',
    },
    {
      label: 'inline code',
      markdown: 'run `npm run build` now',
      html: '<p>run <code>npm run build</code> now</p>',
    },
    {
      label: 'inline code protected from emphasis',
      markdown: '`**not bold**`',
      html: '<p><code>**not bold**</code></p>',
    },
    {
      label: 'an unmatched backtick as text',
      markdown: 'a ` lone tick',
      html: '<p>a ` lone tick</p>',
    },
    {
      label: 'a link',
      markdown: 'see [the docs](https://example.com/docs)',
      html: '<p>see <a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">the docs</a></p>',
    },
    {
      label: 'a link with emphasis in its text',
      markdown: '[**bold** link](https://example.com)',
      html: '<p><a href="https://example.com" target="_blank" rel="noopener noreferrer"><strong>bold</strong> link</a></p>',
    },
    {
      label: 'emphasis inside a heading',
      markdown: '## **Strong** heading',
      html: '<h2><strong>Strong</strong> heading</h2>',
    },
    {
      label: 'a citation marker as plain text',
      markdown: 'this matters [@okafor2024sparse]',
      html: '<p>this matters [@okafor2024sparse]</p>',
    },
  ])('renders $label', ({ markdown, html }) => {
    expect(renderMarkdown(markdown)).toBe(html);
  });
});

describe('renderMarkdown safety', () => {
  it('renders a script tag as text', () => {
    const html = renderMarkdown('<script>alert(1)</script>');

    expect(html).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
    expect(html).not.toContain('<script');
  });

  it('escapes raw HTML in every construct', () => {
    expect(renderMarkdown('# <img src=x onerror=alert(1)>')).toBe(
      '<h1>&lt;img src=x onerror=alert(1)&gt;</h1>',
    );
    expect(renderMarkdown('```\n<b>raw</b>\n```')).toBe(
      '<pre><code>&lt;b&gt;raw&lt;/b&gt;</code></pre>',
    );
    expect(renderMarkdown('`<b>raw</b>`')).toBe('<p><code>&lt;b&gt;raw&lt;/b&gt;</code></p>');
    expect(renderMarkdown('- <b>raw</b>')).toBe('<ul>\n<li>&lt;b&gt;raw&lt;/b&gt;</li>\n</ul>');
  });

  it.each([
    ['javascript:', '[click](javascript:alert(1))'],
    ['javascript: in mixed case', '[click](JaVaScRiPt:alert(1))'],
    ['vbscript:', '[click](vbscript:msgbox(1))'],
    ['a data URL', '[click](data:text/html;base64,PHNjcmlwdD4=)'],
    ['a relative path', '[click](/notes/1)'],
  ])('does not create an anchor for %s', (_label, markdown) => {
    const html = renderMarkdown(markdown);

    expect(html).not.toContain('<a ');
    expect(html.toLowerCase()).not.toContain('javascript:');
    expect(html.toLowerCase()).not.toContain('vbscript:');
    expect(html).not.toContain('data:');
  });

  it('keeps a quote in a URL from closing the attribute', () => {
    const html = renderMarkdown('[x](https://a.example/"onmouseover="alert(1))');

    expect(html).not.toContain('onmouseover="');
    expect(html).toContain('&quot;');
  });

  it('allows http as well as https', () => {
    expect(renderMarkdown('[x](http://example.com)')).toContain('href="http://example.com"');
  });
});

describe('renderNotePreview', () => {
  it('renders a citation marker as an inline chip', () => {
    expect(renderNotePreview('this matters [@okafor2024sparse]')).toBe(
      '<p>this matters <span class="citation-chip" data-cite-key="okafor2024sparse">okafor2024sparse</span></p>',
    );
  });

  it('keeps a script tag as text', () => {
    const html = renderNotePreview('<script>alert(1)</script>');

    expect(html).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
    expect(html).not.toContain('<script');
  });

  it('still renders a normal link', () => {
    expect(renderNotePreview('see [the docs](https://example.com/docs)')).toBe(
      '<p>see <a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">the docs</a></p>',
    );
  });

  it('leaves a marker inside a code span alone', () => {
    expect(renderNotePreview('`[@okafor2024sparse]`')).toBe(
      '<p><code>[@okafor2024sparse]</code></p>',
    );
  });
});

describe('renderMarkdown malformed input', () => {
  it.each([
    {
      label: 'an unterminated fence becomes a paragraph',
      markdown: '```js\nconst a = 1;',
      html: '<p>```js const a = 1;</p>',
    },
    {
      label: 'a dash without a space is not a list',
      markdown: '-not a list',
      html: '<p>-not a list</p>',
    },
    {
      label: 'a number without a space is not a list',
      markdown: '1.not a list',
      html: '<p>1.not a list</p>',
    },
    {
      label: 'a list followed by a broken item',
      markdown: '- one\n-not a list',
      html: '<ul>\n<li>one</li>\n</ul>\n<p>-not a list</p>',
    },
    {
      label: 'an empty heading is a paragraph of hashes',
      markdown: '#',
      html: '<p>#</p>',
    },
    {
      label: 'a bare quote marker',
      markdown: '>',
      html: '<blockquote>\n<p></p>\n</blockquote>',
    },
    {
      label: 'an unmatched bracket',
      markdown: '[not a link(https://example.com)',
      html: '<p>[not a link(https://example.com)</p>',
    },
  ])('$label', ({ markdown, html }) => {
    expect(renderMarkdown(markdown)).toBe(html);
  });

  it('does not throw on unusual unicode or control characters', () => {
    expect(() => renderMarkdown('🙂 **é** \u0000 \u0001')).not.toThrow();
  });
});

describe('firstHeading', () => {
  it.each([
    { label: 'a level-one heading', markdown: '# Reading log\n\nBody', expected: 'Reading log' },
    {
      label: 'the first H1 after subheadings',
      markdown: '## Sub\n\n# Real title',
      expected: 'Real title',
    },
    { label: 'surrounding spaces', markdown: '#   Spaced   ', expected: 'Spaced' },
    { label: 'emphasis markers', markdown: '# **Bold** title', expected: 'Bold title' },
    { label: 'CRLF input', markdown: '# First\r\n# Second', expected: 'First' },
    { label: 'no heading', markdown: 'just text', expected: null },
    { label: 'a level-two heading only', markdown: '## Only two', expected: null },
    { label: 'an empty heading', markdown: '#   ', expected: null },
    { label: 'an empty string', markdown: '', expected: null },
  ])('reads $label', ({ markdown, expected }) => {
    expect(firstHeading(markdown)).toBe(expected);
  });
});
