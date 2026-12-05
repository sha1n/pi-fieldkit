interface Node<T> {
  value: T;
  prev: Node<T> | undefined;
  next: Node<T> | undefined;
}

/** A first-in-first-out queue of distinct values with constant-time add, delete, membership, and shift. */
export interface Fifo<T> {
  readonly size: number;
  /** Appends the value; a value already queued moves to the back. */
  add(value: T): void;
  /** Removes the value wherever it is; false when it was not queued. */
  delete(value: T): boolean;
  has(value: T): boolean;
  /** Removes and returns the oldest value; undefined when empty. */
  shift(): T | undefined;
}

export function createFifo<T>(): Fifo<T> {
  // A linked list: a Set iterator recreated per shift rescans the deleted slots at its head on V8.
  const nodes = new Map<T, Node<T>>();
  let head: Node<T> | undefined;
  let tail: Node<T> | undefined;

  function unlink(node: Node<T>): void {
    if (node.prev) node.prev.next = node.next;
    else head = node.next;
    if (node.next) node.next.prev = node.prev;
    else tail = node.prev;
    nodes.delete(node.value);
  }

  function remove(value: T): boolean {
    const node = nodes.get(value);
    if (!node) return false;
    unlink(node);
    return true;
  }

  return {
    get size() {
      return nodes.size;
    },
    add(value) {
      remove(value);
      const node: Node<T> = { value, prev: tail, next: undefined };
      if (tail) tail.next = node;
      else head = node;
      tail = node;
      nodes.set(value, node);
    },
    delete: remove,
    has: (value) => nodes.has(value),
    shift() {
      if (!head) return undefined;
      const node = head;
      unlink(node);
      return node.value;
    },
  };
}
