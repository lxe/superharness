import React, { useId } from 'react';
import type { HarnessGroup, HarnessKind } from '../../shared/types';
import { ANTIGRAVITY_PATH, CLAUDE_PATH, CODEX_PATH, GROK_PATHS, GROK_VIEWBOX, ORCHESTRATOR_PATH } from './brandPaths';

interface Props {
  harness: HarnessKind | HarnessGroup;
  size?: number;
  className?: string;
}

/**
 * Authentic, optically balanced 24x24 brand mark SVGs for each AI coding harness.
 */
export const HarnessLogo: React.FC<Props> = ({ harness, size = 15, className = '' }) => {
  const uid = useId().replace(/:/g, '');

  // Google Antigravity: smooth Gaussian A-arch ribbon with signature multi-stop spectrum
  if (harness === 'antigravity') {
    const baseGrad = `agy-base-${uid}`;
    const topGlow = `agy-top-${uid}`;
    const leftGlow = `agy-left-${uid}`;
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={`shrink-0 ${className}`}
        aria-label="Antigravity"
      >
        <defs>
          <linearGradient id={baseGrad} x1="12" y1="2.5" x2="12" y2="21.5" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#F97316" />
            <stop offset="32%" stopColor="#EA4335" />
            <stop offset="58%" stopColor="#3B82F6" />
            <stop offset="100%" stopColor="#4F9CF9" />
          </linearGradient>
          <radialGradient id={leftGlow} cx="34%" cy="32%" r="48%">
            <stop offset="0%" stopColor="#5BB957" stopOpacity="0.95" />
            <stop offset="55%" stopColor="#34A853" stopOpacity="0.45" />
            <stop offset="100%" stopColor="#3B82F6" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={topGlow} cx="50%" cy="16%" r="36%">
            <stop offset="0%" stopColor="#FBBC04" stopOpacity="0.95" />
            <stop offset="55%" stopColor="#F97316" stopOpacity="0.55" />
            <stop offset="100%" stopColor="#EA4335" stopOpacity="0" />
          </radialGradient>
        </defs>
        <path
          d={ANTIGRAVITY_PATH}
          fill={`url(#${baseGrad})`}
        />
        <path
          d={ANTIGRAVITY_PATH}
          fill={`url(#${leftGlow})`}
        />
        <path
          d={ANTIGRAVITY_PATH}
          fill={`url(#${topGlow})`}
        />
      </svg>
    );
  }

  // OpenAI Codex: authentic OpenAI 6-petal interwoven blossom in emerald
  if (harness === 'codex') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={`shrink-0 ${className}`}
        aria-label="Codex"
      >
        <path
          d={CODEX_PATH}
          fill="#10A37F"
        />
      </svg>
    );
  }

  // Anthropic Claude (Desktop / CLI / tmux / group): authentic Claude Spark starburst
  if (
    harness === 'claude' ||
    harness === 'claude-desktop' ||
    harness === 'claude-cli' ||
    harness === 'claude-tmux'
  ) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={`shrink-0 ${className}`}
        aria-label="Claude"
      >
        <path
          d={CLAUDE_PATH}
          fill="#D97757"
        />
      </svg>
    );
  }

  // Muse (Meta): orbital ring with a bright core and satellite spark,
  // in a sky-to-violet gradient echoing the Muse working orb.
  if (harness === 'muse') {
    const museGrad = `muse-grad-${uid}`;
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={`shrink-0 ${className}`}
        aria-label="Muse"
      >
        <defs>
          <linearGradient id={museGrad} x1="4" y1="4" x2="20" y2="20" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#38BDF8" />
            <stop offset="55%" stopColor="#818CF8" />
            <stop offset="100%" stopColor="#A855F7" />
          </linearGradient>
        </defs>
        <circle cx="12" cy="12" r="9.6" stroke={`url(#${museGrad})`} strokeWidth="2.4" />
        <circle cx="12" cy="12" r="3.6" fill={`url(#${museGrad})`} />
        <circle cx="18.8" cy="5.2" r="1.9" fill="#F0ABFC" />
      </svg>
    );
  }

  // Pi: a bold lowercase pi glyph (two legs under a bar) in cyan.
  if (harness === 'pi') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={`shrink-0 ${className}`}
        aria-label="Pi"
      >
        <path d="M3.6 7.4c1-1.5 2.4-2.2 4.2-2.2h12.6" stroke="#22D3EE" strokeWidth="2.6" strokeLinecap="round" />
        <path d="M9.4 5.6c0 5-0.6 9.8-2.6 13.6" stroke="#22D3EE" strokeWidth="2.6" strokeLinecap="round" />
        <path d="M15.6 5.6v10.6c0 1.6 0.8 2.6 2.2 2.6 0.8 0 1.5-0.3 2-0.9" stroke="#67E8F9" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  // OpenCode: a square frame with a solid block in its lower half, in lime.
  if (harness === 'opencode') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={`shrink-0 ${className}`}
        aria-label="OpenCode"
      >
        <rect x="4.2" y="3.2" width="15.6" height="17.6" rx="1.6" stroke="#A3E635" strokeWidth="2.4" />
        <rect x="8.2" y="11.6" width="7.6" height="5.4" rx="0.6" fill="#BEF264" />
      </svg>
    );
  }

  // Grok Build: xAI's Grok mark, in Grok Build's fuchsia.
  if (harness === 'grok') {
    return (
      <svg
        width={size}
        height={size}
        viewBox={GROK_VIEWBOX}
        fill="none"
        className={`shrink-0 ${className}`}
        aria-label="Grok Build"
      >
        {GROK_PATHS.map((d) => (
          <path key={d.slice(0, 12)} d={d} fill="#E879F9" />
        ))}
      </svg>
    );
  }

  // ACP agents: two opposed arrows (a protocol link to any agent) in amber.
  if (harness === 'acp') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={`shrink-0 ${className}`}
        aria-label="ACP agent"
      >
        <path d="M4 8.5h14.5M15 5l3.5 3.5L15 12" stroke="#FBBF24" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M20 15.5H5.5M9 12l-3.5 3.5L9 19" stroke="#FCD34D" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  // Master Orchestrator: crisp monochrome four-point star
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={`shrink-0 ${className}`}
      aria-label="Master Orchestrator"
    >
      <path
        d={ORCHESTRATOR_PATH}
        fill="currentColor"
      />
    </svg>
  );
};
