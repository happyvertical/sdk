import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import ignore, { type Ignore } from 'ignore';
import type ts from 'typescript';
import type { Capability, CatalogBinding } from './catalog-data.js';

export interface ReuseFinding {
  kind: 'sdk-import' | 'potential-duplicate';
  capabilityId: string;
  binding: CatalogBinding;
  path: string;
  line: number;
  signal: string;
  caveat: string;
}

interface ScanDiagnostic {
  code:
    | 'unavailable-directory'
    | 'unreadable-directory'
    | 'unreadable-ignore'
    | 'unreadable-source'
    | 'invalid-source'
    | 'unsupported-source'
    | 'no-supported-source'
    | 'entry-limit'
    | 'file-limit'
    | 'file-size-limit'
    | 'depth-limit'
    | 'finding-limit';
  path?: string;
}

export interface ReuseReview {
  status: 'findings' | 'no-match' | 'incomplete';
  scannedFiles: number;
  findings: ReuseFinding[];
  diagnostics: ScanDiagnostic[];
}

const maxEntries = 10_000;
const maxFiles = 500;
const maxFileBytes = 256 * 1024;
const maxIgnoreBytes = 64 * 1024;
const maxDepth = 24;
const maxFindings = 200;

const skippedDirectories = new Set([
  'build',
  'coverage',
  'dist',
  'generated',
  'node_modules',
  'out',
  'vendor',
]);
const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const unsupportedExtension =
  /\.(?:astro|coffee|cs|go|java|jsonnet|kt|m|mdx|php|py|rb|rs|svelte|swift|vue)$/i;
const generatedName = /(?:\.d\.[cm]?ts|\.(?:generated|min)\.[cm]?[jt]sx?)$/i;
const generatedHeader = /^\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)/;
const generatedMarker = /@generated\b|\b(?:auto[ -]?generated|do not edit)\b/i;
const importCaveat =
  'The public binding is referenced. This alone does not establish its runtime use.';

const duplicateRules = [
  {
    id: 'spreadsheet.read-xlsx',
    module: 'xlsx',
    members: ['read', 'readFile', 'readFileSync'],
    signal: 'SheetJS workbook read',
    caveat:
      'Check the input format and workbook options. SheetJS reads multiple formats.',
  },
  {
    id: 'spreadsheet.read-xlsx',
    module: 'exceljs',
    members: [
      'Workbook().xlsx.load',
      'Workbook().xlsx.read',
      'Workbook().xlsx.readFile',
    ],
    signal: 'ExcelJS XLSX workbook read',
    caveat: 'Check the workbook features and supported input types.',
  },
  {
    id: 'email.send',
    module: 'nodemailer',
    members: ['createTransport().sendMail'],
    signal: 'Nodemailer transport send',
    caveat:
      'Check the provider, authentication, attachments and delivery requirements.',
  },
  {
    id: 'email.send',
    module: '@sendgrid/mail',
    members: ['send'],
    signal: 'SendGrid mail send',
    caveat: 'Check the provider, templates and delivery requirements.',
  },
  {
    id: 'payment.stripe-checkout',
    module: 'stripe',
    members: [
      '().checkout.sessions.create',
      'Stripe().checkout.sessions.create',
    ],
    signal: 'Stripe Checkout session creation',
    caveat:
      'Check the session options, payment mode and fulfillment requirements.',
  },
] as const;

interface Origin {
  module: string;
  members: string[];
}

