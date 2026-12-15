import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Capability } from './catalog-data.js';
import { reviewReuse } from './review-reuse.js';

function capability(id: string, binding: Capability['binding']): Capability {
  return {
    id,
    title: id,
    aliases: [id],
    effects: [],
    binding,
    example: { id, url: 'https://example.com' },
  };
}

const capabilities = [
  capability('spreadsheet.read-xlsx', {
    packageName: '@happyvertical/spreadsheets',
    importPath: '@happyvertical/spreadsheets',
    symbol: 'getSpreadsheets',
  }),
  capability('email.send', {
    packageName: '@happyvertical/email',
    importPath: '@happyvertical/email',
    symbol: 'getEmailClient',
  }),
  capability('payment.stripe-checkout', {
    packageName: '@happyvertical/payments',
    importPath: '@happyvertical/payments/stripe',
    symbol: 'StripeAdapter',
  }),
];

const roots: string[] = [];

async function fixture(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'sdk-reuse-'));
  roots.push(root);
  for (const [path, contents] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

describe('reviewReuse', () => {
  it('reports source locations for direct and aliased public bindings', async () => {
    const root = await fixture({
      'z.ts':
        "import { getSpreadsheets as sheets } from '@happyvertical/spreadsheets';",
      'src/a.ts': [
        "import * as pay from '@happyvertical/payments/stripe';",
        'const option = new pay.StripeAdapter();',
      ].join('\n'),
      'src/b.cjs':
        "const { getEmailClient: mail } = require('@happyvertical/email');",
    });
    const result = await reviewReuse(root, capabilities);
    expect(result).toMatchObject({
      status: 'findings',
      scannedFiles: 3,
      diagnostics: [],
    });
    expect(
      result.findings.map(({ kind, capabilityId, path, line }) => [
        kind,
        capabilityId,
        path,
        line,
      ]),
    ).toEqual([
      ['sdk-import', 'payment.stripe-checkout', 'src/a.ts', 2],
      ['sdk-import', 'email.send', 'src/b.cjs', 1],
      ['sdk-import', 'spreadsheet.read-xlsx', 'z.ts', 1],
    ]);
    expect(result.findings[0].binding.importPath).toBe(
      '@happyvertical/payments/stripe',
    );
    expect(await reviewReuse(root, capabilities)).toEqual(result);
  });

  it('reports catalog-backed potential duplicates without copying source literals', async () => {
    const root = await fixture({
      'a.ts': [
        "import { readFile as readWorkbook } from 'xlsx';",
        "readWorkbook('private-workbook.xlsx');",
      ].join('\n'),
      'b.mjs': [
        "import mailer from 'nodemailer';",
        'const transport = mailer.createTransport({});',
        "await transport.sendMail({ to: 'someone@example.test' });",
      ].join('\n'),
      'c.ts': [
        "import Stripe from 'stripe';",
        "const stripe = new Stripe('PRIVATE_TOKEN');",
        'await stripe.checkout.sessions.create({});',
      ].join('\n'),
      'd.ts': [
        "import { Workbook } from 'exceljs';",
        'const workbook = new Workbook();',
        'await workbook.xlsx.readFile(filename);',
      ].join('\n'),
    });
    const result = await reviewReuse(root, capabilities);
    expect(result).toMatchObject({
      status: 'findings',
      scannedFiles: 4,
      diagnostics: [],
    });
    expect(
      result.findings.map(({ kind, capabilityId, line }) => [
        kind,
        capabilityId,
        line,
      ]),
    ).toEqual([
      ['potential-duplicate', 'spreadsheet.read-xlsx', 2],
      ['potential-duplicate', 'email.send', 3],
      ['potential-duplicate', 'payment.stripe-checkout', 3],
      ['potential-duplicate', 'spreadsheet.read-xlsx', 3],
    ]);
    expect(result.findings.every(({ caveat }) => caveat.length > 0)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(
      /PRIVATE_TOKEN|someone@|private-workbook/,
    );
    expect(await reviewReuse(root, capabilities.slice(0, 1))).toMatchObject({
      status: 'findings',
      findings: Array(2).fill(
        expect.objectContaining({ capabilityId: 'spreadsheet.read-xlsx' }),
      ),
    });
  });

  it('avoids comments, unrelated and type-only imports, and shadowed or unrelated methods', async () => {
    const root = await fixture({
      'main.ts': [
        "import type { getEmailClient } from '@happyvertical/email';",
        "import { type getSpreadsheets } from '@happyvertical/spreadsheets';",
        "import { getSpreadsheets as other } from '@other/spreadsheets';",
        "import Stripe from 'stripe';",
        "import * as sheets from 'xlsx';",
        "import mailer from 'nodemailer';",
        "// import { StripeAdapter } from '@happyvertical/payments/stripe';",
        'const note = "someTransport.sendMail({})";',
        'const stripe = new Stripe(secret);',
        'stripe.billingPortal.sessions.create({});',
        'sheets.writeFile(workbook, path);',
        'mailer.createTransport({}).verify();',
        'function send(sheets, stripe, mailer) {',
        '  sheets.readFile(path);',
        '  stripe.checkout.sessions.create({});',
        '  mailer.createTransport({}).sendMail({});',
        '}',
      ].join('\n'),
    });
    expect(await reviewReuse(root, capabilities)).toEqual({
      status: 'no-match',
      scannedFiles: 1,
      findings: [],
      diagnostics: [],
    });
  });

  it('skips nested ignore rules, generated output, local links, and linked roots', async () => {
    const duplicate = "import { read } from 'xlsx';\nread(buffer);";
    const root = await fixture({
      '.gitignore': 'ignored/\n*.scratch.ts\n',
      'ignored/match.ts': duplicate,
      'dist/match.ts': duplicate,
      'node_modules/match.ts': duplicate,
      'src/.gitignore': 'local.ts\n!allowed.scratch.ts',
      'src/root.scratch.ts': duplicate,
      'src/local.ts': duplicate,
      'src/allowed.scratch.ts': duplicate,
      'src/service.generated.ts': duplicate,
      'src/build.d.mts': duplicate,
      'src/header.ts': `// @generated by fixture\n${duplicate}`,
    });
    const outside = await fixture({ 'elsewhere.ts': duplicate });
    await symlink(outside, join(root, 'linked-dir'), 'dir');
    await symlink(
      join(outside, 'elsewhere.ts'),
      join(root, 'linked.ts'),
      'file',
    );
    expect(await reviewReuse(root, capabilities)).toMatchObject({
      status: 'findings',
      scannedFiles: 1,
      findings: [expect.objectContaining({ path: 'src/allowed.scratch.ts' })],
      diagnostics: [],
    });
    expect(
      await reviewReuse(join(root, 'linked-dir'), capabilities),
    ).toMatchObject({
      status: 'incomplete',
      diagnostics: [{ code: 'unavailable-directory' }],
    });
  });

  it('reports incomplete scans with findings and coverage diagnostics', async () => {
    const root = await fixture({
      'a.ts': "import { getEmailClient } from '@happyvertical/email';",
      'b.vue': '<script>unsupported source</script>',
      'c.ts': 'const =',
      'd.js': ' '.repeat(256 * 1024 + 1),
    });
    expect(await reviewReuse(root, capabilities)).toMatchObject({
      status: 'incomplete',
      scannedFiles: 1,
      diagnostics: [
        { code: 'unsupported-source', path: 'b.vue' },
        { code: 'invalid-source', path: 'c.ts' },
        { code: 'file-size-limit', path: 'd.js' },
      ],
      findings: [expect.objectContaining({ capabilityId: 'email.send' })],
    });
    const empty = await fixture({ 'README.md': '# No source' });
    expect(await reviewReuse(empty, capabilities)).toMatchObject({
      status: 'incomplete',
      scannedFiles: 0,
      diagnostics: [{ code: 'no-supported-source' }],
    });
  });
});
