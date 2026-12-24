import { useCallback, useEffect, useState } from 'react';
import { BackHandler } from 'react-native';
import { router, useFocusEffect, type Href } from 'expo-router';

/**
 * Navigation helpers used by every screen.
 *
 * - `go` ignores a second tap that lands while the first navigation is still
 *   animating, so a quick double tap never opens a screen twice.
 * - `goBack` always works: when there is no screen underneath (after a relock
 *   or a reload), it goes to `/` instead, which sends the user to the right
 *   place (welcome, lock or home).
 * - `goHome` returns to the existing home screen instead of stacking a new one.
 */

const TAP_GUARD_MS = 600;
let lastNav = 0;

function guarded(fn: () => void) {
  const now = Date.now();
  if (now - lastNav < TAP_GUARD_MS) return;
  lastNav = now;
  fn();
}

export function go(href: Href) {
  guarded(() => router.push(href));
}

/**
 * Navigate on the app's own behalf (a scanned code or link being handed on),
 * not because of a tap. Skips the double-tap guard: this usually runs right
 * after a goBack() from the scanner, inside the guard window.
 */
export function goHandoff(href: Href) {
  lastNav = Date.now();
  router.push(href);
}

export function goBack(fallback: Href = '/') {
  guarded(() => {
    if (router.canGoBack()) router.back();
    else router.replace(fallback);
  });
}

export function goHome() {
  guarded(() => router.dismissTo('/home'));
}

/** Leave the current flow for `/`, which picks welcome, lock or home from the wallet state. */
export function goRoot() {
  router.replace('/');
}

/**
 * After a wallet was added or removed. With the home screen underneath (one
 * more wallet, or one of several removed) go back to it; otherwise let `/` pick.
 */
export function goAfterWalletChange(hadHome: boolean) {
  if (hadHome && router.canDismiss()) router.dismissTo('/home');
  else router.replace('/');
}

/**
 * Take over Android's hardware/gesture back button while this screen is
 * focused. Return true from `handler` to stay on the screen.
 */
export function useHardwareBack(handler: () => boolean) {
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', handler);
      return () => sub.remove();
    }, [handler]),
  );
}

/** Current time that updates on its own, for "updated 3 min ago" labels. */
/**
 * True once `key` (a review's plan) has been on screen for a moment. A confirm
 * button that appears where the previous button was must not catch a second
 * tap meant for that one and skip the review.
 */
export function useArmed(key: object | null, ms = 800): boolean {
  const [armed, setArmed] = useState<object | null>(null);
  useEffect(() => {
    if (!key) return;
    const t = setTimeout(() => setArmed(key), ms);
    return () => clearTimeout(t);
  }, [key, ms]);
  return !!key && armed === key;
}

export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

export function ago(ms: number, now: number): string {
  const min = Math.max(0, Math.round((now - ms) / 60_000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}
