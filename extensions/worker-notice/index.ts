import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { getKeybindings, isKeyRelease } from '@earendil-works/pi-tui';
import { createDraftKeeper } from './keeper.ts';
import { registerOrcaWakeups } from './orca.ts';

export default function (pi: ExtensionAPI) {
  registerOrcaWakeups(pi);
  // pi removes terminal input listeners on every session switch, so each session adds its own.
  pi.on('session_start', (_event, ctx) => {
    if (ctx.mode !== 'tui') return;
    ctx.ui.onTerminalInput(
      createDraftKeeper(
        { getText: () => ctx.ui.getEditorText(), setText: (text) => ctx.ui.setEditorText(text) },
        { isSubmit: (data) => !isKeyRelease(data) && getKeybindings().matches(data, 'tui.input.submit') },
      ),
    );
  });
}
