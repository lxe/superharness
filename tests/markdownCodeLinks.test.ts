// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderMarkdownHtml } from '../src/renderer/utils/format';

describe('inline code that is a web address', () => {
  it('renders as a link around the code chip', () => {
    const html = renderMarkdownHtml('LAN: `http://192.168.0.102:8090/v1` (WebUI at `https://lxe-ubuntu-1.tail6026.ts.net:8090/`)');
    expect(html).toContain(
      '<a href="http://192.168.0.102:8090/v1" class="sh-code-link"><code>http://192.168.0.102:8090/v1</code></a>'
    );
    expect(html).toContain('<a href="https://lxe-ubuntu-1.tail6026.ts.net:8090/" class="sh-code-link">');
  });

  it('leaves other code alone', () => {
    const html = renderMarkdownHtml('Run `curl http://x/y` and `qwen4-best.q4x` or `ftp://host/file`.');
    expect(html).not.toContain('<a ');
    expect(html).toContain('<code>curl http://x/y</code>');
  });

  it('escapes the address', () => {
    const html = renderMarkdownHtml('`http://h/?a=1&b=2`');
    expect(html).toContain('<a href="http://h/?a=1&amp;b=2" class="sh-code-link"><code>http://h/?a=1&amp;b=2</code></a>');
  });

  it('does not nest a link inside a markdown link', () => {
    const html = renderMarkdownHtml('[`http://a/b`](http://a/b)');
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('<code>http://a/b</code>');
  });
});
