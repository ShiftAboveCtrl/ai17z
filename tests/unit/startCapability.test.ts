import { describe, expect, it } from 'vitest';
import { capabilityNeededBy } from '@xbam/runtime';
import { getChannelAdapter } from '@xbam/channels';

/**
 * What Start asks an agent to be permitted to do on an account.
 *
 * It was REPLY for every link, which blocked a default Threads agent behind a
 * permission its channel cannot use. The question is now the link's own action,
 * for a channel that cannot reply; for every channel that can, it is REPLY
 * exactly as before.
 */
describe('the permission Start asks for', () => {
  const capabilitiesOf = (channel: 'x' | 'threads' | 'mock' | 'bluesky') => getChannelAdapter(channel).capabilities;

  it('is POST for a default Threads link, which is the permission it is granted', () => {
    expect(capabilityNeededBy('POST', capabilitiesOf('threads'))).toBe('POST');
  });

  it('is REPLY for a monitor-only Threads link, or one for an action Threads cannot perform, as today', () => {
    expect(capabilityNeededBy('NONE', capabilitiesOf('threads'))).toBe('REPLY');
    expect(capabilityNeededBy('LIKE', capabilitiesOf('threads'))).toBe('REPLY');
    expect(capabilityNeededBy(undefined, capabilitiesOf('threads'))).toBe('REPLY');
  });

  it('is REPLY for every channel that can reply, whatever the link says, so X is unchanged', () => {
    for (const channel of ['x', 'mock', 'bluesky'] as const) {
      for (const action of ['REPLY', 'POST', 'NONE', 'LIKE', undefined]) {
        expect(capabilityNeededBy(action, capabilitiesOf(channel)), `${channel} ${action}`).toBe('REPLY');
      }
    }
  });
});
