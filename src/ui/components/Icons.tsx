import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

function IconFrame({ children, className = 'ui-icon', ...rest }: IconProps) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      {...rest}
    >
      {children}
    </svg>
  );
}

export function BrandMark() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true" className="brand-mark">
      <defs>
        <linearGradient id="cr-brand-grad" x1="0" y1="0" x2="20" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FF7A45" />
          <stop offset="1" stopColor="#D94B1C" />
        </linearGradient>
      </defs>
      <rect x="0.75" y="0.75" width="18.5" height="18.5" rx="5.25" fill="url(#cr-brand-grad)" stroke="rgba(255,255,255,0.2)" />
      <path
        d="M5.5 7.2H11.2L9.4 5.2M14.5 12.8H8.8L10.6 14.8"
        stroke="#FFFFFF"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M5.5 10H14.5" stroke="rgba(255,255,255,0.45)" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

export function HistoryIcon() {
  return (
    <IconFrame>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.2l2.1 1.3" />
    </IconFrame>
  );
}

export function RepeaterIcon() {
  return (
    <IconFrame>
      <path d="M3 5.5h8.8L9.6 3.3" />
      <path d="M13 10.5H4.2l2.2 2.2" />
    </IconFrame>
  );
}

export function IntruderIcon() {
  return (
    <IconFrame>
      <path d="M8 2.2v3.1M8 10.7v3.1M2.2 8h3.1M10.7 8h3.1" />
      <circle cx="8" cy="8" r="2.4" />
    </IconFrame>
  );
}

export function InterceptIcon() {
  return (
    <IconFrame>
      <path d="M2.5 8h3M10.5 8h3" />
      <path d="M8 2.5v3M8 10.5v3" />
      <rect x="5.4" y="5.4" width="5.2" height="5.2" rx="1" />
    </IconFrame>
  );
}

export function SequencerIcon() {
  return (
    <IconFrame>
      <path d="M2.5 13.5h11" />
      <rect x="3.2" y="9" width="2.2" height="3.4" rx="0.4" />
      <rect x="6.9" y="6" width="2.2" height="6.4" rx="0.4" />
      <rect x="10.6" y="3.2" width="2.2" height="9.2" rx="0.4" />
    </IconFrame>
  );
}

export function ScannerIcon() {
  return (
    <IconFrame>
      <path d="M2.5 8h11" />
      <path d="M4 8c0-2 .9-4 4-4s4 2 4 4" opacity="0.5" />
      <circle cx="8" cy="8" r="1.3" />
      <path d="M2.5 4.5v-2h2M11.5 2.5h2v2M13.5 11.5v2h-2M4.5 13.5h-2v-2" />
    </IconFrame>
  );
}

export function TargetIcon() {
  return (
    <IconFrame>
      <circle cx="8" cy="8" r="5.5" />
      <circle cx="8" cy="8" r="2.4" />
      <path d="M8 1v1.6M8 13.4V15M1 8h1.6M13.4 8H15" />
    </IconFrame>
  );
}

export function DecoderIcon() {
  return (
    <IconFrame>
      <path d="M6 3.2C4.6 3.2 4.7 5 4.7 6.3c0 1-.8 1.7-1.5 1.7.7 0 1.5.7 1.5 1.7 0 1.3-.1 3.1 1.3 3.1" />
      <path d="M10 3.2c1.4 0 1.3 1.8 1.3 3.1 0 1 .8 1.7 1.5 1.7-.7 0-1.5.7-1.5 1.7 0 1.3.1 3.1-1.3 3.1" />
    </IconFrame>
  );
}

export function ComparerIcon() {
  return (
    <IconFrame>
      <rect x="2.3" y="3.5" width="5.1" height="9" rx="1" />
      <rect x="8.6" y="3.5" width="5.1" height="9" rx="1" />
      <path d="M4 6.2h1.7M4 8h1.7M10.3 8h1.7M10.3 9.8h1.7" opacity="0.6" />
    </IconFrame>
  );
}

export function WsRepeaterIcon() {
  return (
    <IconFrame>
      <path d="M2.5 8h3l1.2-3 1.6 6 1.2-3h3" />
      <path d="M2.2 4.2c1.4-1.4 3.6-1.4 5 0M11.8 11.8c-1.4 1.4-3.6 1.4-5 0" opacity="0.5" />
    </IconFrame>
  );
}

export function CollaboratorIcon() {
  return (
    <IconFrame>
      <circle cx="8" cy="8" r="2" />
      <circle cx="3.2" cy="3.2" r="1.3" />
      <circle cx="12.8" cy="3.2" r="1.3" />
      <circle cx="12.8" cy="12.8" r="1.3" />
      <path d="M6.4 6.4 4 4M9.6 6.4 11.6 4.4M9.6 9.6l2 2" opacity="0.7" />
    </IconFrame>
  );
}

export function RawTransportIcon() {
  return (
    <IconFrame>
      <path d="M2.5 8h11" />
      <path d="M2.5 8l2-2M2.5 8l2 2" />
      <path d="M13.5 8l-2-2M13.5 8l-2 2" />
      <path d="M6.5 4.5v7M9.5 4.5v7" opacity="0.5" />
    </IconFrame>
  );
}

export function SettingsIcon() {
  return (
    <IconFrame>
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
      <circle cx="5.5" cy="4.5" r="1.3" fill="var(--bg-2)" />
      <circle cx="10.5" cy="8" r="1.3" fill="var(--bg-2)" />
      <circle cx="6.5" cy="11.5" r="1.3" fill="var(--bg-2)" />
    </IconFrame>
  );
}

export function SendIcon() {
  return (
    <IconFrame>
      <path d="M14 2L7.2 8.8" />
      <path d="M14 2L9.6 14l-2.4-5.2L2 6.4 14 2z" />
    </IconFrame>
  );
}

export function PlusIcon() {
  return (
    <IconFrame>
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </IconFrame>
  );
}

export function PasteIcon() {
  return (
    <IconFrame>
      <rect x="3.5" y="3.5" width="9" height="10.5" rx="1.6" />
      <path d="M6 2.2h4" />
      <path d="M6 7h4M6 9.8h3" />
    </IconFrame>
  );
}

export function SunIcon() {
  return (
    <IconFrame>
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 1.8v1.3M8 12.9v1.3M1.8 8h1.3M12.9 8h1.3M3.6 3.6l.9.9M11.5 11.5l.9.9M12.4 3.6l-.9.9M4.5 11.5l-.9.9" />
    </IconFrame>
  );
}

export function MoonIcon() {
  return (
    <IconFrame>
      <path d="M13 9.7A5.2 5.2 0 0 1 6.3 3a5.2 5.2 0 1 0 6.7 6.7z" />
    </IconFrame>
  );
}

export function ExternalIcon() {
  return (
    <IconFrame>
      <path d="M9.5 2.5h4v4M13.5 2.5L7.8 8.2" />
      <path d="M12.5 9v3.2a1.3 1.3 0 0 1-1.3 1.3H3.8a1.3 1.3 0 0 1-1.3-1.3V4.8A1.3 1.3 0 0 1 3.8 3.5H7" />
    </IconFrame>
  );
}
