import React from 'react';
import { progressTone, type ProgressTone } from './ProgressBar';

export interface IconGaugeProps {
  label: string;
  icon?: React.ReactNode;
  active?: boolean;
  working?: boolean;
  notice?: string;
  /** Percent used. A null reading leaves the track empty. */
  progress?: { value: number | null; tone: ProgressTone; estimated?: boolean };
}

const GAUGE_COLORS: Record<ProgressTone, { stroke: string }> = {
  antigravity: { stroke: '#60a5fa' },
  codex: { stroke: '#10a37f' },
  claude: { stroke: '#d97757' },
  pi: { stroke: '#22d3ee' },
  opencode: { stroke: '#a3e635' },
  grok: { stroke: '#e879f9' },
  acp: { stroke: '#fbbf24' },
  muse: { stroke: '#a855f7' },
  warning: { stroke: '#fbbf24' },
  danger: { stroke: '#fb7185' },
  neutral: { stroke: '#d4d4d8' },
  auto: { stroke: '#818cf8' },
};

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * Matches iOS `SHRadialGauge.brightened(_:)`: lighter, still-saturated version
 * of `hex` in the same hue (sat * 0.82, brightness * 1.3 + 0.08).
 */
function brightenedRgb(hex: string): [number, number, number] {
  const [r8, g8, b8] = hexToRgb(hex);
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;

  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  const s = (max === 0 ? 0 : d / max) * 0.82;
  const v = Math.min(1, max * 1.3 + 0.08);

  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  let nr = v;
  let ng = t;
  let nb = p;
  switch (i % 6) {
    case 1:
      nr = q; ng = v; nb = p;
      break;
    case 2:
      nr = p; ng = v; nb = t;
      break;
    case 3:
      nr = p; ng = q; nb = v;
      break;
    case 4:
      nr = t; ng = p; nb = v;
      break;
    case 5:
      nr = v; ng = p; nb = q;
      break;
  }
  return [Math.round(nr * 255), Math.round(ng * 255), Math.round(nb * 255)];
}

/**
 * Matches iOS `SHRadialGauge.pulseGradient(color:spanDegrees:)`:
 * 16-stop raised-cosine swell over 200deg so the wave rises and falls smoothly with zero hard edges.
 */
function buildRaisedCosineConic(
  [r, g, b]: [number, number, number],
  maxAlpha: number,
  spanDegrees = 200
): string {
  const steps = 16;
  const stops: string[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const u = i / steps;
    const strength = 0.5 - 0.5 * Math.cos(2 * Math.PI * u);
    const alpha = +(strength * maxAlpha).toFixed(3);
    const deg = +(u * spanDegrees).toFixed(1);
    stops.push(`rgba(${r},${g},${b},${alpha}) ${deg}deg`);
  }
  stops.push(`rgba(${r},${g},${b},0) 360deg`);
  return `conic-gradient(from 0deg, ${stops.join(', ')})`;
}

const pulseGradientCache = new Map<string, { trackPulse: string; brightPulse: string }>();

function getGaugePulseGradients(strokeHex: string): { trackPulse: string; brightPulse: string } {
  let cached = pulseGradientCache.get(strokeHex);
  if (!cached) {
    cached = {
      trackPulse: buildRaisedCosineConic(hexToRgb(strokeHex), 0.42),
      brightPulse: buildRaisedCosineConic(brightenedRgb(strokeHex), 1.0),
    };
    pulseGradientCache.set(strokeHex, cached);
  }
  return cached;
}

const GAUGE_RADIUS = 15;

/** The pixel size of a gauge tab's logo when it is an SVG component with a numeric `size` prop
 * (HarnessLogo, BrandGlyph); null for anything else, which keeps the layout-centered path. */
function gaugeIconSize(icon: React.ReactNode): number | null {
  if (!React.isValidElement(icon)) return null;
  const size = (icon.props as { size?: unknown }).size;
  return typeof size === 'number' && size > 0 && size <= 32 ? size : null;
}
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * GAUGE_RADIUS;

