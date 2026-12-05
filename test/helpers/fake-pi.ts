import type { ExtensionAPI, ExtensionEvent } from '@earendil-works/pi-coding-agent';
import { stub, type StubOptions } from './stub.ts';

export type EventName = ExtensionEvent['type'];

/** The event pi dispatches for `name`. */
export type EventOf<E extends EventName> = Extract<ExtensionEvent, { type: E }>;

/** The fields of the event for `name` beyond its `type`. */
export type EventPayload<E extends EventName> = EventOf<E> extends infer T ? (T extends unknown ? Omit<T, 'type'> : never) : never;

/**
 * A handler as the fake stores it. The event is pi's; the context is erased because tests dispatch with
 * structural contexts. Registration through `pi.on` is still checked against pi.
 */
export type Handler<E extends EventName = EventName> = (event: EventOf<E>, ctx: unknown) => unknown;

/** An event for `name` that may omit fields; the fields it carries are still checked against pi's type. */
export type PartialEvent<E extends EventName> = { type: E } & Partial<EventPayload<E>>;

/** A registered handler as `FakePi.handler` returns it: called directly, with a possibly partial event. */
export type PartialHandler<E extends EventName> = (event: PartialEvent<E>, ctx: unknown) => unknown;

export interface FakePi<T extends ExtensionAPI = ExtensionAPI> {
  readonly pi: T;
  /** Handlers registered through `pi.on`, by event name, in registration order. */
  readonly handlers: ReadonlyMap<EventName, readonly Handler[]>;
  /** The one handler registered for `event`, or undefined when there is none; throws when there are several. */
  handler<E extends EventName>(event: E): PartialHandler<E> | undefined;
  /** Awaits every handler registered for `name`, in order, with the complete event; resolves to their results. */
  emit<E extends EventName>(name: E, payload: EventPayload<E>, ctx: unknown): Promise<unknown[]>;
  /**
   * `emit` for a test that deliberately sends only some of the event's fields. The fields it does send are
   * still checked against pi's event type.
   */
  emitPartial<E extends EventName>(name: E, payload: Partial<EventPayload<E>>, ctx: unknown): Promise<unknown[]>;
}

export interface FakePiOptions<T extends ExtensionAPI = ExtensionAPI> {
  /** Names the fake in the error thrown when a test reads a member it did not fake. */
  name?: string;
  /** Called on every `pi.on` registration, before the handler is stored. */
  onRegister?(event: EventName): void;
  /** Members that read as `undefined`, as on a pi version without them (see `stub`). */
  absent?: StubOptions<T>['absent'];
}

/**
 * A typed fake of pi's `ExtensionAPI`, or of `T`, a view of it with members only some pi versions have.
 * `on` has pi's signature and returns a working unsubscribe; every other member given in `members` is
 * checked against `T`, and reading one that was not given throws (see `stub`).
 */
// TypeScript cannot relate `Omit<Partial<T>, 'on'>` to `Partial<T>` for a generic `T`, so the body is typed against
// `ExtensionAPI`; the stub serves whichever members it is given, so it is a `T` at runtime.
export function fakePi<T extends ExtensionAPI = ExtensionAPI>(members?: Omit<Partial<T>, 'on'>, options?: FakePiOptions<T>): FakePi<T>;
export function fakePi(members: Omit<Partial<ExtensionAPI>, 'on'> = {}, { name = 'pi', onRegister, absent }: FakePiOptions = {}): FakePi {
  const handlers = new Map<EventName, Handler[]>();
  function on(event: EventName, handler: Handler): () => void {
    onRegister?.(event);
    handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    return () =>
      handlers.set(
        event,
        (handlers.get(event) ?? []).filter((h) => h !== handler),
      );
  }
  function handler<E extends EventName>(event: E): PartialHandler<E> | undefined {
    const registered = handlers.get(event) ?? [];
    if (registered.length > 1) throw new Error(`${name}.on('${event}') was registered ${registered.length} times`);
    const [h] = registered;
    return h && ((partial, ctx) => h(asEvent(partial), ctx));
  }
  async function dispatch(type: EventName, payload: object, ctx: unknown): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const h of handlers.get(type) ?? []) results.push(await h(asEvent({ ...payload, type }), ctx));
    return results;
  }
  const emit = <E extends EventName>(type: E, payload: EventPayload<E>, ctx: unknown) => dispatch(type, payload, ctx);
  const emitPartial = <E extends EventName>(type: E, payload: Partial<EventPayload<E>>, ctx: unknown) => dispatch(type, payload, ctx);
  // pi's `on` is one overload per event; a single implementation cannot be checked against all of them.
  return { pi: stub<ExtensionAPI>(name, { ...members, on: on as ExtensionAPI['on'] }, { absent }), handlers, handler, emit, emitPartial };
}

