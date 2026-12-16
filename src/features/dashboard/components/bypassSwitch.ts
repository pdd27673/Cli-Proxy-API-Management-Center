import type { CollectorCodexSwitchResult } from '@/types/collector';
import { getErrorMessage } from '@/utils/helpers';

export interface SwitchState {
  selected: ReadonlySet<string>;
  phase: 'idle' | 'submitting' | 'done' | 'error';
  result: CollectorCodexSwitchResult | null;
  /** How many threads were sent with the last confirm. */
  requested: number;
  error: string | null;
}

export type SwitchAction =
  | { type: 'toggle'; id: string }
  | { type: 'selectAll'; ids: string[] }
  | { type: 'clear' }
  | { type: 'submit' }
  | { type: 'success'; result: CollectorCodexSwitchResult }
  | { type: 'failure'; message: string };

export const initialSwitchState: SwitchState = {
  selected: new Set(),
  phase: 'idle',
  result: null,
  requested: 0,
  error: null,
};

export function switchReducer(state: SwitchState, action: SwitchAction): SwitchState {
  switch (action.type) {
    case 'toggle': {
      const selected = new Set(state.selected);
      if (!selected.delete(action.id)) selected.add(action.id);
      return { ...state, selected };
    }
    case 'selectAll':
      return { ...state, selected: new Set(action.ids) };
    case 'clear':
      return { ...state, selected: new Set() };
    case 'submit':
      return {
        ...state,
        phase: 'submitting',
        error: null,
        result: null,
        requested: state.selected.size,
      };
    case 'success':
      // The switched threads leave the list; nothing stays selected.
      return { ...state, phase: 'done', result: action.result, selected: new Set() };
    case 'failure':
      // Selection stays so the user can retry; no partial result is shown.
      return { ...state, phase: 'error', error: action.message, result: null };
  }
}

export const canConfirm = (state: SwitchState): boolean =>
  state.selected.size > 0 && state.phase !== 'submitting';

interface ConfirmArgs {
  api: { switchCodexThreads: (ids: string[]) => Promise<CollectorCodexSwitchResult> };
  selected: ReadonlySet<string>;
  refresh: () => Promise<unknown> | void;
  dispatch: (action: SwitchAction) => void;
  /** False once the dialog is closed or reopened; late responses are then ignored. */
  isCurrent: () => boolean;
}

/** Sends the explicit selected ids (never "all"), then refreshes the notice count. */
export async function confirmSwitch({ api, selected, refresh, dispatch, isCurrent }: ConfirmArgs) {
  if (selected.size === 0) return;
  const ids = [...selected];
  dispatch({ type: 'submit' });
  let result: CollectorCodexSwitchResult;
  try {
    result = await api.switchCodexThreads(ids);
  } catch (error) {
    if (isCurrent())
      dispatch({ type: 'failure', message: getErrorMessage(error, 'Unknown error') });
    return;
  }
  if (isCurrent()) dispatch({ type: 'success', result });
  // The switch already happened; a failed refresh is picked up by the next dashboard poll.
  try {
    await refresh();
  } catch {
    /* ignore */
  }
}
