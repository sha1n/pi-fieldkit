import { dirname, posix } from 'node:path';
import type { Identifier, Node } from 'typescript/unstable/ast';
import {
  isArrowFunction,
  isCallExpression,
  isElementAccessExpression,
  isFunctionDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportSpecifier,
  isNewExpression,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isReturnStatement,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isVariableDeclaration,
  isVariableStatement,
} from 'typescript/unstable/ast/is';
import { NodeFlags, SyntaxKind } from 'typescript/unstable/ast';
import {
  declarationOf,
  declaringScope,
  isFunctionLike,
  isRelative,
  isValueReference,
  lineOf,
  literalText,
  moduleReferences,
  parseSources,
} from './sources.ts';

/**
 * The convention that makes every environment read in shipped code findable:
 * - the environment is `process.env`, or a binding or property whose name matches {@link ENV_NAME}, or the result
 *   of a call to a function whose name ends in `Environment` (a copy for a child process);
 * - each such value is only read by a member name (`env.NAME`, `env['NAME']`, `env[CONSTANT]` where CONSTANT
 *   resolves, by lexical binding, to a string constant in this file or an import of one), or handed on whole to
 *   another binding or property matching {@link ENV_NAME}: a variable, a parameter default, an object property, or a
 *   parameter of a function declared in shipped code;
 * - a copy (`{ ...env }`) is only made in an object returned by an `*Environment` function or stored under an env name;
 * - `process` is only used as `process.<member>`, so it cannot be renamed or destructured, and never imported;
 * - every read is inside a function, never at module scope, where it runs once however many startups load the module.
 * Anything else, such as `const { HOME } = process.env` or `const e = process.env`, is a problem.
 */
export const ENV_NAME = /^(env|[a-z][A-Za-z0-9]*Env)$/;
const COPY_FUNCTION = /Environment$/;
const PROCESS_MODULES = new Set(['process', 'node:process']);

export interface EnvironmentReads {
  /** The variable names read, sorted and unique. */
  names: string[];
  /** Each place that breaks the convention, as `file:line: what`. */
  problems: string[];
}

interface ModuleExports {
  constants: Map<string, string>;
  /** Function name → its parameter names, `undefined` for a destructured parameter. */
  functions: Map<string, (string | undefined)[]>;
}

const parameterNames = (fn: Node & { parameters: readonly { name: Node }[] }) =>
  fn.parameters.map((parameter) => (isIdentifier(parameter.name) ? parameter.name.text : undefined));

