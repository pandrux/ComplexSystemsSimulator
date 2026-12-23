import { useSyncExternalStore } from 'react';

export type ThemeMode = 'auto' | 'light' | 'dark';

const KEY = 'complex-systems-simulator.theme';
let version = 0;
const listeners = new Set<() => void>();
const bump = () => {
  version++;
  for (const l of listeners) l();
};

if (typeof window !== 'undefined') {
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', bump);
  // The host page may stamp data-theme on the root element at any time.
  new MutationObserver(bump).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

export function getThemeMode(): ThemeMode {
  const stamp = document.documentElement.getAttribute('data-theme');
  return stamp === 'light' || stamp === 'dark' ? stamp : 'auto';
}

export function isDark(): boolean {
  const mode = getThemeMode();
  if (mode !== 'auto') return mode === 'dark';
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

export function setThemeMode(mode: ThemeMode): void {
  if (mode === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', mode);
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    // Not remembered when storage is unavailable.
  }
}

export function restoreThemeMode(): void {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === 'light' || saved === 'dark') document.documentElement.setAttribute('data-theme', saved);
  } catch {
    // Follow the system setting.
  }
}

/** Changes whenever the effective theme may have changed; use it to re-read CSS colours. */
export function useThemeVersion(): number {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
  );
}

export interface ChartColors {
  series: string[];
  grid: string;
  axis: string;
  text: string;
  muted: string;
  surface: string;
}

export function readChartColors(el: Element): ChartColors {
  const cs = getComputedStyle(el);
  const get = (name: string) => cs.getPropertyValue(name).trim();
  return {
    series: Array.from({ length: 8 }, (_, i) => get(`--series-${i + 1}`)),
    grid: get('--chart-grid'),
    axis: get('--chart-axis'),
    text: get('--text'),
    muted: get('--text-muted'),
    surface: get('--surface-1'),
  };
}
