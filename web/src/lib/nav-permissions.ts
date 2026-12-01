import type { NavChild, NavGroupDef } from '../nav';
export function filterNavGroups(groups: NavGroupDef[], permissions: string[], isAdmin: boolean): NavGroupDef[] {
  if (isAdmin) return groups;
  const allowed = new Set(permissions);
  const visible = (item: { menuKey?: string; adminOnly?: boolean }) => !item.adminOnly && (!item.menuKey || allowed.has(item.menuKey));
  return groups.map(group => ({ ...group, children: group.children.flatMap<NavChild>(child => {
    if ('to' in child) return visible(child) ? [child] : [];
    const children = child.children.filter(visible);
    return children.length ? [{ ...child, children }] : [];
  }) })).filter(group => group.children.length);
}
export function landingPath(groups: NavGroupDef[]) {
  const items = groups.flatMap(group => group.children.flatMap(child => 'to' in child ? [child] : child.children));
  return items.find(item => item.to === '/chat')?.to ?? items[0]?.to ?? '/agents';
}