/** The environment variables `files` (repository-relative name → TypeScript source) read, and where they break the convention. */
export function environmentReads(files: Record<string, string>): EnvironmentReads {
  const modules = new Map<string, ModuleExports>();
  parseSources(files, (file, sourceFile) => {
    const exports: ModuleExports = { constants: new Map(), functions: new Map() };
    for (const statement of sourceFile.statements) {
      const exported = (statement as { modifiers?: readonly Node[] }).modifiers?.some(
        (modifier) => modifier.kind === SyntaxKind.ExportKeyword,
      );
      if (!exported) continue;
      if (isVariableStatement(statement) && (statement.declarationList.flags & NodeFlags.Const) !== 0) {
        for (const declaration of statement.declarationList.declarations) {
          const value = literalText(declaration.initializer);
          if (isIdentifier(declaration.name) && value !== undefined) exports.constants.set(declaration.name.text, value);
        }
      }
      if (isFunctionDeclaration(statement) && statement.name) exports.functions.set(statement.name.text, parameterNames(statement));
    }
    modules.set(file, exports);
    return [];
  });

  const names = new Set<string>();
  const problems = parseSources(files, (file, sourceFile) => {
    const found: string[] = [];
    const problem = (node: Node, what: string) => found.push(`${file}:${lineOf(sourceFile, node)}: ${what}`);

    /** The exports of the shipped module an import specifier names, with the name it is exported under. */
    const imported = (identifier: Identifier): { exports: ModuleExports; name: string } | undefined => {
      const declaration = declarationOf(identifier);
      if (declaration === undefined || !isImportSpecifier(declaration)) return undefined;
      const statement = declaration.parent.parent.parent;
      const specifier = isImportDeclaration(statement) ? literalText(statement.moduleSpecifier) : undefined;
      if (specifier === undefined || !isRelative(specifier)) return undefined;
      const exports = modules.get(posix.join(dirname(file), specifier));
      return exports && { exports, name: (declaration.propertyName ?? declaration.name).text };
    };

    /** The string constant `node` is: a literal, or an identifier bound to a literal `const` or an import of one. */
    const constant = (node: Node): string | undefined => {
      const literal = literalText(node);
      if (literal !== undefined || !isIdentifier(node)) return literal;
      const declaration = declarationOf(node);
      if (declaration !== undefined && isVariableDeclaration(declaration)) {
        const constDeclaration = (declaration.parent.flags & NodeFlags.Const) !== 0;
        return constDeclaration ? literalText(declaration.initializer) : undefined;
      }
      const source = imported(node);
      return source?.exports.constants.get(source.name);
    };

    /** The parameter names of the function `callee` calls, when it is a function declared in shipped code. */
    const parametersOf = (callee: Node): (string | undefined)[] | undefined => {
      if (!isIdentifier(callee)) return undefined;
      const declaration = declarationOf(callee);
      if (declaration !== undefined && isFunctionDeclaration(declaration)) return parameterNames(declaration);
      const source = imported(callee);
      return source?.exports.functions.get(source.name);
    };

    const isEnvironment = (node: Node): boolean => {
      if (isPropertyAccessExpression(node)) return ENV_NAME.test(node.name.text);
      if (isIdentifier(node)) return ENV_NAME.test(node.text) && isValueReference(node);
      return isCallExpression(node) && isIdentifier(node.expression) && COPY_FUNCTION.test(node.expression.text);
    };

    /** Whether the object literal `object` holds a copy of the environment where the convention keeps tracking it. */
    const tracksCopy = (object: Node): boolean => {
      let parent = object.parent;
      while (isParenthesizedExpression(parent)) parent = parent.parent;
      if (isReturnStatement(parent) || isArrowFunction(parent)) {
        let fn: Node | undefined = parent;
        while (fn && !isFunctionLike(fn)) fn = fn.parent;
        const name = fn && (fn as { name?: Node }).name;
        return name !== undefined && isIdentifier(name) && COPY_FUNCTION.test(name.text);
      }
      return handsOnWhole(object);
    };

    /** Whether `value`, an environment, goes whole into a binding or property the convention tracks. */
    const handsOnWhole = (value: Node): boolean => {
      const parent = value.parent;
      const named = (name: Node | undefined) => name !== undefined && isIdentifier(name) && ENV_NAME.test(name.text);
      if (isPropertyAssignment(parent)) return parent.initializer === value && named(parent.name);
      if (isShorthandPropertyAssignment(parent)) return true;
      if (isVariableDeclaration(parent) || isParameterDeclaration(parent)) return parent.initializer === value && named(parent.name);
      if ((isCallExpression(parent) || isNewExpression(parent)) && parent.expression !== value) {
        const index = parent.arguments?.indexOf(value as never) ?? -1;
        const parameter = parametersOf(parent.expression)?.[index];
        return parameter !== undefined && ENV_NAME.test(parameter);
      }
      return false;
    };

    for (const { specifier, node } of moduleReferences(sourceFile)) {
      if (PROCESS_MODULES.has(specifier)) problem(node, `\`${specifier}\` imported; read the environment as the global \`process.env\``);
    }

    const read = (access: Node, name: string): void => {
      names.add(name);
      if (atModuleScope(access)) problem(access, `\`${name}\` read at module scope, once however many startups load the module`);
    };

    const visit = (node: Node): void => {
      if (isIdentifier(node) && node.text === 'process' && isValueReference(node) && isGlobal(node)) {
        if (!(isPropertyAccessExpression(node.parent) && node.parent.expression === node))
          problem(node, '`process` used other than as `process.<member>`');
      }
      if (isSpreadAssignment(node) && isEnvironment(node.expression) && !tracksCopy(node.parent)) {
        problem(node, 'a copy of the environment that is neither returned by an `*Environment` function nor stored under an env name');
      } else if (isEnvironment(node)) {
        const parent = node.parent;
        if (isPropertyAccessExpression(parent) && parent.expression === node) {
          read(parent, parent.name.text);
        } else if (isElementAccessExpression(parent) && parent.expression === node) {
          const name = constant(parent.argumentExpression);
          if (name === undefined) problem(parent, 'an environment variable whose name is not a string constant');
          else read(parent, name);
        } else if (!isSpreadAssignment(parent) && !handsOnWhole(node)) {
          problem(node, 'the environment read other than by member name or handed to a binding not named like `env`');
        }
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
    return found;
  });
  return { names: [...names].sort(), problems };
}

const isGlobal = (identifier: Identifier): boolean => declaringScope(identifier) === undefined;

function atModuleScope(node: Node): boolean {
  for (let scope: Node | undefined = node.parent; scope; scope = scope.parent) {
    if (isFunctionLike(scope)) return false;
  }
  return true;
}