const GAUGE_TRACK_MASK = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36"><circle cx="18" cy="18" r="${GAUGE_RADIUS}" fill="none" stroke="#fff" stroke-width="3"/></svg>`
)}")`;

const gaugeArcMaskCache = new Map<number, { arcMask: string; haloMask: string }>();

/**
 * Builds cached static SVG data-URI CSS masks for the working gauge ring sweep and halo.
 * Using CSS `mask-image` on plain HTML layers lets Chromium GPU-composite `.sh-gauge-aurora`
 * (`transform: rotate`) without SVG foreign-object masking or per-frame blur filters.
 */
function getGaugeArcMasks(pct: number): { arcMask: string; haloMask: string } {
  const key = Math.round(Math.max(0, Math.min(100, pct)));
  let cached = gaugeArcMaskCache.get(key);
  if (!cached) {
    const offset = +(GAUGE_CIRCUMFERENCE * (1 - key / 100)).toFixed(2);
    const circ = +GAUGE_CIRCUMFERENCE.toFixed(2);
    const arcSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36"><circle cx="18" cy="18" r="${GAUGE_RADIUS}" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-dasharray="${circ}" stroke-dashoffset="${offset}" transform="rotate(-90 18 18)"/></svg>`;
    const haloSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 44 44"><circle cx="18" cy="18" r="${GAUGE_RADIUS}" fill="none" stroke="#fff" stroke-opacity="0.22" stroke-width="7.4" stroke-linecap="round" stroke-dasharray="${circ}" stroke-dashoffset="${offset}" transform="rotate(-90 18 18)"/><circle cx="18" cy="18" r="${GAUGE_RADIUS}" fill="none" stroke="#fff" stroke-opacity="0.34" stroke-width="5.2" stroke-linecap="round" stroke-dasharray="${circ}" stroke-dashoffset="${offset}" transform="rotate(-90 18 18)"/><circle cx="18" cy="18" r="${GAUGE_RADIUS}" fill="none" stroke="#fff" stroke-opacity="0.52" stroke-width="3.4" stroke-linecap="round" stroke-dasharray="${circ}" stroke-dashoffset="${offset}" transform="rotate(-90 18 18)"/></svg>`;
    cached = {
      arcMask: `url("data:image/svg+xml,${encodeURIComponent(arcSvg)}")`,
      haloMask: `url("data:image/svg+xml,${encodeURIComponent(haloSvg)}")`,
    };
    gaugeArcMaskCache.set(key, cached);
  }
  return cached;
}

