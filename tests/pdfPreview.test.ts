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

describe('PDF file preview', () => {
  it('classifies .pdf files as kind "pdf" instead of binary', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-pdf-preview-'));
    tempDirs.push(dir);
    const pdfPath = path.join(dir, 'Разговор с папой.pdf');
    // Minimal PDF header + NUL byte to confirm it is not misclassified as generic binary
    const payload = Buffer.from('%PDF-1.4\n%\u0000\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'binary');
    fs.writeFileSync(pdfPath, payload);

    const preview = await readFilePreview(pdfPath);
    expect(preview.kind).toBe('pdf');
    expect(preview.isDirectory).toBe(false);
    expect(preview.name).toBe('Разговор с папой.pdf');
    expect(preview.sizeBytes).toBe(payload.length);
  });

  it('handles uppercase .PDF extensions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-pdf-preview-'));
    tempDirs.push(dir);
    const pdfPath = path.join(dir, 'SPEC.PDF');
    fs.writeFileSync(pdfPath, '%PDF-1.7\n%%EOF\n');

    const preview = await readFilePreview(pdfPath);
    expect(preview.kind).toBe('pdf');
  });
});
