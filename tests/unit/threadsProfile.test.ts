import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CHANNELS,
  THREADS_NETWORK_PROFILE,
  THREADS_READ_PACING,
  X_NETWORK_PROFILE,
  X_READ_PACING,
  effectiveReadInterval,
  getNetworkProfile,
  isBrowserNetwork,
  listNetworkProfiles,
  networkHas,
  postIdFromInput,
  postUrlFor,
  profileUrlFor,
} from '@xbam/shared/contracts';
import { browserProfileFor, reconcileTabs, type OpenPage } from '@xbam/browser';
import { accountReaderFor, canReadAccounts, defaultActionTypeFor, getChannelAdapter, isChannelImplemented, threadsAdapter } from '@xbam/channels';
import { defaultRadarFor, platformName, spendsReadBudget } from '@xbam/runtime';
import { screenshotUrlAllowed } from '../../packages/channels/src/postScreenshot';

/**
 * Threads is described once, as data, beside X, and the engine asks the
 * description. For every place that used to know only X: Threads gets its own
 * answer, and X gets exactly the answer it always got.
 */

describe('the Threads profile', () => {
  it('is registered beside X and Bluesky, as a browser network', () => {
    expect(CHANNELS).toContain('threads');
    expect(getNetworkProfile('threads')).toBe(THREADS_NETWORK_PROFILE);
    expect(listNetworkProfiles().map((profile) => profile.channel)).toEqual(['x', 'bluesky', 'threads']);
    expect(isBrowserNetwork('threads')).toBe(true);
    expect(THREADS_NETWORK_PROFILE.displayName).toBe('Threads');
  });

  it('allows 500 characters and does not need a picture', () => {
    expect(THREADS_NETWORK_PROFILE.text.postMaxChars).toBe(500);
    expect(THREADS_NETWORK_PROFILE.text.replyMaxChars).toBe(500);
    expect(THREADS_NETWORK_PROFILE.media.postRequiresMedia).toBe(false);
  });

  it('has no direct message surface, so there is nothing to write a message to', () => {
    expect(THREADS_NETWORK_PROFILE.text.dmMaxChars).toBeNull();
    expect(THREADS_NETWORK_PROFILE.surfaces.directMessages).toBe(false);
  });

  it('starts, signs in and idles on threads.com, never on X', () => {
    const browser = THREADS_NETWORK_PROFILE.browser!;
    expect(new URL(browser.startUrl).hostname).toBe('www.threads.com');
    expect(new URL(browser.signInUrl).hostname).toBe('www.threads.com');
    expect(new URL(browser.homeUrl).hostname).toBe('www.threads.com');
    expect(browserProfileFor('threads').signInUrl).toBe(browser.signInUrl);
  });

  it('builds a profile address and a post address that carries its author', () => {
    expect(profileUrlFor('threads', '@someone_test')).toBe('https://www.threads.com/@someone_test');
    expect(postUrlFor('threads', 'C8aBcD3eFgH', 'someone_test')).toBe('https://www.threads.com/@someone_test/post/C8aBcD3eFgH');
    // A post's address has its author in it, so one without an author cannot be built.
    expect(postUrlFor('threads', 'C8aBcD3eFgH')).toBeNull();
  });

  it('does not read a post id out of a pasted link, because nothing can read it back yet', () => {
    expect(postIdFromInput('threads', 'https://www.threads.com/@someone_test/post/C8aBcD3eFgH')).toBeNull();
    expect(postIdFromInput('threads', 'C8aBcD3eFgH')).toBeNull();
  });

  it('keeps public screenshots away from both of its domains', () => {
    // Each host is on the allow list, so it is the network's refusal that says no.
    expect(screenshotUrlAllowed('https://www.threads.com/@someone_test', ['www.threads.com'])).toBe(false);
    expect(screenshotUrlAllowed('https://threads.net/@someone_test', ['threads.net'])).toBe(false);
    expect(screenshotUrlAllowed('https://example.com/page', ['example.com'])).toBe(true);
    expect(THREADS_NETWORK_PROFILE.refusedCaptureHosts).toEqual(['threads.com', 'threads.net']);
  });

  it('turns on only what this build can drive', () => {
    expect(THREADS_NETWORK_PROFILE.features).toEqual({
      spendsReadBudget: false,
      accountReads: false,
      capabilityTools: false,
      studioCounts: false,
    });
    expect(THREADS_NETWORK_PROFILE.pacing.defaultRadar).toEqual([]);
  });
});

describe('Threads read pacing', () => {
  const kinds = Object.keys(X_READ_PACING) as (keyof typeof X_READ_PACING)[];

  it('names every kind of page X names', () => {
    expect(Object.keys(THREADS_READ_PACING).sort()).toEqual([...kinds].sort());
  });

  it('is at least twice as slow as X for every kind, floor and default', () => {
    // Nothing was measured for Threads. Starting well under what X tolerates is
    // the only defensible default, and this fails when somebody speeds one up.
    for (const kind of kinds) {
      expect(THREADS_READ_PACING[kind].floorSeconds, `${kind} floor`).toBeGreaterThanOrEqual(X_READ_PACING[kind].floorSeconds * 2);
      expect(THREADS_READ_PACING[kind].defaultSeconds, `${kind} default`).toBeGreaterThanOrEqual(X_READ_PACING[kind].defaultSeconds * 2);
    }
  });

  it('never has a default below its own floor, and keeps search the slowest of all', () => {
    for (const kind of kinds) {
      expect(THREADS_READ_PACING[kind].defaultSeconds).toBeGreaterThanOrEqual(THREADS_READ_PACING[kind].floorSeconds);
    }
    expect(THREADS_READ_PACING.tracked_keyword.search).toBe(true);
    expect(THREADS_READ_PACING.notifications.search).toBe(false);
  });

  it('raises an owner setting that is faster than the floor, and leaves a slower one alone', () => {
    expect(effectiveReadInterval('threads', 'notifications', 30)).toEqual({ seconds: 180, raised: true });
    expect(effectiveReadInterval('threads', 'notifications', 600)).toEqual({ seconds: 600, raised: false });
    expect(effectiveReadInterval('threads', 'notifications', null)).toEqual({ seconds: 300, raised: false });
  });
});

