import { describe, expect, it } from 'vitest';
import { runCredentialSignIn } from '../../packages/channels/src/browserKit';
import { THREADS_AUTH_SIGNALS, observeAuthPage } from '../../packages/channels/src/threads/auth';
import { CHALLENGE_SIGNALS, SEL, SEL_AUTH } from '../../packages/channels/src/threads/selectors';
import { threadsAdapter } from '../../packages/channels/src/threads/index';

/**
 * Reading a Threads sign-in window.
 *
 * The same four rules `authObservation.test.ts` holds X to, held to Threads:
 * a challenge is recognised, it ranks above any login form on the same page, it
 * is read without touching anything, and an ordinary login page is not mistaken
 * for one. The pages are fakes that record every touch, so "observe only" is
 * asserted rather than promised.
 *
 * The selectors and wording being exercised are readings of Threads, not
 * observations of it. See the note at the top of `threads/selectors.ts`.
 */

function fakePage(options: { visible?: string[]; body?: string; closed?: boolean; href?: string } = {}) {
  const visible = new Set(options.visible ?? []);
  const touched: string[] = [];
  const reads = { count: 0 };
  const page = {
    touched,
    reads,
    isClosed: () => options.closed ?? false,
    locator(selector: string) {
      return {
        first() {
          return this;
        },
        async waitFor() {
          if (!visible.has(selector)) throw new Error('not visible');
        },
        async innerText() {
          if (options.closed) throw new Error('Target page, context or browser has been closed');
          if (selector === 'body') {
            reads.count += 1;
            return options.body ?? '';
          }
          throw new Error('no text');
        },
        async getAttribute() {
          return options.href ?? '/@someone_test';
        },
        async click() {
          touched.push(`click ${selector}`);
        },
        async fill(value: string) {
          touched.push(`fill ${selector} ${value}`);
        },
        async press(key: string) {
          touched.push(`press ${selector} ${key}`);
        },
      };
    },
  };
  return page as unknown as Parameters<typeof observeAuthPage>[0] & { touched: string[]; reads: { count: number } };
}

describe('reading a Threads sign-in window', () => {
  it('reports a signed-in session and reads the handle from the profile link', async () => {
    const seen = await observeAuthPage(fakePage({ visible: [SEL.loggedIn], href: '/@Someone_Test' }));
    expect(seen).toMatchObject({ state: 'SIGNED_IN', handle: 'someone_test' });
  });

  it('does not take a link that is not a bare profile for a handle', async () => {
    const seen = await observeAuthPage(fakePage({ visible: [SEL.loggedIn], href: '/@someone_test/post/C8aBcD3eFgH' }));
    expect(seen.state).toBe('SIGNED_IN');
    expect(seen.handle).toBeNull();
  });

  it('reports waiting when the login form is showing', async () => {
    const seen = await observeAuthPage(fakePage({ visible: [SEL_AUTH.usernameField], body: 'Log in with your Instagram account' }));
    expect(seen.state).toBe('AWAITING_LOGIN');
  });

  it('treats a page it does not recognise mid-flow as in progress, not a failure', async () => {
    expect((await observeAuthPage(fakePage({ body: 'one moment' }))).state).toBe('AUTHENTICATING');
  });

  it('reports unreachable only when the page is actually gone', async () => {
    expect((await observeAuthPage(fakePage({ closed: true }))).state).toBe('UNREACHABLE');
  });
});

