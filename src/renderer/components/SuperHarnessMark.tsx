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

  return (
    <svg
      width={size}
      height={size}
      viewBox="-2.4 -1.4 16.8 16.8"
      fill="none"
      className={`shrink-0 overflow-visible ${animated ? (isSpinner ? 'sh-mark-spinner' : 'sh-mark-animated') : ''} ${className}`}
      aria-label="Superharness"
    >
      <defs>
        <linearGradient id={gradId} x1="1" y1="0" x2="11" y2="14" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="currentColor" stopOpacity="1" />
          <stop offset="55%" stopColor="currentColor" stopOpacity={isSpinner ? '0.92' : '0.72'} />
          <stop offset="100%" stopColor="currentColor" stopOpacity={isSpinner ? '0.78' : '0.48'} />
        </linearGradient>
      </defs>
      {PIECE_PATHS.map((d, idx) => (
        <g
          key={idx}
          className={
            animated
              ? isSpinner
                ? `sh-mark-spin-piece sh-mark-spin-piece-${idx}`
                : `sh-mark-piece sh-mark-piece-${idx}`
              : undefined
          }
        >
          <path d={d} fill={animated ? `url(#${gradId})` : 'currentColor'} />
        </g>
      ))}
    </svg>
  );
};