function inspectSource(
  compiler: typeof ts,
  path: string,
  contents: string,
  capabilities: readonly Capability[],
): ReuseFinding[] | undefined {
  const file = compiler.createSourceFile(
    path,
    contents,
    compiler.ScriptTarget.Latest,
    true,
  );
  // Use a single-file compiler host to resolve lexical bindings without reading
  // project configuration, following imports, or loading plugins or libraries.
  const program = compiler.createProgram(
    [path],
    { allowJs: true, noLib: true, noResolve: true },
    {
      fileExists: (name) => name === path,
      readFile: (name) => (name === path ? contents : undefined),
      getSourceFile: (name) => (name === path ? file : undefined),
      getDefaultLibFileName: () => '',
      getCurrentDirectory: () => '',
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      writeFile: () => {},
    },
  );
  if (program.getSyntacticDiagnostics(file).length > 0) return undefined;
  const checker = program.getTypeChecker();
  const findings: ReuseFinding[] = [];
  const reported = new Set<string>();

  function report(
    capability: Capability,
    node: ts.Node,
    kind: ReuseFinding['kind'],
    signal: string,
    caveat: string,
  ) {
    const key = `${kind}:${capability.id}`;
    if (reported.has(key)) return;
    reported.add(key);
    findings.push({
      kind,
      capabilityId: capability.id,
      binding: capability.binding,
      path,
      line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
      signal,
      caveat,
    });
  }

  function importOrigin(declaration: ts.Declaration): Origin | undefined {
    if (compiler.isImportSpecifier(declaration)) {
      const clause = declaration.parent.parent;
      if (declaration.isTypeOnly || clause.isTypeOnly) return;
      const module = clause.parent.moduleSpecifier;
      if (compiler.isStringLiteral(module)) {
        return {
          module: module.text,
          members: [(declaration.propertyName ?? declaration.name).text],
        };
      }
    }
    if (
      compiler.isImportClause(declaration) ||
      compiler.isNamespaceImport(declaration)
    ) {
      const clause = compiler.isImportClause(declaration)
        ? declaration
        : declaration.parent;
      const module = clause.parent.moduleSpecifier;
      if (!clause.isTypeOnly && compiler.isStringLiteral(module)) {
        return { module: module.text, members: [] };
      }
    }
    if (compiler.isImportEqualsDeclaration(declaration)) {
      const reference = declaration.moduleReference;
      if (
        !declaration.isTypeOnly &&
        compiler.isExternalModuleReference(reference) &&
        compiler.isStringLiteral(reference.expression)
      ) {
        return { module: reference.expression.text, members: [] };
      }
    }
  }

  function origin(expression: ts.Expression, budget = 16): Origin | undefined {
    if (budget === 0) return;
    const childBudget = budget - 1;
    if (
      compiler.isParenthesizedExpression(expression) ||
      compiler.isAwaitExpression(expression)
    ) {
      return origin(expression.expression, childBudget);
    }
    if (compiler.isIdentifier(expression)) {
      const declaration =
        checker.getSymbolAtLocation(expression)?.declarations?.[0];
      if (!declaration) return;
      if (
        compiler.isVariableDeclaration(declaration) &&
        declaration.initializer &&
        declaration.parent.flags & compiler.NodeFlags.Const
      ) {
        return origin(declaration.initializer, childBudget);
      }
      if (
        compiler.isBindingElement(declaration) &&
        compiler.isObjectBindingPattern(declaration.parent)
      ) {
        const variable = declaration.parent.parent;
        const member = declaration.propertyName ?? declaration.name;
        if (
          compiler.isVariableDeclaration(variable) &&
          variable.initializer &&
          variable.parent.flags & compiler.NodeFlags.Const &&
          (compiler.isIdentifier(member) || compiler.isStringLiteral(member))
        ) {
          const source = origin(variable.initializer, childBudget);
          if (source)
            return { ...source, members: [...source.members, member.text] };
        }
      }
      return importOrigin(declaration);
    }
    if (
      compiler.isPropertyAccessExpression(expression) ||
      compiler.isElementAccessExpression(expression)
    ) {
      const member = compiler.isPropertyAccessExpression(expression)
        ? expression.name.text
        : compiler.isStringLiteral(expression.argumentExpression)
          ? expression.argumentExpression.text
          : undefined;
      const source = origin(expression.expression, childBudget);
      if (source && member !== undefined) {
        return { ...source, members: [...source.members, member] };
      }
    }
    if (
      compiler.isCallExpression(expression) ||
      compiler.isNewExpression(expression)
    ) {
      const { expression: callee } = expression;
      const args = expression.arguments ?? [];
      if (
        compiler.isCallExpression(expression) &&
        compiler.isIdentifier(callee) &&
        callee.text === 'require' &&
        !checker.getSymbolAtLocation(callee)?.declarations?.length &&
        args.length === 1 &&
        compiler.isStringLiteral(args[0])
      ) {
        return { module: args[0].text, members: [] };
      }
      const source = origin(callee, childBudget);
      if (source) {
        const members = [...source.members];
        members.push(`${members.pop() ?? ''}()`);
        return { ...source, members };
      }
    }
  }

  const byId = new Map(
    capabilities.map((capability) => [capability.id, capability]),
  );
  function checkSdk(source: Origin | undefined, node: ts.Node) {
    if (!source || source.members.length === 0) return;
    const symbol = source.members[0];
    for (const capability of capabilities) {
      if (
        source.module === capability.binding.importPath &&
        symbol === capability.binding.symbol
      ) {
        report(
          capability,
          node,
          'sdk-import',
          'Public SDK binding',
          importCaveat,
        );
      }
    }
  }

  const nodes: ts.Node[] = [file];
  while (nodes.length > 0) {
    const node = nodes.pop();
    if (!node) break;
    if (compiler.isImportSpecifier(node)) {
      checkSdk(importOrigin(node), node);
    }
    if (compiler.isBindingElement(node) && compiler.isIdentifier(node.name)) {
      checkSdk(origin(node.name), node);
    }
    if (
      compiler.isPropertyAccessExpression(node) ||
      compiler.isElementAccessExpression(node)
    ) {
      checkSdk(origin(node), node);
    }
    if (compiler.isCallExpression(node)) {
      const source = origin(node.expression);
      if (source) {
        const chain = source.members.join('.');
        for (const rule of duplicateRules) {
          const capability = byId.get(rule.id);
          if (
            capability &&
            source.module === rule.module &&
            rule.members.some((member) => member === chain)
          ) {
            report(
              capability,
              node,
              'potential-duplicate',
              rule.signal,
              rule.caveat,
            );
          }
        }
      }
    }
    const children: ts.Node[] = [];
    node.forEachChild((child) => {
      children.push(child);
    });
    for (const child of children.reverse()) nodes.push(child);
  }
  return findings;
}

