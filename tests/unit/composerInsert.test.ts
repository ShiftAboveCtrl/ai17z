import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TYPED_DRAFT_MAX_CHARS, fillComposer, insertIntoEditor } from '@xbam/channels';

/**
 * A long post is put into the composer in a time that does not depend on its length.
 *
 * Seen live on 2026-12-02: a 5,409 character development update stopped typing at
 * 2,405 characters after the 70 second budget, because every character was a key
 * press at about 29 ms. Nothing over about 2,400 characters could ever be posted,
 * while the project limit allowed 25,000.
 *
 * Both fakes below keep a virtual clock, so a test of two minutes of typing takes
 * no real time. The rate is the live one: 29 ms a typed character, and a few
 * milliseconds for an inserted piece, which is what was measured on a Draft.js
 * editor with link, hashtag and mention decorators.
 */

const TYPED_MS_PER_CHAR = 29;
const INSERT_MS_PER_PIECE = 3;

let clock = 0;

beforeEach(() => {
  clock = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as unknown as { document?: unknown }).document;
});

function longText(chars: number): string {
  const words = 'the quick brown fox jumps over a lazy dog while shipping a release note'.split(' ');
  let out = '';
  for (let i = 0; out.length < chars; i += 1) out += `${words[i % words.length]}${i % 45 === 44 ? '\n\n' : ' '}`;
  return out.slice(0, chars).trim();
}

interface Behaviour {
  /** Inserted text is dropped, as an editor that ignores it would. */
  ignoreInserts?: boolean;
  /** From which insert call (1-based) every call throws. */
  throwOnInsert?: number;
  /** Eats this many characters off the end of what the editor reports. */
  eatTail?: number;
}

function fake(behaviour: Behaviour = {}) {
  const state = {
    text: '',
    typeCalls: [] as string[],
    inserts: [] as string[],
    enters: 0,
    clears: 0,
  };
  const editor = {
    state,
    isContentEditable: true,
    contains: (node: unknown) => node === editor,
    async waitFor() {
      /* visible */
    },
    async evaluate(fn: (el: unknown) => unknown) {
      return fn(editor);
    },
    async focus() {
      (globalThis as unknown as { document: { activeElement: unknown } }).document = { activeElement: editor };
    },
    async type(value: string, opts: { delay?: number; timeout?: number } = {}) {
      state.typeCalls.push(value);
      const fits = Math.min(value.length, Math.floor((opts.timeout ?? 30_000) / TYPED_MS_PER_CHAR));
      state.text += value.slice(0, fits);
      clock += fits * TYPED_MS_PER_CHAR;
      if (fits < value.length) throw new Error('Timeout exceeded.');
    },
    async innerText() {
      return behaviour.eatTail ? state.text.slice(0, -behaviour.eatTail) : state.text;
    },
  };
  const page = {
    keyboard: {
      async press(key: string) {
        if (key === 'Enter') {
          state.enters += 1;
          state.text += '\n';
        }
        if (key === 'Delete') {
          state.text = '';
          state.clears += 1;
        }
      },
      async insertText(piece: string) {
        state.inserts.push(piece);
        if (behaviour.throwOnInsert !== undefined && state.inserts.length >= behaviour.throwOnInsert) throw new Error('the page replaced the editor');
        if (!behaviour.ignoreInserts) state.text += piece;
        clock += INSERT_MS_PER_PIECE;
      },
    },
  };
  return { editor, page, state };
}

const run = (f: ReturnType<typeof fake>, text: string) => fillComposer(f.page as never, f.editor as never, text);

