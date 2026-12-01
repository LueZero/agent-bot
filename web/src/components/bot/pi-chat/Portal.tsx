import { createPortal as reactCreatePortal } from 'react-dom'
import type { ReactNode } from 'react'

/** Body portals need the same style scope as the embedded workspace. */
export function createPortal(children: ReactNode, container: Element | DocumentFragment, key?: string | null) {
  return reactCreatePortal(
    <div className="pi-chat pi-workspace-portal">{children}</div>,
    container,
    key,
  )
}
