import { describe, expect, it } from 'vitest';
import {
  looksLikeThreadsBroke,
  normalizeHandle,
  parsePostLink,
  postUrl,
  profileUrl,
} from '../../packages/channels/src/threads/targets';
import { POST_LINK_PATTERN } from '../../packages/channels/src/threads/selectors';

describe('Threads usernames', () => {
  it('drops the @ and the case', () => {
    expect(normalizeHandle('@Someone_Test')).toBe('someone_test');
    expect(normalizeHandle('  someone.test ')).toBe('someone.test');
  });

  it('refuses what is not a username, instead of guessing', () => {
    for (const bad of ['', '   ', '@', 'two words', 'a'.repeat(31), 'not/a/user', 'émile', null, undefined]) {
      expect(normalizeHandle(bad as string | null | undefined), String(bad)).toBeNull();
    }
  });
});

describe('a post address', () => {
  it('yields the author and the code, whether the link is relative or absolute', () => {
    expect(parsePostLink('/@someone_test/post/C8aBcD3eFgH')).toEqual({ handle: 'someone_test', code: 'C8aBcD3eFgH' });
    expect(parsePostLink('https://www.threads.com/@Someone_Test/post/C8aBcD3eFgH')).toEqual({
      handle: 'someone_test',
      code: 'C8aBcD3eFgH',
    });
    expect(parsePostLink('https://threads.net/@someone_test/post/C8aBcD3eFgH/')).toEqual({
      handle: 'someone_test',
      code: 'C8aBcD3eFgH',
    });
  });

  it('ignores the tracking parameters a page appends', () => {
    expect(parsePostLink('/@someone_test/post/C8aBcD3eFgH?xmt=AQGz&utm_source=x#top')?.code).toBe('C8aBcD3eFgH');
  });

  it('accepts the dash and the underscore a code may contain', () => {
    expect(parsePostLink('/@someone_test/post/a-b_C-d_E')?.code).toBe('a-b_C-d_E');
  });

  it('refuses a link that is not a post, or is not on Threads', () => {
    for (const bad of [
      null,
      undefined,
      '',
      '/@someone_test',
      '/@someone_test/replies',
      '/@someone_test/post/',
      '/@someone_test/post/ab',
      '/post/C8aBcD3eFgH',
      'https://example.invalid/@someone_test/post/C8aBcD3eFgH',
      'https://threads.com.example.invalid/@someone_test/post/C8aBcD3eFgH',
      'https://x.com/someone_test/status/1234567890123',
    ]) {
      expect(parsePostLink(bad), String(bad)).toBeNull();
    }
  });

  it('agrees with the pattern the page is asked to match with', () => {
    // The page finds links with POST_LINK_PATTERN and this file reads them again
    // with parsePostLink. They are two spellings of one rule.
    const pattern = new RegExp(POST_LINK_PATTERN);
    for (const good of ['/@someone_test/post/C8aBcD3eFgH', 'https://www.threads.com/@someone_test/post/C8aBcD3eFgH?xmt=1']) {
      expect(pattern.test(good), good).toBe(true);
      expect(parsePostLink(good), good).not.toBeNull();
    }
    for (const bad of ['/@someone_test', '/@someone_test/post/ab', '/@someone_test/replies']) {
      expect(pattern.test(bad), bad).toBe(false);
    }
  });

  it('builds the public address from its parts', () => {
    expect(postUrl('someone_test', 'C8aBcD3eFgH')).toBe('https://www.threads.com/@someone_test/post/C8aBcD3eFgH');
    expect(postUrl(null, 'C8aBcD3eFgH')).toBeNull();
    expect(profileUrl('someone_test')).toBe('https://www.threads.com/@someone_test');
  });
});

describe('a page that is Threads failing', () => {
  it('is recognised, so an empty read is not believed', () => {
    expect(looksLikeThreadsBroke('Something went wrong. Try again later.')).toBe(true);
    expect(looksLikeThreadsBroke("Sorry, this page isn't available.")).toBe(true);
  });

  it('is not triggered by an ordinary profile', () => {
    expect(looksLikeThreadsBroke('someone_test\n12 followers\nNotes from the bench')).toBe(false);
  });
});
