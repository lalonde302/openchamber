import { beforeEach, describe, expect, test } from 'bun:test';
import { useUIStore } from './useUIStore';

beforeEach(() => {
  useUIStore.setState({ browserBackdropEnabled: false, chatHistoryHidden: false });
});

describe('useUIStore browser backdrop', () => {
  test('hiding the history is independent of the feature while it is on', () => {
    useUIStore.getState().setBrowserBackdropEnabled(true);
    useUIStore.getState().setChatHistoryHidden(true);

    expect(useUIStore.getState().browserBackdropEnabled).toBe(true);
    expect(useUIStore.getState().chatHistoryHidden).toBe(true);
  });

  test('turning the feature off restores the history', () => {
    useUIStore.getState().setBrowserBackdropEnabled(true);
    useUIStore.getState().setChatHistoryHidden(true);

    useUIStore.getState().setBrowserBackdropEnabled(false);

    expect(useUIStore.getState().browserBackdropEnabled).toBe(false);
    expect(useUIStore.getState().chatHistoryHidden).toBe(false);
  });
});
