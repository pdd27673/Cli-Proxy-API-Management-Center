import type { HTMLAttributes } from 'react';
import styles from './Panel.module.scss';

interface PanelProps extends HTMLAttributes<HTMLDivElement> {
  /** Recessed surface for nested content. */
  inset?: boolean;
}

export function Panel({ inset = false, className, children, ...rest }: PanelProps) {
  const classes = [styles.panel, inset ? styles.inset : '', className ?? '']
    .filter(Boolean)
    .join(' ');
  return (
    <div {...rest} className={classes} data-inset={inset || undefined}>
      {children}
    </div>
  );
}
