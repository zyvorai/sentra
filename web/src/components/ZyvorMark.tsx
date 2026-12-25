// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

/**
 * zyvor.dev top-left brand: the Zyvor mark + lowercase "zyvor" wordmark.
 * Accent matches --hs-accent-fill / #ff5a15.
 */

export const ZYVOR_ACCENT = '#ff5a15'

export default function ZyvorMark({
  className = 'w-6 h-6',
  title,
}: {
  className?: string
  title?: string
}) {
  return (
    <svg
      viewBox="0 0 112 112"
      className={className}
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
    >
      {title ? <title>{title}</title> : null}
      <rect width="112" height="112" rx="25" fill="#0b0f19" />
      <path d="M27 29h56v14L47 69h36v14H25V69l36-26H27z" fill="#fff" />
      <rect x="77" y="22" width="15" height="15" rx="3" fill="#ff6a1a" />
    </svg>
  )
}

/** Full navbar lockup as on https://zyvor.dev — Zyvor mark + "zyvor". */
export function ZyvorLockup({
  className = '',
  markClassName = 'w-6 h-6',
  wordmarkClassName = '',
  showWordmark = true,
}: {
  className?: string
  markClassName?: string
  wordmarkClassName?: string
  showWordmark?: boolean
}) {
  return (
    <span className={`inline-flex items-center gap-2 ${className}`.trim()}>
      <ZyvorMark className={markClassName} />
      {showWordmark ? (
        <span
          className={`font-semibold tracking-[-0.02em] text-[1.05em] leading-none text-[var(--zf-ink,#f5f5f7)] ${wordmarkClassName}`.trim()}
        >
          zyvor
        </span>
      ) : null}
    </span>
  )
}
