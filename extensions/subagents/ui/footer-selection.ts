import type { KeybindingsManager } from '@earendil-works/pi-coding-agent';
import { decodeKittyPrintable, type Component } from '@earendil-works/pi-tui';
import type { Registry, RunView } from '../registry.ts';
import { isActive } from './rows.ts';

export type FooterSelectionResult = { action: 'open'; agentId: string } | { action: 'close' };

export interface FooterSelectionOptions {
  /** The runs the footer currently shows, in drawn order. */
  runs: () => readonly RunView[];
  registry: Pick<Registry, 'stop' | 'moveToBackground'>;
  keybindings: Pick<KeybindingsManager, 'matches'>;
  /** The run to select first, when it is shown; otherwise the first row. */
  selectedAgentId?: string;
  /** Called after the selection moved to another run, so the footer redraws. */
  onChange: () => void;
  done: (result: FooterSelectionResult) => void;
}

export interface FooterSelection extends Component {
  /** The selected run; undefined once no run is shown or the selection ended. */
  readonly selectedAgentId: string | undefined;
  /**
   * Re-reads the shown runs: a selected run that left hands the selection to the row now at its index, or to the
   * last row; with no run shown the selection ends with `close`.
   */
  sync(): void;
  handleInput(data: string): void;
  dispose(): void;
}

const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

/**
 * The text a key press types, as pi's editor reads it; undefined for a key that types nothing, such as an arrow or
 * a paste. The decoded text is checked too: pi 1.7.0 decodes a Kitty report of DEL or of a C1 control as text.
 */
function typedText(data: string): string | undefined {
  const text = decodeKittyPrintable(data) ?? data;
  return text !== '' && !CONTROL.test(text) ? text : undefined;
}

/** The footer hint while a row is selected. */
export const FOOTER_SELECTION_HINT = '↑↓ select · enter open · x stop · b background · esc back';

/**
 * The keyboard selection over the footer's run rows. It draws nothing: the footer marks the selected row, and this
 * component only holds the focus, so the prompt stays on screen.
 */
export function createFooterSelection(options: FooterSelectionOptions): FooterSelection {
  const { registry, keybindings, onChange } = options;
  let ended = false;
  let index = Math.max(
    0,
    options.runs().findIndex((run) => run.agentId === options.selectedAgentId),
  );
  let selectedId: string | undefined = options.runs()[index]?.agentId;

  function finish(result: FooterSelectionResult): void {
    if (ended) return;
    ended = true;
    selectedId = undefined;
    options.done(result);
  }

  /** The shown runs with the selection on one of them, or undefined once the selection ended. */
  function sync(): readonly RunView[] | undefined {
    if (ended) return undefined;
    const runs = options.runs();
    if (runs.length === 0) {
      finish({ action: 'close' });
      return undefined;
    }
    const at = runs.findIndex((run) => run.agentId === selectedId);
    index = at >= 0 ? at : Math.min(index, runs.length - 1);
    select(runs, index);
    return runs;
  }

  function select(runs: readonly RunView[], next: number): void {
    index = next;
    const agentId = runs[next]!.agentId;
    if (agentId === selectedId) return;
    selectedId = agentId;
    onChange();
  }

  return {
    get selectedAgentId() {
      return selectedId;
    },
    sync() {
      sync();
    },
    render: () => [],
    invalidate() {},
    handleInput(data: string): void {
      const shown = selectedId;
      const runs = sync();
      if (!runs) return;
      if (keybindings.matches(data, 'tui.select.cancel')) return finish({ action: 'close' });
      // A selection that just moved off a run that left has not been drawn yet, so a key that acts on a row was not
      // meant for it.
      if (selectedId !== shown) return;
      const run = runs[index]!;
      if (keybindings.matches(data, 'tui.select.up')) return index === 0 ? finish({ action: 'close' }) : select(runs, index - 1);
      if (keybindings.matches(data, 'tui.select.down')) return select(runs, Math.min(index + 1, runs.length - 1));
      if (keybindings.matches(data, 'tui.select.confirm')) return finish({ action: 'open', agentId: run.agentId });
      const text = typedText(data);
      if (text === 'x') {
        if (isActive(run)) registry.stop(run.agentId).catch(() => {});
      } else if (text === 'b') {
        if (!run.background && (run.state === 'starting' || run.state === 'running')) registry.moveToBackground(run.agentId);
      } else if (text !== undefined) {
        // Typing belongs in the prompt. The key itself is dropped: pi offers an extension no way to type into its
        // editor, only to paste, and a paste spaces a leading `/` and opens no completion menu.
        finish({ action: 'close' });
      }
    },
    dispose() {
      ended = true;
      selectedId = undefined;
    },
  };
}
