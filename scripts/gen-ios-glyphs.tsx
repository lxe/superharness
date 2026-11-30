// Writes one-color template image sets for iOS (menus, buttons) from the same path data as the
// desktop's BrandGlyph, so both apps draw identical marks. Run: npx tsx scripts/gen-ios-glyphs.tsx
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BrandGlyph, type Brand } from '../src/renderer/components/BrandGlyph';

const OUT = path.join(__dirname, '..', 'ios', 'SuperHarness', 'Resources', 'Assets.xcassets');
const brands: Array<[string, Brand]> = [
  ['GlyphSuperharness', 'superharness'],
  ['GlyphClaude', 'claude'],
  ['GlyphCodex', 'codex'],
  ['GlyphAntigravity', 'antigravity'],
  ['GlyphMuse', 'muse'],
  ['GlyphPi', 'pi'],
  ['GlyphOpenCode', 'opencode'],
  ['GlyphGrok', 'grok'],
  ['GlyphMaster', 'master' as Brand],
];
for (const [name, brand] of brands) {
  // 20pt canvas like an SF Symbol in a menu; the mark keeps BrandGlyph's own padding.
  let svg = renderToStaticMarkup(<BrandGlyph brand={brand} size={20} />);
  svg = svg
    .replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ')
    .replace(/ class="[^"]*"/, '')
    .replace(/ aria-hidden="true"/, '')
    .replace(/currentColor/g, '#000000');
  const dir = path.join(OUT, `${name}.imageset`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.svg`), svg + '\n');
  fs.writeFileSync(
    path.join(dir, 'Contents.json'),
    JSON.stringify(
      {
        images: [{ filename: `${name}.svg`, idiom: 'universal' }],
        info: { author: 'xcode', version: 1 },
        properties: { 'preserves-vector-representation': true, 'template-rendering-intent': 'template' },
      },
      null,
      2
    ) + '\n'
  );
  console.log(name);
}
