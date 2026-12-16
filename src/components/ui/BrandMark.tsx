import type { SVGProps } from 'react';

/** Line "shuffle" mark from the Astra design; follows the surrounding text colour. */
export function BrandMark({ size = 25, ...rest }: { size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.15}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...rest}
    >
      <path d="M2 6h6c4 0 4 12 8 12h6m-4-4 4 4-4 4M2 18h5c1.9 0 2.6-2 3-3m4-6c.8-2 1.5-3 3-3h5m-4-4 4 4-4 4" />
    </svg>
  );
}
