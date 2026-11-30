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
