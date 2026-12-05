import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isKeyRelease } from '@earendil-works/pi-tui';
import { createPasteExpander } from './expander.ts';

export default function (pi: ExtensionAPI) {
  // pi removes terminal input listeners on every session switch, so each session adds its own.
  pi.on('session_start', (_event, ctx) => {
    if (ctx.mode !== 'tui') return;
    ctx.ui.onTerminalInput(
      createPasteExpander(
        { getText: () => ctx.ui.getEditorText(), setText: (text) => ctx.ui.setEditorText(text) },
        {
          isKeyRelease,
          // pi does not redraw after a consumed input or setEditorText, and offers extensions no
          // redraw call; the notice redraws the screen, so the expanded text appears at once.
          onExpand: () => ctx.ui.notify('Expanded pasted text', 'info'),
        },
      ),
    );
  });
}
