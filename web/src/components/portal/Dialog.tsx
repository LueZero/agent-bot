import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

export function Dialog({ title, onClose, children, className = '' }: { title: string; onClose(): void; children: ReactNode; className?: string }) {
  const titleId = useId(), panel = useRef<HTMLDivElement>(null), backdropDown = useRef(false), close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden'; panel.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close.current(); }
      if (event.key !== 'Tab') return;
      const focusable = [...(panel.current?.querySelectorAll<HTMLElement>('button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex="0"]') ?? [])].filter(element => !element.closest('[hidden]'));
      const first = focusable[0], last = focusable.at(-1);
      if (!first) { event.preventDefault(); panel.current?.focus(); }
      else if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.current)) { event.preventDefault(); first.focus(); }
    };
    panel.current?.addEventListener('keydown', keydown);
    const element = panel.current;
    return () => { element?.removeEventListener('keydown', keydown); document.body.style.overflow = overflow; if (previous?.isConnected) previous.focus(); };
  }, []);
  return createPortal(<div className="agent-bot-ui ab-dialog-backdrop" onMouseDown={event => { backdropDown.current = event.target === event.currentTarget; }} onMouseUp={event => { if (backdropDown.current && event.target === event.currentTarget) onClose(); backdropDown.current = false; }}>
    <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className={`ab-dialog ${className}`}>
      <header className="ab-dialog-header"><h2 id={titleId}>{title}</h2><button type="button" className="ab-icon-button" aria-label="關閉視窗" onClick={onClose}><X size={18} /></button></header>
      {children}
    </div>
  </div>, document.body);
}
