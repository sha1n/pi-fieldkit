import type { ElementAccessExpression, Node } from 'typescript/unstable/ast';
import { NodeFlags } from 'typescript/unstable/ast';
import {
  isAsExpression,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isNonNullExpression,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isSatisfiesExpression,
  isTypeAssertion,
  isVariableDeclaration,
} from 'typescript/unstable/ast/is';
import { declarationOf, lineOf, literalText, parseSources } from './sources.ts';

const INVOKERS = new Set(['call', 'apply', 'bind']);

/**
 * Each call in `files` (repository-relative name → TypeScript source) through a member whose name is not a string
 * constant, as `file:line: what`: `pi['get' + 'Settings']()`, `pi[name]()`, `pi?.[name]?.()`, `(pi[name])()` and
 * `pi[name].call(pi)`, whatever the receiver, since a computed name can reach any member of the extension API,
 * `getSettings` included. The one exception is a lookup table: a receiver bound, in this file, to a `const` whose
 * initializer is an object literal (`const NATIVE = { … }; NATIVE[name]()`), whose members the source shows.
 */
export function computedCalls(files: Record<string, string>): string[] {
  return parseSources(files, (file, sourceFile) => {
    const found: string[] = [];
    const visit = (node: Node): void => {
      if (isCallExpression(node)) {
        const access = calledAccess(node.expression);
        if (access && !isConstant(access.argumentExpression) && !isLookupTable(access.expression)) {
          found.push(`${file}:${lineOf(sourceFile, access)}: a call through a computed member name`);
        }
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
    return found;
  });
}

/** The expression under parentheses, `!` and type assertions (`as`, `satisfies`, `<T>`), which change no value. */
const unwrap = (node: Node): Node =>
  isParenthesizedExpression(node) ||
  isNonNullExpression(node) ||
  isAsExpression(node) ||
  isSatisfiesExpression(node) ||
  isTypeAssertion(node)
    ? unwrap(node.expression)
    : node;

/** The name of a member access by name or by a constant key, else undefined. */
function memberName(node: Node): string | undefined {
  if (isPropertyAccessExpression(node) && isIdentifier(node.name)) return node.name.text;
  if (isElementAccessExpression(node) && isConstant(node.argumentExpression)) return constantText(node.argumentExpression);
  return undefined;
}

/**
 * The element access with a computed name a call invokes: its callee, or the receiver of the callee's `call`, `apply`
 * or `bind`, however that member is named.
 */
function calledAccess(callee: Node): ElementAccessExpression | undefined {
  const target = unwrap(callee);
  const name = memberName(target);
  if (name !== undefined && INVOKERS.has(name) && (isPropertyAccessExpression(target) || isElementAccessExpression(target))) {
    const receiver = unwrap(target.expression);
    if (isElementAccessExpression(receiver)) return receiver;
  }
  if (isElementAccessExpression(target)) return target;
  return undefined;
}

/** A string literal, or an identifier bound to a `const` initialised with one. */
function isConstant(node: Node): boolean {
  return constantText(node) !== undefined;
}

function constantText(node: Node): string | undefined {
  const literal = literalText(node);
  if (literal !== undefined) return literal;
  const declaration = isIdentifier(node) ? declarationOf(node) : undefined;
  return declaration !== undefined && isConstDeclaration(declaration) ? literalText(declaration.initializer) : undefined;
}

function isLookupTable(receiver: Node): boolean {
  const target = unwrap(receiver);
  const declaration = isIdentifier(target) ? declarationOf(target) : undefined;
  return (
    declaration !== undefined &&
    isConstDeclaration(declaration) &&
    declaration.initializer !== undefined &&
    isObjectLiteralExpression(declaration.initializer)
  );
}

function isConstDeclaration(node: Node): node is Node & { initializer?: Node } {
  return isVariableDeclaration(node) && (node.parent.flags & NodeFlags.Const) !== 0;
}
