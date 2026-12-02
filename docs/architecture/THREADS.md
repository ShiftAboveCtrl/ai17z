# Threads

Threads (threads.com, Meta's text network) is driven through the signed-in Chrome
window, the same way X is. There is no official API, no developer app and no
business registration: an owner signs in to the real browser window and the
session lives in the profile.

**This is a first slice, and it has not been verified against a live Threads
account.** Read [What has not been verified](#what-has-not-been-verified) before
relying on any of it.

## What an owner can do

- Connect a Threads account from the same screens that connect X: the agent
  wizard, Easy Mode's connect step and the agent's Accounts section. The account
  opens a Chrome window on Threads' sign-in page and waits for the owner to sign
  in by hand.
- Have an agent publish **one original text post** of up to 500 characters, and
  have AI17Z confirm it afterwards by finding it on the account's own profile.
- Have a post held for the owner, never sent a second time, when AI17Z cannot tell
  whether it went out.

## What is not supported, and what it says when asked

| Asked for | Answer |
| --- | --- |
| A reply, a like, a repost, a direct message | Refused before a browser opens, permanently, with a sentence and "Nothing was sent." |
| A post with a picture or a clip | Refused. The text is not sent without it. |
| A thread of several parts | Refused, because continuing a thread is a reply. |
| A post over 500 characters | Refused. It is never shortened. |
| Reading mentions, notifications, search or a thread | `ingestEvents` returns no events and opens nothing. `resolveContext` and a radar poll say reading is not supported. |
| Storing a Threads password for AI17Z to type | No. See below. |

An adapter that returned an empty read or a success it had not earned would hand
the rest of the system a fact it did not have, so each of these says what it is.

## How it differs from X

| | X | Threads |
| --- | --- | --- |
| Where it lives | `packages/channels/src/x/` | `packages/channels/src/threads/` |
| Text limit | 280 | 500 |
| Actions | reply, post, like, repost | post |
| Reads | mentions, notifications, search, threads, profiles | none yet |
| Tabs | four roles | one: `ACTION` |
| Post addressed by | a number | a short alphanumeric code, inside `/@author/post/<code>` |
| Stored password sign-in | opt-in | not offered |
| Read pacing | `X_READ_PACING` | `THREADS_READ_PACING`, at least twice as slow |
| Budget | spends the one read budget | does not read, so spends none |
| Default link | replies | posts, from the adapter's own capabilities |

Everything that is the same lives in the browser kit
(`packages/channels/src/browserKit/`): leasing a tab, typing and proving the
draft, the sign-in observation loop. The Threads folder holds only what is
Threads': selectors, wording, and the order of the steps.

## The pieces

- **`THREADS_NETWORK_PROFILE`** (`contracts/networkProfile.ts`) is data: limits,
  tab roles, start and sign-in addresses, address patterns, which hosts a public
  screenshot may never touch, and the features that are on. Registered beside X
  and Bluesky, so the engine asks it where it used to ask `channel === 'x'`.
- **`THREADS_READ_PACING`** (`contracts/threadsPacing.ts`) is the one place how
  often a kind of page may be read is decided. Nothing reads Threads on a
  schedule yet, so `defaultRadar` is empty and the table is what a reader will ask
  for when there is one.
- **`threads/selectors.ts`** is every piece of Threads DOM knowledge, and the
  challenge signals.
- **`threads/auth.ts`** reads a sign-in window through the kit's observation
  loop. It only looks.
- **`threads/page.ts`** finds posts on a page from each post's own link.
- **`threads/composer.ts`** opens the composer, types, submits and reads back.
- **`threads/index.ts`** is the `ChannelAdapter`.
- **Migration 0152** widens `accounts.channel` to admit `threads`. It is the only
  constraint that names a channel.

## Publishing one post

`publishOnPage` runs the whole of it against a page, so a test can drive it
without a session.

1. Read the account's profile, and write down which of its posts are already
   there and the time the attempt began, by this machine's clock, with the attempt
   (`recordAttempt`, kept in the action row). If the profile cannot be read, or
   the note cannot be stored, nothing is typed.
2. Open the home page and find a composer: one already on the page, or the one
   the Create control opens. The editor is focused and typed into, never clicked.
3. Type the draft in chunks and read the whole of it back before anything is
   submitted. A composer holding the wrong text is the one situation where doing
   nothing is the job.
4. Wait for the Post button to be enabled, then press it. Nothing is sent by a
   keyboard shortcut: Threads' is not known, and a key that does nothing in a
   rich text editor adds a line break to a draft already proved correct.
5. Go to the account's profile and look for the post, reloading and looking
   again up to three times, because a profile lags behind a post Threads has
   accepted.

**What counts as the post.** A post by this account that says the **whole**
draft once punctuation, case and spacing are put aside, **and whose own time
element says it was created at or after the moment the attempt began.** The time
must carry an explicit zone (`Z`, or `+hh:mm` or `-hh:mm`). One without a zone
is read as no time at all: `Date.parse` would guess the zone of the worker, and a
post made six hours ago in UTC can look current on a machine in Chicago.

There is **no allowance for the two clocks disagreeing.** One was tried, two
minutes, and it let an identical post the owner made a minute before the attempt,
which the first read of the profile had not drawn, stand in for an attempt that
was refused. Nothing can tell that post from one made by this attempt and stamped
by a clock that runs behind. So a full-text match made inside the two minutes
before the start is **held for the owner with its address**: it is neither success
nor a reason to send again, and anything earlier is plainly an older post and is
ignored. **Holding is the safe direction if Threads' clock runs behind this
machine's:** a post that was really this attempt's is held and not lost, and the
cost is an owner looking at one post.

The time is the proof of newness. The posts noted beforehand are an extra filter
and never the proof, because *absence from one read of the profile is not
newness*: a profile that is still drawing, or that shows only the newest twenty
posts, omits posts that exist. These are all *not* confirmation, and are held for
the owner and never sent again:

- an older post that opens the same way, or has exactly the same words;
- an older identical post that the first read of the profile did not draw;
- a matching post with no readable time, or whose time has no zone;
- a matching post made just before the attempt began (the two minutes above);
- a new post carrying only part of the draft. That one is public, so it is never
  sent again, and it is held with its address.

The read before the attempt cannot reliably tell a profile that is still loading,
or one that shows fewer posts than it has, from an account with nothing on it, and
Threads' markup is unverified, so nothing relies on it: it is retryable only when
the page cannot be read at all, or shows Threads' own error. The time rule is what
makes a mistaken baseline harmless. How reliable a post's `datetime` is on the
live site is not verified.

**Three outcomes, and what each means.** Found on the profile is *confirmed*.
Anything from the first press of Post that cannot end in a found post is
*unconfirmed*: the result is `EXECUTED` with `readBackConfirmed: false`, which
the executor holds for the owner and never sends again. It is returned and not
thrown, because an error that propagates is retried as though the post did not go
out, and from that moment nothing can say that. Only a failure **before** Post is
pressed throws, as retryable, because nothing has been sent.

**A composer that does not close is ambiguous.** It is usually a post Threads
refused and occasionally one it accepted anyway, and retrying the second posts
twice. So an open composer is not read as a refusal: the profile is read exactly
as it is when the composer closed, and a post found there is confirmed whatever
the composer did.

**An action left `EXECUTING` by a dead worker is retaken, then checked.**
`wasAlreadyDone` is handed the note the attempt stored (`attemptNote`) and looks
for a post that is dated at or after the attempt's start, is not among those it
noted, and carries the whole text. Finding it is proof
(`conclusive: true`). With no note there is no start time to measure a post against, so it says unknown without opening a browser. Not finding it is never proof, because a profile lags, so
absence is reported without `conclusive` and anything that must never send twice
reads it as unknown.

## Sign-in and challenges

The default path is the same as X's: **a person signs in to the real browser
window.** `OPEN_AUTH` opens it on `https://www.threads.com/login`, the address in
the Threads profile, and touches nothing.

**AI17Z never answers a security challenge.** A code, a CAPTCHA, a key, a
confirmation that a sign-in was really the owner, an identity check, or a locked,
suspended or disabled account puts the account in `CHALLENGE_REQUIRES_USER`, leaves
the window open and untouched, and stops watching the page. The observation ranks
those signals **above** the login form, because several challenge screens also
carry an input box. `tests/unit/threadsAuthObservation.test.ts` pins it, and also
that an ordinary login page, which says "Mobile number, username or email", is not
read as a challenge.

**There is no stored-password sign-in for Threads, on purpose.** Meta's login puts
the username and the password on one screen. The browser kit's credential loop
answers whichever field it finds first and was written for a two step form, so on
this screen it would type the password before the username. Writing a loop for it
without a live form to test against would be writing the more dangerous half
blind. The adapter does not implement `signInWithCredentials`, the Session panel
therefore does not offer the stored details form, and a stored-details task is
refused with a sentence.

## Pacing

Every floor in `THREADS_READ_PACING` is at least twice the same kind's floor on X,
and `tests/unit/threadsProfile.test.ts` fails if one is lowered. X's table came
from a live installation that was refused at 30, 60 and 90 seconds and stayed
healthy at 300 and 600. Nothing like that exists for Threads, and Meta's web apps
are known for refusing a session that behaves like a script, so the defensible
start is well under what X tolerates, to be raised by a measurement.

## What has not been verified

**No signed-in Threads account was available, so no line of this has been run
against threads.com.** Specifically:

- **Every selector in `selectors.ts` is a reading and not an observation**: the
  signed-in marker, the profile link, the composer, the control that opens it and
  the Post button. The one thing that is firm is a post's address,
  `/@author/post/<code>`, and the read-back stands on that alone: it climbs from
  each post's link to the post's cell and uses no class name or test id.
- **The challenge wording** is Meta's checkpoint language as it was known, and
  errs towards matching more.
- **How Threads' composer behaves** (a dialog or inline, what enables Post, what
  it does on a long draft) is assumed.
- **How long a profile lags** behind a post is unmeasured; the read-back uses
  X's waits.
- **Whether Threads refuses a signed-in session driven this way** is not known,
  which is why the pacing is slow and why nothing here reads the site.

What the tests do show is that the adapter's logic (focus, type, prove the draft,
submit, read back, hold what is ambiguous, refuse what it cannot do, stop on a
challenge) is right against a page that behaves the way its author believes
Threads does. `tests/unit/threadsPage.test.ts` runs the real code in a real
Chromium page whose every request is answered locally from saved pages in
`tests/fixtures/threads/`; nothing reaches threads.com. Those pages carry
invented content and say in their first comment that they are reconstructions.

### Checking it against a live account

With a signed-in Threads account on the machine that runs the worker:

1. Connect the account and press Open sign-in. Confirm the window lands on the
   login page and that signing in moves the account to `CONNECTED` with the right
   handle.
2. Compare each entry of `SEL` in `threads/selectors.ts` with the live page and
   correct what differs. A selector that matches nothing makes the adapter refuse
   before typing, so this is safe to do first.
3. Dry run a post, then publish one short post from a test account and confirm the
   result is `readBackConfirmed: true` with a code that opens the post.
4. Trigger each challenge you can safely cause and confirm the account stops in
   `CHALLENGE_REQUIRES_USER` with the window untouched.

## Adding the next part

Reading comes next, and it follows the rule the whole codebase follows: a reader
goes in this folder, goes through `checkReadCapacity` and `noteXRead`, and turns
on the profile's `spendsReadBudget` and `accountReads` in the same change. Replies
turn on the adapter's `REPLY` capability, which is what flips the default link
from posting to replying. Neither is a decision to make without a live account to
measure against.
