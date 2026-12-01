import type { ComponentType, ReactNode } from 'react';
export const I18nProvider: ComponentType<{
    children: ReactNode;
}>;
export function useI18n(): {
    setLocale(locale: string): void;
};
export const AppShell: ComponentType;
