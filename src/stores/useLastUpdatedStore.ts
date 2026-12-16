import { create } from 'zustand';

interface LastUpdatedState {
  /** Epoch ms of the last successful data load (config or dashboard); null until one happens. */
  at: number | null;
  mark: (at?: number) => void;
  reset: () => void;
}

/** Drives the "Updated HH:MM:SS" label in the top bar. Only real loads call `mark`. */
export const useLastUpdatedStore = create<LastUpdatedState>((set) => ({
  at: null,
  mark: (at = Date.now()) => set({ at }),
  reset: () => set({ at: null }),
}));