describe('what every place that used to ask about X now says about Threads', () => {
  it('has no read budget, no radar and no account reader', () => {
    expect(spendsReadBudget('threads')).toBe(false);
    expect(networkHas('threads', 'spendsReadBudget')).toBe(false);
    expect(defaultRadarFor('threads')).toEqual([]);
    expect(accountReaderFor('threads')).toBeNull();
    expect(canReadAccounts('threads')).toBe(false);
  });

  it('is named Threads in a sentence about its health, never X', () => {
    expect(platformName('threads')).toBe('Threads');
    expect(platformName('x')).toBe('X');
    expect(platformName('bluesky')).toBe('Bluesky');
    expect(platformName(undefined)).toBe('X');
  });
});

describe('Threads tabs', () => {
  const page = (id: string, url: string, tag: OpenPage['tag'] = null): OpenPage => ({ id, tag, url });

  it('keeps one, the action tab, and opens only that', () => {
    const shapes = browserProfileFor('threads').tabs;
    expect(shapes.roles).toEqual(['ACTION']);
    expect(reconcileTabs([], shapes)).toMatchObject({ adopt: {}, create: ['ACTION'], close: [] });
  });

  it('adopts an untagged Threads page as the action tab', () => {
    const shapes = browserProfileFor('threads').tabs;
    const result = reconcileTabs([page('a', 'https://www.threads.com/')], shapes);
    expect(result.adopt.ACTION).toBe('a');
    expect(result.create).toEqual([]);
  });

  it('never claims, and never closes, a Threads sign-in or a challenge', () => {
    const shapes = browserProfileFor('threads').tabs;
    const result = reconcileTabs(
      [page('login', 'https://www.threads.com/login'), page('check', 'https://www.threads.com/challenge/abc')],
      shapes,
    );
    expect(result.adopt).toEqual({});
    expect(result.close).toEqual([]);
    expect(result.keep.map((kept) => kept.id).sort()).toEqual(['check', 'login']);
  });

  it('does not take an X page for its own', () => {
    const shapes = browserProfileFor('threads').tabs;
    expect(reconcileTabs([page('x', 'https://x.com/home')], shapes).adopt).toEqual({});
  });

  it('leaves X exactly as it was', () => {
    expect(browserProfileFor('x')).toBe(X_NETWORK_PROFILE.browser);
    expect(X_NETWORK_PROFILE.browser!.signInUrl).toBe('https://x.com/login');
    expect(reconcileTabs([]).create).toEqual(['ACTION', 'MENTIONS', 'NOTIFICATIONS', 'RESEARCH']);
  });
});

describe('the Threads adapter is in the registry and says what it is', () => {
  it('is implemented and reached by its channel', () => {
    expect(isChannelImplemented('threads')).toBe(true);
    expect(getChannelAdapter('threads')).toBe(threadsAdapter);
  });

  it('can post and nothing else, needs a browser, and takes no files', () => {
    expect(threadsAdapter.capabilities).toEqual(['POST']);
    expect(threadsAdapter.requiresBrowser).toBe(true);
    expect(threadsAdapter.supportsMedia).toBeFalsy();
    expect(threadsAdapter.radarSourceKinds).toEqual([]);
  });

  it('has no stored-password sign-in and no web lookup', () => {
    expect(threadsAdapter.signInWithCredentials).toBeUndefined();
    expect(threadsAdapter.lookUp).toBeUndefined();
    expect(threadsAdapter.capturePostMedia).toBeUndefined();
  });

  it('links an agent as one that posts, where X still links one that replies', () => {
    expect(defaultActionTypeFor('threads')).toBe('POST');
    expect(defaultActionTypeFor('x')).toBe('REPLY');
    expect(defaultActionTypeFor('bluesky')).toBe('REPLY');
    expect(defaultActionTypeFor('mock')).toBe('REPLY');
    expect(defaultActionTypeFor('discord')).toBe('REPLY');
  });
});

describe('the boundary the folder keeps', () => {
  const read = (dir: string) =>
    readdirSync(dir)
      .filter((name) => name.endsWith('.ts'))
      .map((name) => ({ name, source: readFileSync(join(dir, name), 'utf8') }));
  const channels = fileURLToPath(new URL('../../packages/channels/src', import.meta.url));

  it('does not import anything of X, and the browser kit does not import Threads', () => {
    for (const { name, source } of read(join(channels, 'threads'))) {
      expect(source, `threads/${name}`).not.toMatch(/from '\.\.\/x\//);
    }
    for (const { name, source } of read(join(channels, 'browserKit'))) {
      expect(source, `browserKit/${name}`).not.toMatch(/from '\.\.\/threads\//);
    }
  });

  it('names no X address, and does not borrow an X selector', () => {
    for (const { name, source } of read(join(channels, 'threads'))) {
      expect(source, `threads/${name}`).not.toMatch(/x\.com|twitter\.com|data-testid/);
    }
  });
});
