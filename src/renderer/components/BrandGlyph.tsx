import React from 'react';
import type { HarnessGroup, HarnessKind } from '../../shared/types';
import {
  ANTIGRAVITY_PATH,
  CLAUDE_PATH,
  CODEX_PATH,
  ORCHESTRATOR_PATH,
  SUPERHARNESS_PIECE_PATHS,
} from './brandPaths';

export type Brand = 'superharness' | HarnessKind | HarnessGroup;

interface Props {
  brand: Brand;
  /** Pixel size; defaults to the 14px of the menus' line icons. */
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * One-color version of the Superharness mark or a harness logo, drawn in `currentColor` so it
 * takes the text color like a lucide icon. Use it where a logo sits among line icons (menus,
 * buttons); use HarnessLogo or SuperHarnessMark where the logo should show in its own colors.
 */
export const BrandGlyph: React.FC<Props> = ({ brand, size = 14, className = '', style }) => {
  const common = {
    width: size,
    height: size,
    fill: 'none',
    className: `shrink-0 ${className}`,
    style,
    'aria-hidden': true as const,
  };

  if (brand === 'superharness') {
    return (
      <svg {...common} viewBox="-1.6782 -0.75 15.3564 15.3564">
        {SUPERHARNESS_PIECE_PATHS.map((d) => (
          <path key={d.slice(0, 24)} d={d} fill="currentColor" />
        ))}
      </svg>
    );
  }
  if (brand === 'antigravity') {
    return (
      <svg {...common} viewBox="0 0 24 24">
        <path d={ANTIGRAVITY_PATH} fill="currentColor" />
      </svg>
    );
  }
  if (brand === 'codex') {
    return (
      <svg {...common} viewBox="0 0 24 24">
        <path d={CODEX_PATH} fill="currentColor" />
      </svg>
    );
  }
  if (brand === 'claude' || brand === 'claude-desktop' || brand === 'claude-cli' || brand === 'claude-tmux') {
    return (
      <svg {...common} viewBox="0 0 24 24">
        <path d={CLAUDE_PATH} fill="currentColor" />
      </svg>
    );
  }
  if (brand === 'muse') {
    return (
      <svg {...common} viewBox="0 0 24 24">
        <circle cx="12" cy="12" r="9.2" stroke="currentColor" strokeWidth="2.2" />
        <circle cx="12" cy="12" r="3.4" fill="currentColor" />
        <circle cx="18.8" cy="5.2" r="2.1" fill="currentColor" />
      </svg>
    );
  }
  if (brand === 'pi') {
    return (
      <svg {...common} viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3.6 7.4c1-1.5 2.4-2.2 4.2-2.2h12.6" />
        <path d="M9.4 5.6c0 5-0.6 9.8-2.6 13.6" />
        <path d="M15.6 5.6v10.6c0 1.6 0.8 2.6 2.2 2.6 0.8 0 1.5-0.3 2-0.9" />
      </svg>
    );
  }
  if (brand === 'opencode') {
    return (
      <svg {...common} viewBox="0 0 24 24">
        <rect x="4.2" y="3.2" width="15.6" height="17.6" rx="1.6" stroke="currentColor" strokeWidth="2.2" />
        <rect x="8.2" y="11.6" width="7.6" height="5.4" rx="0.6" fill="currentColor" />
      </svg>
    );
  }
  if (brand === 'grok') {
    return (
      <svg {...common} viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
        <path d="M17.6 5.2A8.6 8.6 0 1 0 19.9 15.2" />
        <path d="M4.4 20.6 20.6 3.4" />
      </svg>
    );
  }
  return (
    <svg {...common} viewBox="0 0 24 24">
      <path d={ORCHESTRATOR_PATH} fill="currentColor" />
    </svg>
  );
};
