import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MenuFilter, MenuItem, MenuList, PopoverSurface } from '../src/renderer/ui';

describe('Filterable menu design primitives', () => {
  it('uses the compact popover inset and matching filter/row radii', () => {
    const surface = renderToStaticMarkup(React.createElement(PopoverSurface, { compact: true }));
    const filter = renderToStaticMarkup(React.createElement(MenuFilter, { value: '', onChange: () => {} }));
    const row = renderToStaticMarkup(React.createElement(MenuItem, { active: true }, 'Selected model'));
    const list = renderToStaticMarkup(React.createElement(MenuList));

    expect(surface).toContain('rounded-xl');
    expect(surface).toContain('p-1.5');
    expect(filter).toContain('rounded-lg');
    expect(row).toContain('rounded-lg');
    expect(filter).toContain('pl-2.5');
    expect(row).toContain('px-2.5');
    expect(list).toContain('scrollbar-gutter:stable');
  });

  it('provides an accessible label and a clear action only when there is a query', () => {
    const props = { placeholder: 'Filter models…', onChange: () => {} };
    const empty = renderToStaticMarkup(React.createElement(MenuFilter, { ...props, value: '' }));
    const filled = renderToStaticMarkup(React.createElement(MenuFilter, { ...props, value: 'GPT' }));

    expect(empty).toContain('aria-label="Filter models…"');
    expect(empty).not.toContain('aria-label="Clear filter"');
    expect(filled).toContain('value="GPT"');
    expect(filled).toContain('aria-label="Clear filter"');
  });
});
