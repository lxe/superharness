import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readFilePreview } from '../src/main/services/systemLauncher';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('HTML and SVG file preview', () => {
  it('classifies .html and .htm files as kind "html" while returning UTF-8 source', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-html-preview-'));
    tempDirs.push(dir);
    const htmlPath = path.join(dir, '12-year-chart.html');
    const htmPath = path.join(dir, 'REPORT.HTM');
    const markup = '<!doctype html><html><body><h1>12-Year Chart</h1></body></html>\n';
    fs.writeFileSync(htmlPath, markup, 'utf8');
    fs.writeFileSync(htmPath, markup, 'utf8');

    const htmlPreview = await readFilePreview(htmlPath, 2, 4);
    expect(htmlPreview.kind).toBe('html');
    expect(htmlPreview.isDirectory).toBe(false);
    expect(htmlPreview.content).toBe(markup);
    expect(htmlPreview.startLine).toBe(2);
    expect(htmlPreview.endLine).toBe(4);
    expect(htmlPreview.lineCount).toBe(2);

    const htmPreview = await readFilePreview(htmPath);
    expect(htmPreview.kind).toBe('html');
    expect(htmPreview.content).toBe(markup);
  });

  it('classifies .svg files as kind "svg" while returning UTF-8 markup for source inspection', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-svg-preview-'));
    tempDirs.push(dir);
    const svgPath = path.join(dir, 'chart.svg');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><path d="M0 50 L100 0"/></svg>\n';
    fs.writeFileSync(svgPath, svg, 'utf8');

    const preview = await readFilePreview(svgPath);
    expect(preview.kind).toBe('svg');
    expect(preview.isDirectory).toBe(false);
    expect(preview.name).toBe('chart.svg');
    expect(preview.content).toBe(svg);
    expect(preview.sizeBytes).toBe(Buffer.byteLength(svg, 'utf8'));
  });
});
