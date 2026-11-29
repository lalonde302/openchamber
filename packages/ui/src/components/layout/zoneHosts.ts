import { create } from 'zustand';
import type { ContextZone } from '@/lib/workspace/zones';

/**
 * The elements each zone frame (`ContextPanel`) gives the surfaces that live
 * outside it. Keep-alive surfaces (the file editor, diffs, the terminal,
 * browser tabs, ...) are mounted once in `ContextSurfacePanes` and portalled
 * into the body of the zone their surface is placed in, so moving a surface
 * to another zone moves its DOM instead of remounting it.
 */
type ZoneElements = { left: HTMLElement | null; right: HTMLElement | null; bottom: HTMLElement | null };

type ZoneHostsState = {
  /** Where a zone's surface content goes. */
  body: ZoneElements;
  /** The zone header's toolbar slot (`contextPanelHeaderSlot`). */
  headerSlot: ZoneElements;
  /** Where a backdrop surface (browser behind chat) is mounted. */
  backdrop: HTMLElement | null;
  /** Whether a backdrop surface is currently in use. */
  backdropInUse: boolean;
  /**
   * The zone whose active surface is the backdrop. That zone collapses while
   * the surface is behind the chat, so it does not sit empty beside it.
   */
  backdropZone: ContextZone | null;
};

const EMPTY = { left: null, right: null, bottom: null } satisfies ZoneElements;

export const useZoneHostsStore = create<ZoneHostsState>(() => ({
  body: EMPTY,
  headerSlot: EMPTY,
  backdrop: null,
  backdropInUse: false,
  backdropZone: null,
}));

const setElement = (key: 'body' | 'headerSlot', zone: ContextZone, element: HTMLElement | null): void => {
  const current = useZoneHostsStore.getState()[key];
  if (current[zone] === element) return;
  useZoneHostsStore.setState({ [key]: { ...current, [zone]: element } });
};

export const setZoneBody = (zone: ContextZone, element: HTMLElement | null): void => setElement('body', zone, element);

export const setZoneHeaderSlot = (zone: ContextZone, element: HTMLElement | null): void => setElement('headerSlot', zone, element);

export const setZoneBackdropHost = (element: HTMLElement | null): void => {
  if (useZoneHostsStore.getState().backdrop === element) return;
  useZoneHostsStore.setState({ backdrop: element });
};

export const setBackdropInUse = (inUse: boolean): void => {
  if (useZoneHostsStore.getState().backdropInUse === inUse) return;
  useZoneHostsStore.setState({ backdropInUse: inUse });
};

export const setBackdropZone = (zone: ContextZone | null): void => {
  if (useZoneHostsStore.getState().backdropZone === zone) return;
  useZoneHostsStore.setState({ backdropZone: zone });
};
