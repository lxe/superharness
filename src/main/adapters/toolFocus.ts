/**
 * The working row's line for a running tool call, close to what the harness's own terminal
 * shows: the call's description when it has one ("Run the unit tests"), else the command,
 * file, pattern or host it acts on. Falls back to "Running <tool>". Shared by the Claude, Pi
 * and Muse adapters, so it accepts each one's tool names (Bash, bash, read_file, ...) and
 * argument keys (file_path, path, cmd, ...).
 */
export function toolCallFocus(name: string, rawInput: unknown): string {
  let input: Record<string, unknown> = {};
  if (typeof rawInput === 'string') {
    try {
      const parsed = JSON.parse(rawInput);
      if (parsed && typeof parsed === 'object') input = parsed as Record<string, unknown>;
    } catch {
      /* not JSON: no arguments to show */
    }
  } else if (rawInput && typeof rawInput === 'object') {
    input = rawInput as Record<string, unknown>;
  }
  const str = (...keys: string[]) => {
    for (const k of keys) {
      const v = input[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (Array.isArray(v) && v.every((x) => typeof x === 'string') && v.length) return v.join(' ');
    }
    return '';
  };
  const clip = (t: string) => {
    const line = t.split('\n')[0].trim();
    return line.length > 80 ? `${line.slice(0, 79)}…` : line;
  };
  const base = (p: string) => p.split('/').filter(Boolean).pop() || p;
  const description = str('description');
  const file = str('file_path', 'path', 'filePath', 'file', 'target_file');
  const key = name.toLowerCase().replace(/[^a-z]/g, '');

  if (['bash', 'shell', 'execcommand', 'exec', 'runcommand', 'runterminalcommand', 'terminal'].includes(key)) {
    const cmd = str('command', 'cmd');
    return clip(description || (cmd ? `$ ${cmd}` : 'Running command'));
  }
  if (['read', 'readfile', 'view', 'cat', 'openfile'].includes(key)) return file ? `Reading ${base(file)}` : 'Reading';
  if (['edit', 'multiedit', 'editfile', 'strreplace', 'searchreplace', 'applypatch', 'patch'].includes(key)) {
    return file ? `Editing ${base(file)}` : 'Editing';
  }
  if (['write', 'writefile', 'create', 'createfile'].includes(key)) return file ? `Writing ${base(file)}` : 'Writing';
  if (['grep', 'search', 'rg', 'searchfiles', 'codesearch'].includes(key)) {
    const pattern = str('pattern', 'query', 'regex');
    return pattern ? clip(`Searching for ${pattern}`) : 'Searching';
  }
  if (['glob', 'find', 'ls', 'listdir', 'listfiles', 'list'].includes(key)) {
    const pattern = str('pattern', 'glob', 'path');
    return pattern ? clip(`Finding ${pattern}`) : 'Finding files';
  }
  if (['webfetch', 'fetch', 'fetchurl'].includes(key)) {
    try {
      return `Fetching ${new URL(str('url')).host}`;
    } catch {
      return 'Fetching a page';
    }
  }
  if (['websearch', 'search_web', 'searchweb'].includes(key)) {
    const q = str('query', 'q');
    return q ? clip(`Searching the web: ${q}`) : 'Searching the web';
  }
  return clip(description || `Running ${name}`);
}