describe('a long draft goes in whole, inside the tab hold', () => {
  it.each([1_501, 5_409, 6_000, 12_000, 25_000])('puts %i characters in and reads all of them back', async (chars) => {
    const f = fake();
    const text = longText(chars);
    const started = clock;
    const landed = await run(f, text);
    expect(landed.replace(/\s+/g, ' ')).toBe(text.replace(/\s+/g, ' '));
    // The tab is held for 180 s. Everything else a post does (opening, the
    // button, the submit, the read-back) is about a minute at its slowest.
    expect(clock - started).toBeLessThan(40_000);
    // Real key presses first, so the editor has seen genuine input.
    expect(f.state.typeCalls.join('').length).toBeLessThanOrEqual(200);
    expect(f.state.inserts.length).toBeGreaterThan(0);
  });

  it('inserts in pieces, never one that holds a line break, and puts every line break in as Enter', async () => {
    const f = fake();
    const text = longText(5_409);
    await run(f, text);
    for (const piece of f.state.inserts) {
      expect(piece).not.toMatch(/[\r\n]/);
      expect([...piece].length).toBeLessThanOrEqual(500);
    }
    expect(f.state.enters).toBe((text.match(/\n/g) ?? []).length);
    expect(f.state.text).toBe(text);
  });

  it('never cuts an emoji across two pieces', async () => {
    const f = fake();
    // An emoji run starting on the 500 boundary of the first inserted piece (the lead is 200).
    const text = `${'a'.repeat(699)}${'\u{1F680}'.repeat(40)}${'b'.repeat(2_000)}`;
    await run(f, text);
    for (const piece of f.state.inserts) {
      expect(piece).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
    expect(f.state.text).toBe(text);
  });

  it('counts characters and not UTF-16 units when deciding how to enter it', async () => {
    // 1,500 emoji are 3,000 units and 1,500 characters: exactly short enough to type.
    const f = fake();
    await run(f, '\u{1F680}'.repeat(1_500));
    expect(f.state.inserts).toEqual([]);
  });
});

describe('a draft that fits is typed as it always was', () => {
  it(`types ${TYPED_DRAFT_MAX_CHARS} characters key by key and never inserts`, async () => {
    const f = fake();
    const text = longText(TYPED_DRAFT_MAX_CHARS);
    const started = clock;
    await run(f, text);
    expect(f.state.inserts).toEqual([]);
    expect(f.state.typeCalls.join('')).toBe(text);
    expect(clock - started).toBeLessThan(70_000);
  });

  it('types a short reply the same way', async () => {
    const f = fake();
    await run(f, 'a short reply');
    expect(f.state.inserts).toEqual([]);
  });
});

describe('what is typed is proved before anything can be submitted', () => {
  it('refuses a long draft whose inserted body the editor ignored, after one more try, with nothing posted', async () => {
    const f = fake({ ignoreInserts: true });
    const error = await run(f, longText(6_000)).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: 'composer_text_mismatch', errorClass: 'RETRYABLE' });
    expect((error as Error).message).toMatch(/Nothing was posted/);
    // Cleared once and entered again, not looped.
    expect(f.state.clears).toBe(1);
  });

  it('refuses a long draft the editor altered after it went in', async () => {
    const f = fake({ eatTail: 12 });
    await expect(run(f, longText(6_000))).rejects.toMatchObject({ reason: 'composer_text_mismatch' });
  });

  it('stops inserting when a piece throws and lets the read-back decide', async () => {
    const f = fake({ throwOnInsert: 3 });
    const error = await run(f, longText(6_000)).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: 'composer_text_mismatch' });
    // Each pass stopped at its first throwing piece instead of sending the rest.
    expect(f.state.inserts.length).toBeLessThanOrEqual(4);
  });

  it('reports a timeout, not a mismatch, when the budget really runs out, and does not start over', async () => {
    const f = fake();
    // An editor so slow that inserting 25,000 characters cannot finish.
    f.page.keyboard.insertText = async (piece: string) => {
      f.state.inserts.push(piece);
      f.state.text += piece;
      clock += 5_000;
    };
    const error = await run(f, longText(25_000)).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: 'composer_typing_timeout', errorClass: 'RETRYABLE' });
    expect(f.state.clears).toBe(0);
  });
});

describe('inserting on its own', () => {
  it('sends nothing once the budget is spent', async () => {
    const f = fake();
    const done = await insertIntoEditor(f.page as never, longText(3_000), 0);
    expect(done).toBe(false);
    expect(f.state.inserts).toEqual([]);
  });

  it('keeps blank lines and leading line breaks as Enter presses', async () => {
    const f = fake();
    await insertIntoEditor(f.page as never, '\nfirst\n\nsecond', 60_000);
    expect(f.state.text).toBe('\nfirst\n\nsecond');
    expect(f.state.enters).toBe(3);
  });
});
