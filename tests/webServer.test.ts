import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebServer, type WebHandler } from '../src/main/services/webServer';
import { INVOKE_CHANNELS, SEND_CHANNELS } from '../src/shared/ipcChannels';

let server: WebServer | null = null;
afterEach(() => server?.close());

async function start(handlers: Record<string, WebHandler>, media: (r: Request) => Response = () => new Response('m', { status: 200 })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-web-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html><head><meta http-equiv="Content-Security-Policy" content="default-src https:"><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head><body>app</body></html>');
  fs.writeFileSync(path.join(os.tmpdir(), 'sh-web-secret.txt'), 'outside');
  server = new WebServer({
    host: '127.0.0.1',
    port: 0,
    token: 'tok-123',
    rendererDir: dir,
    handlers: new Map(Object.entries(handlers)),
    media,
  });
  await server.start();
  return `http://127.0.0.1:${server.port}`;
}

const cookie = { cookie: 'sh_web=tok-123' };
const rpc = (base: string, channel: string, args: unknown[], headers: Record<string, string> = {}) =>
  fetch(`${base}/rpc/${channel}`, { method: 'POST', headers: { ...cookie, 'x-superharness': '1', ...headers }, body: JSON.stringify(args) });

describe('WebServer', () => {
  it('needs the token, then trades it for a cookie', async () => {
    const base = await start({});
    expect((await fetch(`${base}/`)).status).toBe(401);
    expect((await fetch(`${base}/`, { headers: { cookie: 'sh_web=wrong-1' } })).status).toBe(401);
    const login = await fetch(`${base}/?token=tok-123&x=1`, { redirect: 'manual' });
    expect(login.status).toBe(303);
    expect(login.headers.get('location')).toBe('/?x=1');
    expect(login.headers.get('set-cookie')).toMatch(/sh_web=tok-123; HttpOnly/);
    const page = await (await fetch(`${base}/`, { headers: cookie })).text();
    expect(page).toContain('web-bridge.js');
    expect(page).toMatch(/Content-Security-Policy.*web-bridge\.js/s);
    // No inline scripts: the renderer's CSP (script-src 'self') would block them.
    expect(page).not.toMatch(/<script>/);
    expect(page).toContain('<meta name="viewport" content="width=1024" />');
  });

  it('runs IPC handlers over RPC, refuses cross-site posts and unknown channels', async () => {
    const base = await start({ 'sh:send': (id, text) => ({ ok: true, echo: `${id}:${text}` }), 'sh:abort': () => { throw new Error('bad'); } });
    expect(await (await rpc(base, 'sh:send', ['s1', 'hi'])).json()).toEqual({ result: { ok: true, echo: 's1:hi' } });
    expect((await rpc(base, 'sh:send', [], { 'x-superharness': '0' })).status).toBe(403);
    expect((await rpc(base, 'sh:nope', [])).status).toBe(404);
    expect(await (await rpc(base, 'sh:abort', [])).json()).toEqual({ error: 'bad' });
  });

  it('refuses native-only channels even when a handler is registered', async () => {
    let calls = 0;
    const native = ['sh:pick-directory', 'sh:read-clipboard-image', 'sh:open-path', 'sh:set-shortcut-recording'];
    const base = await start({ ...Object.fromEntries(native.map((c) => [c, () => ++calls])), 'sh:user-activity': () => ++calls });
    for (const ch of native) expect((await rpc(base, ch, [])).status).toBe(404);
    expect(calls).toBe(0);
    expect((await rpc(base, 'sh:user-activity', [])).status).toBe(200);
    expect(calls).toBe(1);
  });

  it('sandboxes media so a served HTML file cannot act as the app', async () => {
    const base = await start({}, () => new Response('<script>1</script>', { headers: { 'Content-Type': 'text/html' } }));
    const plain = await fetch(`${base}/media?path=/x.html`, { headers: cookie });
    expect(plain.headers.get('content-security-policy')).toBe('sandbox');
    expect(plain.headers.get('x-content-type-options')).toBe('nosniff');
    const embed = await fetch(`${base}/media?path=/x.html&embed=1`, { headers: cookie });
    expect(embed.headers.get('content-security-policy')).toBe('sandbox allow-scripts');
    expect(embed.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('rotating the token signs out the old cookie and closes event streams', async () => {
    const base = await start({ 'sh:send': () => 'ok' });
    const res = await fetch(`${base}/events`, { headers: cookie });
    const reader = res.body!.getReader();
    await reader.read();
    server!.setToken('tok-456');
    expect((await reader.read()).done).toBe(true);
    expect((await rpc(base, 'sh:send', [])).status).toBe(401);
    expect((await rpc(base, 'sh:send', [], { cookie: 'sh_web=tok-456' })).status).toBe(200);
  });

  it('does not serve files outside the renderer folder', async () => {
    const base = await start({});
    const res = await fetch(`${base}/..%2Fsh-web-secret.txt`, { headers: cookie });
    expect(res.status).toBe(404);
  });

  it('streams broadcasts to connected browsers', async () => {
    const base = await start({});
    const res = await fetch(`${base}/events`, { headers: cookie });
    const reader = res.body!.getReader();
    await reader.read(); // ": connected"
    server!.broadcast('sh:state-changed', { n: 1 });
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain('{"channel":"sh:state-changed","payload":{"n":1}}');
    await reader.cancel();
  });

  it('bridge exposes every channel and stands in for each native-only one', async () => {
    const base = await start({});
    const js = await (await fetch(`${base}/web-bridge.js`, { headers: cookie })).text();
    expect(js).toContain('window.__SH_WEB__ = true');
    const all = { ...INVOKE_CHANNELS, ...SEND_CHANNELS };
    for (const { channel } of Object.values(all)) expect(js).toContain(`"${channel}"`);
    for (const [method, { web }] of Object.entries(all)) {
      if (!web) expect(js).toContain(`api.${method} =`);
    }
  });
});
