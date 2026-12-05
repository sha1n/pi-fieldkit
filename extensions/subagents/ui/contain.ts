import type { Component } from '@earendil-works/pi-tui';

export interface ContainHooks {
  onFailure(error: unknown): void;
  onDispose?(): void;
}

/**
 * Wraps `component` in place, and returns it, so that an exception from `render` or `handleInput` reaches
 * `onFailure`, once, instead of the TUI, where it ends the pi process. After a failure the component renders
 * nothing and ignores input without its own methods being called again. An exception from `onFailure` is
 * dropped too. Each `dispose` call reaches `onDispose` first; the component's own `dispose` runs only on the first.
 */
export function containFailures<C extends Component & { dispose?(): void }>(component: C, { onFailure, onDispose }: ContainHooks): C {
  const render = component.render.bind(component);
  const handleInput = component.handleInput?.bind(component);
  const dispose = component.dispose?.bind(component);
  let failed = false;
  let disposed = false;
  const fail = (error: unknown) => {
    failed = true;
    try {
      onFailure(error);
    } catch {}
  };
  component.render = (width) => {
    if (failed) return [];
    try {
      return render(width);
    } catch (error) {
      fail(error);
      return [];
    }
  };
  if (handleInput) {
    component.handleInput = (data) => {
      if (failed) return;
      try {
        handleInput(data);
      } catch (error) {
        fail(error);
      }
    };
  }
  if (dispose) {
    component.dispose = () => {
      onDispose?.();
      if (disposed) return;
      disposed = true;
      dispose();
    };
  }
  return component;
}
