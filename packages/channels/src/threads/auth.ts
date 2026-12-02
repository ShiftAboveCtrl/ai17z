import type { Page } from 'playwright';
import type { AuthObservation } from '../contract';
import { observeAuthWith, type AuthSignals } from '../browserKit';
import { CHALLENGE_SIGNALS, SEL, SEL_AUTH } from './selectors';
import { normalizeHandle } from './targets';

/**
 * Reads an open Threads sign-in window and says what it shows.
 *
 * This looks. It does not type, click, dismiss or solve, and it has no import
 * that could: the loop is the browser kit's and the only thing it is handed is
 * the page to read. When Threads, or the Meta sign-in behind it, asks for a
 * code, a CAPTCHA, a key or a confirmation that a sign-in was really the owner,
 * the only correct behaviour is to stop and hand the window back to the person.
 *
 * There is deliberately no counterpart that types a stored password. Meta's
 * login is a single screen with both fields on it, and the browser kit's
 * credential loop answers whichever field it finds first, which on a one screen
 * form would send the password into the wrong step. Writing a loop for it
 * without a live form to test against would be writing the more dangerous half
 * blind, so a person signs in by hand and the session lives in the profile.
 */
export const THREADS_AUTH_SIGNALS: AuthSignals = {
  loggedIn: SEL.loggedIn,
  challenge: CHALLENGE_SIGNALS,
  usernameField: SEL_AUTH.usernameField,
  passwordField: SEL_AUTH.passwordField,
  readHandle,
};

export async function observeAuthPage(page: Page): Promise<AuthObservation> {
  return observeAuthWith(page, THREADS_AUTH_SIGNALS);
}

/** Which account this session belongs to: the navigation's profile link, whose address is `/@handle`. */
async function readHandle(page: Page): Promise<string | null> {
  try {
    const href = await page.locator(SEL.profileLink).first().getAttribute('href', { timeout: 3_000 });
    // "/@someone" and nothing else. A path with more in it is not a profile.
    return normalizeHandle(href?.match(/^\/@([A-Za-z0-9._]{1,30})\/?$/)?.[1] ?? null);
  } catch {
    return null;
  }
}
