import { THREADS_NETWORK_PROFILE } from '@xbam/shared/contracts';
import type { ChallengeSignal } from '../browserKit/authObserver';

/**
 * Every piece of Threads DOM knowledge lives in this file.
 *
 * **None of it has been checked against a live signed-in Threads page.** This
 * was written without an account to look at, from what is known about Threads'
 * web app and about the Meta pages it shares a sign-in with. Where a selector
 * is a reading rather than something seen, it is marked UNVERIFIED below and
 * is written to fail safe: a selector that matches nothing makes the adapter
 * refuse with a sentence before anything is typed or sent, and never makes it
 * act on the wrong element. The first thing to do with a signed-in account is
 * open a page and compare these with what is there; a redesign is then a
 * single-file change, as it is for X.
 *
 * Where a rule can be written without a selector at all, it is. Finding a post
 * does not depend on any class name or test id: it starts from the post's own
 * address, which is the most stable thing a page carries.
 */

const BROWSER = THREADS_NETWORK_PROFILE.browser!;

export const THREADS_URLS = {
  home: BROWSER.homeUrl,
  login: BROWSER.signInUrl,
};

export const SEL = {
  /**
   * Present only when a session is authenticated. UNVERIFIED.
   *
   * The left navigation of a signed-in page carries a link to the person's own
   * profile and a Create control; a signed-out visitor sees a log in prompt in
   * their place. Both are matched by the label on their icon, which is text a
   * person using a screen reader hears and so is less likely to be churned
   * than a generated class name.
   */
  loggedIn:
    'a[href^="/@"]:has(svg[aria-label="Profile"]), [role="button"]:has(svg[aria-label="Create"]), a:has(svg[aria-label="Create"])',
  /**
   * The signed-in person's own profile link, whose address is `/@handle`.
   * UNVERIFIED, for the same reason as `loggedIn`.
   */
  profileLink: 'a[href^="/@"]:has(svg[aria-label="Profile"])',
  /**
   * Where a post's text is typed. UNVERIFIED.
   *
   * Threads builds its composer on Lexical, which renders a contenteditable
   * node with the textbox role. Either marker is enough, because a composer
   * that is found under neither is reported as one that did not open.
   */
  composer: 'div[contenteditable="true"][role="textbox"], div[contenteditable="true"][data-lexical-editor="true"]',
  /**
   * What opens the composer when none is on the page: the Create control in the
   * navigation, or the "What's new?" bar at the top of the feed. UNVERIFIED.
   */
  composeEntry:
    '[role="button"]:has(svg[aria-label="Create"]), a:has(svg[aria-label="Create"]), [role="button"]:has-text("What\'s new?")',
  dialog: 'div[role="dialog"]',
  /**
   * The button that publishes, matched by its visible label and scoped to the
   * composer by the caller. UNVERIFIED. Disabled state is read by Playwright
   * from `aria-disabled`, which is what Meta's buttons set.
   */
  submit: '[role="button"]:text-is("Post"), button:text-is("Post")',
  /**
   * A link to one post. The one selector the read-back stands on, and the least
   * likely to move: a post's address is its identity on the web app.
   */
  postLink: 'a[href*="/post/"]',
} as const;

/**
 * The address shape of a post link, as a regular expression source so the same
 * rule can be handed into the page that finds them and used again here.
 *
 * The page is asked in one evaluation rather than once per field, for the
 * reason `readArticles` gives for X: every extra round trip is time the action
 * tab is held.
 */
export const POST_LINK_PATTERN = '^(?:https?://[^/]+)?/@([A-Za-z0-9._]{1,30})/post/([A-Za-z0-9_-]{5,40})/?(?:[?#].*)?$';

/**
 * Signals that Threads, or the Meta sign-in behind it, is asking for something
 * only the account owner can supply.
 *
 * They exist so AI17Z can recognise a challenge and stop. They are not here to
 * be answered, worked around or automated: the window is handed back to the
 * person and left alone. Matching is deliberately generous, because a
 * challenge that goes unrecognised is one an automated flow might blunder into.
 *
 * The wording is Meta's checkpoint and login language as it was known when
 * this was written. UNVERIFIED against a live sign-in, which is why every
 * pattern errs towards matching more rather than less, and why none of them is
 * a phrase that an ordinary login form also contains: Instagram's own form
 * says "Mobile number, username or email", so a bare "phone number" would read
 * a plain login page as a challenge and stop a person who was only typing.
 */
export const CHALLENGE_SIGNALS: ChallengeSignal[] = [
  {
    kind: 'two_factor',
    describe: 'Threads is asking for a two-factor code.',
    selector: 'input[name="verificationCode"], input[name="security_code"], input[autocomplete="one-time-code"]',
    text: /two-factor|2-factor|authentication app|(?:6|six)-digit (?:login |security )?code|enter the (?:login |security )?code/i,
  },
  {
    kind: 'email_verification',
    describe: 'Threads is asking for a code it emailed to the account.',
    text: /we sent (?:you )?(?:a|an) (?:email|code)|check your email for (?:a|the) code|enter the code we (?:sent|emailed)|confirm your email/i,
  },
  {
    kind: 'phone_verification',
    describe: 'Threads is asking for a code it sent by text.',
    text: /we sent (?:you )?(?:a )?(?:text|sms)|code (?:we )?sent to your phone|confirm your phone number|text message with a/i,
  },
  {
    kind: 'captcha',
    describe: 'Threads is showing a CAPTCHA.',
    selector: 'iframe[src*="recaptcha"], iframe[src*="arkoselabs"], iframe[src*="hcaptcha"], iframe[title*="challenge" i]',
    text: /select all (?:images|squares)|(?:prove|confirm|verify) you.re (?:a )?human|are you a robot|i.m not a robot/i,
  },
  {
    kind: 'suspicious_login',
    describe: 'Threads flagged the sign-in as unusual and wants the owner to confirm it.',
    text: /unusual (?:login|activity)|suspicious (?:login|activity)|confirm it.s you|help us confirm (?:it.s you|you own)|was this you\?|we noticed (?:a )?(?:new|unusual) login/i,
  },
  {
    kind: 'identity_check',
    describe: 'Threads is asking the owner to prove who they are.',
    text: /verify your identity|take a video selfie|upload a (?:photo|selfie|video) of yourself|upload (?:a )?(?:photo of )?(?:your )?(?:id|identification)/i,
  },
  {
    kind: 'account_locked',
    describe: 'The account is locked, suspended or disabled. Only the owner can resolve this with Meta.',
    text: /your account (?:has been |was )?(?:locked|suspended|disabled|restricted)|account (?:is )?temporarily (?:locked|unavailable)|we suspended your account/i,
  },
  {
    kind: 'hardware_key',
    describe: 'Threads is asking for a hardware security key or passkey.',
    text: /security key|use your passkey|insert your (?:security )?key/i,
  },
];

/**
 * The sign-in form's fields. UNVERIFIED.
 *
 * Threads sends a person to Instagram's login, which asks for a username and a
 * password on one screen. These are matched generously for that reason.
 * Nothing here is ever typed into: AI17Z does not store or type a Threads
 * password (see `docs/architecture/THREADS.md`), and the fields are read only
 * so that the observation can tell a form from a page it does not recognise.
 */
export const SEL_AUTH = {
  usernameField: 'input[name="username"], input[autocomplete="username"], input[name="email"]',
  passwordField: 'input[name="password"], input[type="password"], input[autocomplete="current-password"]',
} as const;