describe('security challenges stop the Threads sign-in', () => {
  const cases: [string, string, string][] = [
    ['an authenticator code', 'Enter the 6-digit code from your authentication app', 'two_factor'],
    ['a two-factor prompt', 'Two-factor authentication is on for this account', 'two_factor'],
    ['an emailed code', 'We sent you an email with a confirmation code.', 'email_verification'],
    ['a texted code', 'We sent a text message with a code to your phone', 'phone_verification'],
    ['a CAPTCHA by its words', 'Select all squares that contain a bicycle', 'captcha'],
    ['a human check', "Confirm you're human to continue", 'captcha'],
    ['an unusual login', 'We detected an unusual login attempt on your account', 'suspicious_login'],
    ['a confirm it is you screen', "Confirm it's you to continue", 'suspicious_login'],
    ['an identity check', 'Take a video selfie to verify your identity', 'identity_check'],
    ['a disabled account', 'Your account has been disabled', 'account_locked'],
    ['a suspended account', 'We suspended your account', 'account_locked'],
    ['a hardware key', 'Insert your security key to continue', 'hardware_key'],
  ];

  for (const [name, body, kind] of cases) {
    it(`recognises ${name} and asks for the owner`, async () => {
      const seen = await observeAuthPage(fakePage({ body }));
      expect(seen.state).toBe('CHALLENGE');
      expect(seen.challengeKind).toBe(kind);
    });
  }

  it('recognises a code box even when its wording is missing', async () => {
    const seen = await observeAuthPage(fakePage({ visible: ['input[name="verificationCode"], input[name="security_code"], input[autocomplete="one-time-code"]'] }));
    expect(seen).toMatchObject({ state: 'CHALLENGE', challengeKind: 'two_factor' });
  });

  it('recognises a CAPTCHA frame with no matching text', async () => {
    const frame = CHALLENGE_SIGNALS.find((signal) => signal.kind === 'captcha')!.selector!;
    expect((await observeAuthPage(fakePage({ visible: [frame] }))).challengeKind).toBe('captcha');
  });

  it('ranks a challenge above a login form on the same page', async () => {
    // Several challenge screens carry an input box. Reading one as a form is how
    // an automated flow ends up typing into a security prompt.
    const seen = await observeAuthPage(
      fakePage({ visible: [SEL_AUTH.usernameField, SEL_AUTH.passwordField], body: 'Enter the 6-digit code we sent you' }),
    );
    expect(seen.state).toBe('CHALLENGE');
  });

  it('never clicks, fills or presses anything while it looks', async () => {
    for (const [, body] of cases) {
      const page = fakePage({ body, visible: [SEL_AUTH.usernameField] });
      await observeAuthPage(page);
      expect(page.touched).toEqual([]);
    }
    const signedIn = fakePage({ visible: [SEL.loggedIn] });
    await observeAuthPage(signedIn);
    expect(signedIn.touched).toEqual([]);
  });

  it('does not read an ordinary login page as a challenge', async () => {
    // Instagram's own form says "Mobile number, username or email". A challenge
    // pattern loose enough to match that would stop a person who was only typing.
    const seen = await observeAuthPage(
      fakePage({
        visible: [SEL_AUTH.usernameField],
        body: 'Log in with your Instagram account\nMobile number, username or email\nPassword\nLog in\nForgot password?',
      }),
    );
    expect(seen.state).toBe('AWAITING_LOGIN');
  });

  it('describes each challenge in a sentence that names Threads and carries no page content', () => {
    for (const signal of CHALLENGE_SIGNALS) {
      expect(signal.describe.length).toBeGreaterThan(20);
      expect(signal.describe).toMatch(/Threads|Meta/);
    }
  });
});

describe('Threads never types a stored password', () => {
  it('has no way to: the adapter does not offer a credential sign-in', () => {
    expect(threadsAdapter.signInWithCredentials).toBeUndefined();
  });

  it('would still type nothing and read once on a challenge, were the kit asked to drive it', async () => {
    // The browser kit's loop is not wired to Threads, deliberately. This pins that
    // the structural guarantee holds for Threads' own signals anyway: if somebody
    // later wires it, a challenge page is the only thing the loop can see.
    const page = fakePage({ body: 'Enter the 6-digit code we sent you', visible: [SEL_AUTH.usernameField, SEL_AUTH.passwordField] });

    const result = await runCredentialSignIn(
      page,
      { loginUsername: 'owner@example.invalid', loginPassword: 'not-a-real-password' },
      {
        observe: (p) => observeAuthPage(p),
        usernameField: THREADS_AUTH_SIGNALS.usernameField,
        passwordField: THREADS_AUTH_SIGNALS.passwordField,
        networkName: 'Threads',
        pollMs: 1,
        deadlineMs: 2_000,
      },
    );
    expect(result.observation.state).toBe('CHALLENGE');
    expect(result.filled).toEqual([]);
    // The fake page records every fill, click and key press as a touch.
    expect(page.touched).toEqual([]);
    expect(page.reads.count).toBe(1);
  });
});