/** An in-memory `pi.events` that delivers each emit synchronously to the listeners of its channel, as pi's does. */
export function fakeEvents(): ExtensionAPI['events'] {
  const channels = new Map<string, Set<(data: unknown) => void>>();
  return {
    emit(channel, data) {
      channels.get(channel)?.forEach((listener) => {
        listener(data);
      });
    },
    on(channel, listener) {
      const listeners = channels.get(channel) ?? new Set();
      channels.set(channel, listeners.add(listener));
      return () => void listeners.delete(listener);
    },
  };
}

/**
 * The shapes a test reads registrations back as. Tests call registered tools, commands, shortcuts and
 * renderers with structural fakes, not pi's types, so each harness declares the view it needs.
 */
export interface RegistrationView {
  tool?: unknown;
  command?: unknown;
  shortcut?: unknown;
  renderer?: unknown;
}

type RegisterMember = 'registerTool' | 'registerCommand' | 'registerShortcut' | 'registerMessageRenderer';

export interface Registrations<V extends RegistrationView> {
  /** Registered tools by name, commands by name, shortcuts by key and message renderers by custom type. */
  readonly tools: Map<string, V['tool']>;
  readonly commands: Map<string, V['command']>;
  readonly shortcuts: Map<string, V['shortcut']>;
  readonly renderers: Map<string, V['renderer']>;
  /** `ExtensionAPI` members that record each registration; spread into `fakePi`'s members. */
  readonly members: Pick<ExtensionAPI, RegisterMember>;
  /** Records a tool and returns its view, for a harness that also reacts to the registration. */
  tool(definition: { readonly name: string }): V['tool'];
  /** Records a message renderer and returns its view. */
  renderer(customType: string, renderer: unknown): V['renderer'];
}

/** Captures what an extension registers on a `fakePi`, narrowed once to the harness's view of it. */
export function captureRegistrations<V extends RegistrationView>(): Registrations<V> {
  const tools = new Map<string, V['tool']>();
  const commands = new Map<string, V['command']>();
  const shortcuts = new Map<string, V['shortcut']>();
  const renderers = new Map<string, V['renderer']>();
  const record = <T>(map: Map<string, T>, key: string, value: unknown): T => {
    const narrowed = asView<T>(value);
    map.set(key, narrowed);
    return narrowed;
  };
  const tool = (definition: { readonly name: string }) => record(tools, definition.name, definition);
  const renderer = (customType: string, value: unknown) => record(renderers, customType, value);
  const members: Pick<ExtensionAPI, RegisterMember> = {
    registerTool: (definition) => void tool(definition),
    registerCommand: (name, command) => void record(commands, name, command),
    registerShortcut: (key, shortcut) => void record(shortcuts, key, shortcut),
    registerMessageRenderer: (customType, value) => void renderer(customType, value),
  };
  return { tools, commands, shortcuts, renderers, members, tool, renderer };
}

/** The one place a registration becomes the harness's structural view of it. */
function asView<T>(value: unknown): T {
  return value as T;
}

/**
 * The one place a test-built event becomes pi's: callers have already checked it against the event type
 * for its name, which TypeScript cannot correlate with the member of the event union.
 */
function asEvent(event: object): ExtensionEvent {
  return event as ExtensionEvent;
}

/**
 * Settings as `pi.getSettings()` returns them. pi hands extensions the merged settings files, including
 * the extension-owned keys (and invalid values) that pi's `Settings` type does not declare.
 */
export function rawSettings(value: unknown): ReturnType<ExtensionAPI['getSettings']> {
  return value as ReturnType<ExtensionAPI['getSettings']>;
}
