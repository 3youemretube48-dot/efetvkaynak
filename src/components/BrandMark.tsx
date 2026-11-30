import { useId } from 'react';

interface BrandMarkProps {
  size?: 'sm' | 'md' | 'lg' | 'xl';
  compact?: boolean;
  showSheen?: boolean;
  className?: string;
}

export function BrandMark({
  size = 'md',
  compact = false,
  showSheen = false,
  className = '',
}: BrandMarkProps) {
  const uid = useId().replace(/:/g, '');

  const iconDims =
    size === 'sm'
      ? 'w-7 h-7'
      : size === 'lg'
      ? 'w-10 h-10 sm:w-11 sm:h-11'
      : size === 'xl'
      ? 'w-14 h-14 sm:w-16 sm:h-16'
      : 'w-8 h-8';

  const textClass =
    size === 'sm'
      ? 'text-[17px] tracking-[0.06em]'
      : size === 'lg'
      ? 'text-[26px] sm:text-[32px] tracking-[0.06em]'
      : size === 'xl'
      ? 'text-[36px] sm:text-[48px] tracking-[0.07em]'
      : 'text-[20px] tracking-[0.06em]';

  const gapClass =
    size === 'xl' ? 'gap-3.5 sm:gap-4' : size === 'lg' ? 'gap-3' : 'gap-2.5';

  return (
    <span
      className={`relative inline-flex items-center ${gapClass} whitespace-nowrap shrink-0 select-none overflow-hidden rounded-xl ${className}`}
    >
      {/* EFE HDTV Glass App Tile + Amber-Gold Play Triangle */}
      <svg
        viewBox="0 0 40 40"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className={`${iconDims} shrink-0 drop-shadow-[0_4px_14px_rgba(255,184,0,0.22)]`}
        aria-hidden="true"
      >
        <defs>
          <linearGradient
            id={`efe-bg-${uid}`}
            x1="4"
            y1="2"
            x2="36"
            y2="38"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#232631" />
            <stop offset="56%" stopColor="#121726" />
            <stop offset="100%" stopColor="#070B14" />
          </linearGradient>
          <linearGradient
            id={`efe-sheen-${uid}`}
            x1="4"
            y1="3"
            x2="28"
            y2="28"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#FFB800" stopOpacity="0.2" />
            <stop offset="55%" stopColor="#FFFFFF" stopOpacity="0.06" />
            <stop offset="100%" stopColor="#070B14" stopOpacity="0" />
          </linearGradient>
          <linearGradient
            id={`efe-gold-${uid}`}
            x1="15"
            y1="11"
            x2="29"
            y2="29"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#FFD23F" />
            <stop offset="55%" stopColor="#FFB800" />
            <stop offset="100%" stopColor="#E59A00" />
          </linearGradient>
        </defs>

        {/* Midnight Navy-Obsidian Glass Tile with Subtle Amber Rim */}
        <rect x="1" y="1" width="38" height="38" rx="9.5" fill={`url(#efe-bg-${uid})`} />
        <rect x="1" y="1" width="38" height="38" rx="9.5" fill={`url(#efe-sheen-${uid})`} />
        <rect
          x="1.5"
          y="1.5"
          width="37"
          height="37"
          rx="9"
          stroke="#FFB800"
          strokeOpacity="0.34"
          strokeWidth="1"
        />

        {/* Crisp Amber-Gold Play Triangle */}
        <path
          d="M15.2 12.6C15.2 11.45 16.45 10.75 17.45 11.35L29.15 18.35C30.12 18.93 30.12 20.32 29.15 20.9L17.45 27.9C16.45 28.5 15.2 27.8 15.2 26.65V12.6Z"
          transform="translate(0 0.4)"
          fill={`url(#efe-gold-${uid})`}
        />
      </svg>

      {!compact && (
        <span
          className={`font-display font-extrabold leading-none text-[#F5F7FA] ${textClass}`}
        >
          EFE <span className="text-[#FFB800]">HDTV</span>
        </span>
      )}

      {/* Optional GPU-composited metallic light sheen sweep for Splash Screen */}
      {showSheen && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-[-25%] left-0 w-1/2 ipflix-sheen-sweep bg-gradient-to-r from-transparent via-white/45 to-transparent"
        />
      )}
    </span>
  );
}