// Keep the logo and arc in the same coordinate system at fractional display scales.
export function IconGauge({ label, icon, working, active, notice, progress }: IconGaugeProps) {
  const iconSize = gaugeIconSize(icon);
  const rawVal = progress?.value ?? null;
  const clamped =
    rawVal === null || !Number.isFinite(rawVal)
      ? null
      : Math.max(0, Math.min(100, rawVal));
  const displayPct = clamped === null ? 0 : clamped > 0 ? Math.max(clamped, 4) : 0;
  const dashOffset = GAUGE_CIRCUMFERENCE * (1 - displayPct / 100);
  const tone = progressTone(clamped, progress?.tone ?? 'neutral', progress?.estimated);
  // The pulse gradient needs RGB channels. The static arc follows the theme directly.
  const palette = GAUGE_COLORS[tone];
  const token = tone === 'warning' || tone === 'danger' ? 'status-' + tone : 'brand-' + tone;
  const stroke = 'var(--color-' + token + ', ' + palette.stroke + ')';

  return (
    <span className="relative inline-flex items-center justify-center w-8 h-8 isolate">
      {/* 1. Recessed circular track (bottom layer) — thicker refined 3.0 stroke */}
      <svg
        aria-hidden="true"
        viewBox="0 0 36 36"
        className="absolute inset-0 w-full h-full -rotate-90 pointer-events-none"
      >
        <circle
          cx="18"
          cy="18"
          r={GAUGE_RADIUS}
          fill="none"
          stroke={active ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.09)'}
          strokeWidth="3.0"
        />
      </svg>

      {/* 2. Colored usage gauge arc */}
      {displayPct > 0 && (
        <svg
          aria-hidden="true"
          viewBox="0 0 36 36"
          className="absolute inset-0 w-full h-full -rotate-90 pointer-events-none"
        >
          <circle
            cx="18"
            cy="18"
            r={GAUGE_RADIUS}
            fill="none"
            stroke={stroke}
            strokeOpacity={progress?.estimated ? 0.8 : 0.96}
            strokeWidth="3.0"
            strokeLinecap="round"
            strokeDasharray={GAUGE_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            className="transition-[stroke-dashoffset] duration-300 ease-out"
          />
        </svg>
      )}

      {/* 3. Working pulse (mirrors iOS SHRadialGauge):
          pure GPU-composited HTML layers with cached static SVG mask-images (no
          SVG foreign-object masking and no per-frame blur filters). */}
      {working && (() => {
        const { trackPulse, brightPulse } = getGaugePulseGradients(palette.stroke);
        const { arcMask, haloMask } = getGaugeArcMasks(displayPct);
        return (
          <>
            {/* Faint hue-matched swell travelling round the track */}
            <div
              aria-hidden="true"
              className="absolute inset-0 pointer-events-none"
              style={{
                WebkitMaskImage: GAUGE_TRACK_MASK,
                maskImage: GAUGE_TRACK_MASK,
                WebkitMaskSize: '100% 100%',
                maskSize: '100% 100%',
                WebkitMaskRepeat: 'no-repeat',
                maskRepeat: 'no-repeat',
              }}
            >
              <div
                className="sh-gauge-aurora w-full h-full rounded-full"
                style={{ background: trackPulse }}
              />
            </div>

            {displayPct > 0 && (
              <>
                {/* Soft additive halo in the brightened hue, confined to the usage arc */}
                <div
                  aria-hidden="true"
                  className="absolute -inset-[4px] pointer-events-none"
                  style={{
                    opacity: 0.82,
                    WebkitMaskImage: haloMask,
                    maskImage: haloMask,
                    WebkitMaskSize: '100% 100%',
                    maskSize: '100% 100%',
                    WebkitMaskRepeat: 'no-repeat',
                    maskRepeat: 'no-repeat',
                  }}
                >
                  <div
                    className="sh-gauge-aurora w-full h-full rounded-full"
                    style={{ background: brightPulse }}
                  />
                </div>

                {/* Brightened usage arc itself */}
                <div
                  aria-hidden="true"
                  className="absolute inset-0 pointer-events-none"
                  style={{
                    WebkitMaskImage: arcMask,
                    maskImage: arcMask,
                    WebkitMaskSize: '100% 100%',
                    maskSize: '100% 100%',
                    WebkitMaskRepeat: 'no-repeat',
                    maskRepeat: 'no-repeat',
                  }}
                >
                  <div
                    className="sh-gauge-aurora w-full h-full rounded-full"
                    style={{ background: brightPulse }}
                  />
                </div>
              </>
            )}
          </>
        );
      })()}

      {/* Centered icon (or compact 'All' glyph for the unified tab) */}
      {iconSize !== null ? (
        <svg
          aria-hidden="true"
          viewBox="0 0 32 32"
          overflow="visible"
          className="absolute inset-0 z-10 w-full h-full pointer-events-none"
        >
          <g
            transform={`translate(${(32 - iconSize) / 2} ${(32 - iconSize) / 2})`}
          >
            {icon}
          </g>
        </svg>
      ) : (
        <span className="relative z-10 inline-flex items-center justify-center">
          {icon ?? (
            <span className="text-[10.5px] font-semibold tracking-tight leading-none">
              {label}
            </span>
          )}
        </span>
      )}
      {notice && (
        <span
          aria-hidden="true"
          className="absolute top-0 right-0 z-20 w-1.5 h-1.5 rounded-full bg-indigo-300 pointer-events-none"
        />
      )}
    </span>
  );
}
