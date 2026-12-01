import { createContext, useContext, type ReactNode } from 'react';
import type { NavGroupDef } from '../nav';
import { setChatStorageScope } from '../components/bot/pi-chat/storage';

interface Navigation { groups: NavGroupDef[]; navigate(path: string): void }
const Context = createContext<Navigation>({ groups: [], navigate: path => location.assign(path) });
export function NavigationProvider({ groups, navigate, userId, children }: Navigation & { userId: string; children: ReactNode }) {
  setChatStorageScope(userId);
  return <Context.Provider value={{ groups, navigate }}>{children}</Context.Provider>;
}
export const useNavigation = () => useContext(Context);
