import React, { useId } from 'react';
import { SUPERHARNESS_PIECE_PATHS as PIECE_PATHS } from './brandPaths';

interface SuperHarnessMarkProps {
  size?: number;
  animated?: boolean;
  /** 'ambient' = gentle slow undulation (Settings); 'spinner' = brisk kinetic working wave (WorkingOrb). */
  mode?: 'ambient' | 'spinner';
  className?: string;
}



/**
 * Superharness porcelain sculptural mark.
 * When `animated` is true, the 4 isometric pieces gently undulate out of phase
 * and expand slightly on hover.
 */
export const SuperHarnessMark: React.FC<SuperHarnessMarkProps> = ({
  size = 64,
  animated = false,
  mode = 'ambient',
  className = '',
}) => {
  const uid = useId().replace(/:/g, '');
  const gradId = `sh-porcelain-${uid}`;
  const isSpinner = animated && mode === 'spinner';

  if (animated) {
    // Render each animated piece as its own compositable SVG layer so Chromium animates
    // `transform` + `opacity` purely on the GPU compositor instead of triggering
    // main-thread SVG group layout + paint every frame.
    return (
      <span
        role="img"
        aria-label="Superharness"
        style={{ width: size, height: size }}
        className={`relative inline-block shrink-0 ${isSpinner ? 'sh-mark-spinner' : 'sh-mark-animated'} ${className}`}
      >
        {PIECE_PATHS.map((d, idx) => (
          <svg
            key={idx}
            width={size}
            height={size}
            viewBox="-2.4 -1.4 16.8 16.8"
            fill="none"
            aria-hidden="true"
            className={`absolute inset-0 overflow-visible ${
              isSpinner
                ? `sh-mark-spin-piece sh-mark-spin-piece-${idx}`
                : `sh-mark-piece sh-mark-piece-${idx}`
            }`}
          >
            <defs>
              <linearGradient
                id={`${gradId}-${idx}`}
                x1="1"
                y1="0"
                x2="11"
                y2="14"
                gradientUnits="userSpaceOnUse"
              >
                <stop offset="0%" stopColor="currentColor" stopOpacity="1" />
                <stop offset="55%" stopColor="currentColor" stopOpacity={isSpinner ? '0.92' : '0.72'} />
                <stop offset="100%" stopColor="currentColor" stopOpacity={isSpinner ? '0.78' : '0.48'} />
              </linearGradient>
            </defs>
            <path d={d} fill={`url(#${gradId}-${idx})`} />
          </svg>
        ))}
      </span>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="-2.4 -1.4 16.8 16.8"
      fill="none"
      className={`shrink-0 overflow-visible ${className}`}
      aria-label="Superharness"
    >
      {PIECE_PATHS.map((d, idx) => (
        <path key={idx} d={d} fill="currentColor" />
      ))}
    </svg>
  );
};
