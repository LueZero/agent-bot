import type { ComponentProps } from 'react';
import { Dialog } from '../portal/Dialog';
import './workspace-dialog.css';

/** The same body portal, focus handling and theme as workspace settings. */
export function WorkspaceDialog({ className = '', ...props }: ComponentProps<typeof Dialog>) {
  return <Dialog {...props} className={`ab-workspace-dialog ${className}`} />;
}