// A bounded descriptor read avoids loading arbitrarily large or growing files.
// Refuse links and special files even if a directory entry changes during a scan.
async function readLocal(
  path: string,
  limit: number,
): Promise<string | undefined> {
  await assertCanonical(path);
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat();
    await assertCanonical(path);
    const current = await lstat(path);
    if (
      !opened.isFile() ||
      current.dev !== opened.dev ||
      current.ino !== opened.ino
    ) {
      throw new Error('Source file changed during scan');
    }
    if (opened.size > limit) return undefined;
    const buffer = Buffer.alloc(Math.min(opened.size, limit) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > opened.size) return undefined;
    return new TextDecoder('utf-8', { fatal: true }).decode(
      buffer.subarray(0, length),
    );
  } finally {
    await handle.close();
  }
}

async function assertCanonical(path: string) {
  if ((await realpath(path)) !== path) {
    throw new Error('Path changed or resolves through a symlink');
  }
}

interface IgnoreScope {
  dir: string;
  patterns: Ignore;
}

function isIgnored(path: string, scopes: IgnoreScope[]): boolean {
  let ignored = false;
  for (const { dir, patterns } of scopes) {
    const result = patterns.test(dir ? path.slice(dir.length + 1) : path);
    if (result.ignored) ignored = true;
    if (result.unignored) ignored = false;
  }
  return ignored;
}

