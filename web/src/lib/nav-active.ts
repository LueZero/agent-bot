import { matchPath, parsePath } from 'react-router-dom'

/** Prefer the longest matching path, then the most specific query; a bare path is the fallback. */
export function getActiveNavItem<T extends { to: string }>(
  items: readonly T[],
  location: { pathname: string; search: string },
): T | undefined {
  const currentParams = new URLSearchParams(location.search)
  let active: T | undefined
  let activePathLength = -1
  let activeParamCount = -1

  for (const item of items) {
    const { pathname = '/', search = '' } = parsePath(item.to)
    const match = matchPath({ path: pathname, end: pathname === '/' }, location.pathname)
    if (!match) continue

    const params = Array.from(new URLSearchParams(search))
    if (!params.every(([key, value]) => currentParams.get(key) === value)) continue

    const pathLength = match.pathnameBase.length
    if (pathLength > activePathLength || (pathLength === activePathLength && params.length > activeParamCount)) {
      active = item
      activePathLength = pathLength
      activeParamCount = params.length
    }
  }

  return active
}
