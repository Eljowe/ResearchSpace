import type { ReactNode } from 'react';

export interface IconProps {
  size?: number;
  className?: string;
}

interface BaseProps extends IconProps {
  children: ReactNode;
}

function Base({ size = 18, className, children }: BaseProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function LibraryIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
      <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
    </Base>
  );
}

export function ReaderIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M8 13h8M8 17h5" />
    </Base>
  );
}

export function BoardIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M3 9h18M3 15h18M9 3v18M15 3v18" />
    </Base>
  );
}

export function NotesIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
    </Base>
  );
}

export function PencilIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M17 3a2.8 2.8 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5z" />
      <path d="m15 5 4 4" />
    </Base>
  );
}

export function ArchiveIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
      <path d="M10 12h4" />
    </Base>
  );
}

export function PanelLeftIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M9 3v18" />
    </Base>
  );
}

export function SearchIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.2-3.2" />
    </Base>
  );
}

export function SettingsIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </Base>
  );
}

export function SunIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </Base>
  );
}

export function MoonIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8z" />
    </Base>
  );
}

export function PlusIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M12 5v14M5 12h14" />
    </Base>
  );
}

export function UploadIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M12 16V4M7 9l5-5 5 5" />
      <path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
    </Base>
  );
}

export function LinkIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M10 13a5 5 0 0 0 7.1 0l2.4-2.4a5 5 0 0 0-7.1-7.1L11 4.9" />
      <path d="M14 11a5 5 0 0 0-7.1 0L4.5 13.4a5 5 0 0 0 7.1 7.1l1.4-1.4" />
    </Base>
  );
}

export function CheckIcon({ size = 12, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="m4 12 5 5L20 6" />
    </Base>
  );
}

export function ArrowLeftIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M19 12H5M11 18l-6-6 6-6" />
    </Base>
  );
}

export function ResetIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M3 12a9 9 0 1 0 3-6.7" />
      <path d="M3 4v5h5" />
    </Base>
  );
}

export function KeyIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <circle cx="8" cy="15" r="4" />
      <path d="m11 12 9-9M17 4l3 3M14 7l3 3" />
    </Base>
  );
}

export function QuoteIcon({ size, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M9 7H5v5h4v5H4V7M20 7h-4v5h4v5h-5V7" />
    </Base>
  );
}

export function EyeIcon({ size = 16, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Z" />
      <circle cx="12" cy="12" r="2.75" />
    </Base>
  );
}

export function EyeOffIcon({ size = 16, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M3 3l18 18" />
      <path d="M10.6 5.7A10.6 10.6 0 0 1 12 5.5c6.2 0 10 6.5 10 6.5a17.4 17.4 0 0 1-3.3 4" />
      <path d="M6.4 6.5C3.6 8.3 2 12 2 12s3.8 6.5 10 6.5c1.5 0 2.9-.4 4.1-1" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    </Base>
  );
}

export function ExternalLinkIcon({ size = 13, className }: IconProps) {
  return (
    <Base size={size} className={className}>
      <path d="M14 4h6v6" />
      <path d="M20 4 11 13" />
      <path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />
    </Base>
  );
}

export interface ProviderLogoProps extends IconProps {
  provider: string;
}

/**
 * Monochrome geometric provider emblems matching the Studio stroke grammar.
 * Each mark renders cleanly at 13–20px in both light and dark themes.
 */
export function ProviderLogo({ provider, size = 16, className }: ProviderLogoProps) {
  switch (provider) {
    case 'anthropic':
      return (
        <Base size={size} className={className}>
          <path d="M6.2 19 11.4 5h2.2L8.4 19" />
          <path d="M13.6 5 18.8 19" />
          <path d="M8.7 13.5h5.2" />
        </Base>
      );
    case 'openai':
      return (
        <Base size={size} className={className}>
          <path d="M12 3.2 19.6 7.6v8.8L12 20.8l-7.6-4.4V7.6Z" />
          <circle cx="12" cy="12" r="3" />
          <path d="M12 3.2V9M19.6 7.6 14.6 10.5M19.6 16.4 14.6 13.5M12 20.8V15M4.4 16.4 9.4 13.5M4.4 7.6 9.4 10.5" />
        </Base>
      );
    case 'google':
      return (
        <Base size={size} className={className}>
          <path d="M12 2.5c.8 5.2 4.3 8.7 9.5 9.5-5.2.8-8.7 4.3-9.5 9.5-.8-5.2-4.3-8.7-9.5-9.5 5.2-.8 8.7-4.3 9.5-9.5Z" />
        </Base>
      );
    case 'ollama':
      return (
        <Base size={size} className={className}>
          <rect x="4" y="5" width="16" height="11" rx="1.5" />
          <path d="M8 19h8M12 16v3" />
          <path d="m8.5 9.5 2 2-2 2M12.5 13.5h3" />
        </Base>
      );
    case 'opencode':
      return (
        <Base size={size} className={className}>
          <path d="m8.5 7-4.5 5 4.5 5" />
          <path d="m15.5 7 4.5 5-4.5 5" />
          <path d="m13.5 5-3 14" />
        </Base>
      );
    case 'mock':
    default:
      return (
        <Base size={size} className={className}>
          <path d="M9 3h6M10 3v5.2L5.5 17a2 2 0 0 0 1.8 2.9h9.4a2 2 0 0 0 1.8-2.9L14 8.2V3" />
          <path d="M7.5 14h9" />
        </Base>
      );
  }
}
