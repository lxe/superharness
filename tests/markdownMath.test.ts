// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderMarkdownHtml } from '../src/renderer/utils/format';

const hasMath = (html: string) => html.includes('class="katex"');

describe('LaTeX math in chat markdown', () => {
  it('renders inline $…$ and \\(…\\)', () => {
    expect(hasMath(renderMarkdownHtml('Energy is $E = mc^2$ here.'))).toBe(true);
    expect(hasMath(renderMarkdownHtml('Energy is \\(E = mc^2\\) here.'))).toBe(true);
    expect(renderMarkdownHtml('Energy is $E = mc^2$ here.')).not.toContain('$E');
  });

  it('renders the throughput line from the screenshot', () => {
    const html = renderMarkdownHtml('Peak is $2150\\text{ GOPS/s} \\times 0.8 = 1720\\text{ GOPS/s}$ on paper.');
    expect(hasMath(html)).toBe(true);
    // The visible part has the rendered text; the raw LaTeX only survives in the MathML annotation.
    const visible = html.slice(html.indexOf('katex-html'));
    expect(visible).toContain('GOPS/s');
    expect(visible).not.toContain('\\text');
  });

  it('renders display math on its own lines, even spanning a blank line', () => {
    const html = renderMarkdownHtml('Before\n\n$$\n\\sum_{i=1}^{n} i\n\n= \\frac{n(n+1)}{2}\n$$\n\nAfter');
    expect(html).toContain('sh-md-math');
    expect(html).toContain('katex-display');
    expect(html).toContain('<p>After</p>');
    expect(html).not.toContain('$$');
    expect(renderMarkdownHtml('\\[\na^2 + b^2 = c^2\n\\]')).toContain('katex-display');
  });

  it('renders $$…$$ inside a sentence as display math', () => {
    expect(renderMarkdownHtml('so $$x^2$$ holds')).toContain('katex-display');
  });

  it('leaves dollar amounts and shell variables as text', () => {
    for (const text of ['It costs $5 and $10.', 'From $5-$10 a month', 'Use $HOME/$USER here', 'Pay $ 5 now $']) {
      const html = renderMarkdownHtml(text);
      expect(hasMath(html), text).toBe(false);
    }
    expect(renderMarkdownHtml('It costs $5 and $10.')).toContain('$5 and $10');
  });

  it('leaves math in code spans and code blocks alone', () => {
    const span = renderMarkdownHtml('Write `$x^2$` literally');
    expect(hasMath(span)).toBe(false);
    expect(span).toContain('<code>$x^2$</code>');
    const block = renderMarkdownHtml('```\n$$x^2$$\necho $HOME\n```');
    expect(hasMath(block)).toBe(false);
    expect(block).toContain('$$x^2$$');
  });

  it('shows the source when KaTeX cannot parse it', () => {
    const html = renderMarkdownHtml('Broken $\\notacommand{x}$ math');
    expect(hasMath(html)).toBe(false);
    expect(html).toContain('$\\notacommand{x}$');
    expect(renderMarkdownHtml('$$\n\\frac{1}{\n$$')).toContain('<p>$$');
  });

  it('keeps ordinary markdown working around math', () => {
    const html = renderMarkdownHtml('**Bold** and $a_1$ and [a link](https://example.com)');
    expect(html).toContain('<strong>Bold</strong>');
    expect(html).toContain('href="https://example.com"');
    expect(hasMath(html)).toBe(true);
  });
});

it('preserves KaTeX layout and accessibility without allowing transcript styles or MathML', () => {
  const html = renderMarkdownHtml('Test $x^2$ and <span style="position:fixed">plain</span> <math></math>');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  expect(doc.querySelector('.katex-html [style]')).not.toBeNull();
  expect(doc.querySelector('.katex-mathml math')).not.toBeNull();
  expect(doc.querySelectorAll('math')).toHaveLength(1);
  expect(html).not.toContain('position:fixed');
});
