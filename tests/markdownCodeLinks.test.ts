// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { parseSidecarLinkHref, renderMarkdownHtml } from '../src/renderer/utils/format';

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

  it('wraps rendered markdown tables in a horizontal scroll container', () => {
    const md = [
      '| Strategy / Run | Window | Net Return | CAGR | Sharpe |',
      '| --- | --- | ---: | ---: | ---: |',
      '| GrandFusion C2 | 2020–2026 | `+472.93%` | `+28.40%` | `1.469` |',
    ].join('\n');
    const html = renderMarkdownHtml(md);
    expect(html).toContain('<div class="sh-md-table-wrap"><table>');
    expect(html).toContain('</table></div>');
    expect(html.match(/sh-md-table-wrap/g)).toHaveLength(1);
  });

  it('preserves sidecar:// UI plugin links through DOMPurify', () => {
    const html = renderMarkdownHtml('[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)');
    expect(html).toContain('href="sidecar://swarm/swarm_board/?auto_open=false"');
    expect(html).toContain('>Open the Swarm UI</a>');

    expect(parseSidecarLinkHref('sidecar://swarm/swarm_board/?auto_open=false')).toEqual({
      sidecarId: 'swarm/swarm_board',
      viewPath: '/?auto_open=false',
      isSwarmBoard: true,
    });
    expect(parseSidecarLinkHref('sidecar://figma/canvas?node=1')).toEqual({
      sidecarId: 'figma/canvas',
      viewPath: '?node=1',
      isSwarmBoard: false,
    });
    expect(parseSidecarLinkHref('https://example.com')).toBeNull();
  });
});