export async function reviewReuse(
  directory: string,
  capabilities: readonly Capability[],
): Promise<ReuseReview> {
  const findings: ReuseFinding[] = [];
  const diagnostics = new Map<ScanDiagnostic['code'], ScanDiagnostic>();
  let entries = 0;
  let files = 0;
  let scannedFiles = 0;

  function diagnose(code: ScanDiagnostic['code'], path?: string) {
    if (!diagnostics.has(code))
      diagnostics.set(code, path ? { code, path } : { code });
  }

  let root: string;
  try {
    const requested = resolve(directory);
    if (!directory.trim() || !(await lstat(requested)).isDirectory()) {
      throw new Error('Not a directory');
    }
    root = await realpath(requested);
  } catch {
    diagnose('unavailable-directory');
    return {
      status: 'incomplete',
      scannedFiles,
      findings,
      diagnostics: [...diagnostics.values()],
    };
  }

  let compiler: typeof ts | undefined;
  async function walk(
    dir: string,
    scopes: IgnoreScope[],
    depth: number,
  ): Promise<void> {
    const absDir = dir ? join(root, dir) : root;
    if (depth > maxDepth) {
      diagnose('depth-limit', dir);
      return;
    }
    let children: import('node:fs').Dirent[];
    try {
      await assertCanonical(absDir);
      children = [];
      for await (const entry of await opendir(absDir)) {
        entries++;
        if (entries > maxEntries) {
          diagnose('entry-limit', dir);
          return;
        }
        children.push(entry);
      }
    } catch {
      diagnose('unreadable-directory', dir);
      return;
    }
    const ignoreFile = children.find(({ name }) => name === '.gitignore');
    if (ignoreFile?.isFile()) {
      try {
        const contents = await readLocal(
          join(absDir, '.gitignore'),
          maxIgnoreBytes,
        );
        if (contents === undefined)
          throw new Error('Ignore file exceeded scan limit');
        scopes = [...scopes, { dir, patterns: ignore().add(contents) }];
      } catch {
        diagnose('unreadable-ignore', dir ? `${dir}/.gitignore` : '.gitignore');
        return;
      }
    }
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of children) {
      if (entries > maxEntries || diagnostics.has('file-limit')) break;
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (
          !skippedDirectories.has(entry.name) &&
          !isIgnored(`${path}/`, scopes)
        ) {
          await walk(path, scopes, depth + 1);
        }
        continue;
      }
      if (
        !entry.isFile() ||
        isIgnored(path, scopes) ||
        generatedName.test(entry.name)
      )
        continue;
      if (!sourceExtension.test(entry.name)) {
        if (unsupportedExtension.test(entry.name))
          diagnose('unsupported-source', path);
        continue;
      }
      if (++files > maxFiles) {
        diagnose('file-limit', path);
        break;
      }
      let contents: string | undefined;
      try {
        contents = await readLocal(join(root, path), maxFileBytes);
      } catch {
        diagnose('unreadable-source', path);
        continue;
      }
      if (contents === undefined) {
        diagnose('file-size-limit', path);
        continue;
      }
      if (generatedMarker.test(generatedHeader.exec(contents)?.[0] ?? ''))
        continue;
      try {
        compiler ??= (await import('typescript')).default;
        const results = inspectSource(compiler, path, contents, capabilities);
        if (!results) {
          diagnose('invalid-source', path);
          continue;
        }
        scannedFiles++;
        const remaining = maxFindings - findings.length;
        if (results.length > remaining) diagnose('finding-limit', path);
        findings.push(...results.slice(0, remaining));
      } catch {
        diagnose('invalid-source', path);
      }
    }
  }
  await walk('', [], 0);
  if (scannedFiles === 0 && diagnostics.size === 0)
    diagnose('no-supported-source');

  return {
    status:
      diagnostics.size > 0
        ? 'incomplete'
        : findings.length > 0
          ? 'findings'
          : 'no-match',
    scannedFiles,
    findings,
    diagnostics: [...diagnostics.values()],
  };
}
