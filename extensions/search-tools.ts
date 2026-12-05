import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const SEARCH_TOOLS = ['grep', 'find'];

export default function (pi: ExtensionAPI) {
  pi.on('session_start', (event) => {
    // Pi carries the user's tool selection across a reload, so re-adding the tools would undo a deactivation.
    if (event.reason === 'reload') return;
    pi.setActiveTools([...new Set([...pi.getActiveTools(), ...SEARCH_TOOLS])]);
  });
}
