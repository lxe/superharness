import { describe, expect, it } from 'vitest';
import { claudeToolFocus } from '../src/main/adapters/claudeAdapter';

describe("the working row's line for a running Claude tool", () => {
  it('shows what the call does, like the terminal, not just the tool name', () => {
    expect(claudeToolFocus('Bash', { command: 'npm test', description: 'Run the unit tests' })).toBe('Run the unit tests');
    expect(claudeToolFocus('Bash', { command: 'git status\ngit log' })).toBe('$ git status');
    expect(claudeToolFocus('Read', { file_path: '/a/b/claudeAdapter.ts' })).toBe('Reading claudeAdapter.ts');
    expect(claudeToolFocus('Edit', { file_path: '/a/x.swift' })).toBe('Editing x.swift');
    expect(claudeToolFocus('Grep', { pattern: 'activeTool' })).toBe('Searching for activeTool');
    expect(claudeToolFocus('WebFetch', { url: 'https://example.com/a' })).toBe('Fetching example.com');
    expect(claudeToolFocus('Agent', { description: 'Review the diff' })).toBe('Review the diff');
    expect(claudeToolFocus('TodoWrite', {})).toBe('Running TodoWrite');
    expect(claudeToolFocus('Bash', { description: 'x'.repeat(120) }).length).toBe(80);
  });
});

describe('the same line for Pi and Muse tool names', () => {
  it('reads lowercase names, path/cmd keys and JSON-string arguments', () => {
    expect(claudeToolFocus('bash', { command: 'ls -la' })).toBe('$ ls -la');
    expect(claudeToolFocus('read', { path: '/x/y/notes.md' })).toBe('Reading notes.md');
    expect(claudeToolFocus('read_file', '{"path":"/a/b.ts"}')).toBe('Reading b.ts');
    expect(claudeToolFocus('bash', { command: 'make', description: 'Build it' })).toBe('Build it');
    expect(claudeToolFocus('apply_patch', {})).toBe('Editing');
  });
});
