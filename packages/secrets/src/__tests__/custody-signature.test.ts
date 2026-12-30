import { createPrivateKey, createPublicKey } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DatabaseInterface, getDatabase } from '@happyvertical/sql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseCustodyLedger } from '../adapters/custody-database.js';
import {
  CredentialCustody,
  type CredentialReceiptAttestor,
  type CustodyEvent,
  type CustodyLedger,
  type CustodyReceipt,
  Ed25519CustodyReceiptAttestor,
  InMemoryCustodyLedger,
  redactCredentialText,
  SecretMaterial,
  type SecretSinkRecord,
  verifyCustodyReceiptAttestation,
} from '../shared/custody.js';

// Ed25519 signatures are deterministic, so a fixed key, clock and set of IDs
// make every signature below reproducible. No test depends on a random draw.
const ids = vi.hoisted(() => ({ next: 1 }));
vi.mock('node:crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:crypto')>()),
  randomUUID: () =>
    `00000000-0000-4000-8000-${String(ids.next++).padStart(12, '0')}`,
}));

const NOW = '2026-10-24T00:00:00.000Z';
const SECRET = ['synthetic', 'custody', 'value'].join('-');
const ATTRIBUTION = { actor: 'operator', runtime: 'node', session: 'test' };
const PKCS8_ED25519_PREFIX = '302e020100300506032b657004220420';
const PRIVATE_KEY = createPrivateKey({
  key: Buffer.concat([
    Buffer.from(PKCS8_ED25519_PREFIX, 'hex'),
    Buffer.alloc(32, 7),
  ]),
  format: 'der',
  type: 'pkcs8',
});
const PUBLIC_KEY = createPublicKey(PRIVATE_KEY);
const ATTESTOR = new Ed25519CustodyReceiptAttestor({
  privateKey: PRIVATE_KEY,
  keyId: 'key-1',
});
// Found by searching subjects offline until the signature contained a token
// shape. If the attested payload format changes, search again.
const ISSUE_SUBJECT = 'subject-27833';
const ROTATE_SUBJECT = 'subject-20205';
// Canonical base64url for 64 bytes, and shaped like a prefixed token.
const TOKEN_SHAPED = ['s', 'k', '_', 'A'.repeat(83)].join('');

function stubAttestor(signature: string): CredentialReceiptAttestor {
  return { name: 'stub', keyId: 'key-1', attest: async () => signature };
}

function expectTokenShaped(signature: string): void {
  expect(Buffer.from(signature, 'base64url')).toHaveLength(64);
  expect(Buffer.from(signature, 'base64url').toString('base64url')).toBe(
    signature,
  );
  expect(redactCredentialText(signature)).not.toBe(signature);
}

function harness(
  ledger: CustodyLedger,
  attestor: CredentialReceiptAttestor = ATTESTOR,
  secret = SECRET,
) {
  const revoked: string[] = [];
  const stored = new Map<string, string>();
  let next = 1;
  const remove = async (reference: string) => {
    stored.delete(reference);
  };
  const custody = new CredentialCustody({
    ledger,
    attestor,
    now: () => new Date(NOW),
    issuer: {
      name: 'issuer',
      issue: async () => ({
        credentialId: `credential-${next++}`,
        secret: SecretMaterial.fromString(secret),
        issuedAt: NOW,
      }),
      revoke: async (credentialId) => {
        revoked.push(credentialId);
      },
    },
    verifier: { name: 'verifier', verify: async () => ({ verified: true }) },
    sink: {
      name: 'sink',
      store: async ({ credentialId, secret: material }) => {
        await material.use((value) => {
          stored.set(credentialId, value);
        });
        return {
          sinkName: 'sink',
          reference: credentialId,
          version: '1',
          storedAt: NOW,
        };
      },
      retrieve: async (record: SecretSinkRecord) =>
        SecretMaterial.fromString(stored.get(record.reference) ?? ''),
      remove: (record) => remove(record.reference),
      removeByCredentialId: remove,
      inventory: async () => [],
    },
    finalizer: {
      name: 'finalizer',
      prepare: async () => ({ prepared: true }),
      commit: async () => {},
      abort: async () => {},
      status: async () => 'committed',
    },
  });
  return { custody, revoked, stored };
}

async function issue(custody: CredentialCustody) {
  ids.next = 100;
  return custody.issue({
    mode: 'durable',
    subject: ISSUE_SUBJECT,
    attribution: ATTRIBUTION,
  });
}

async function rotate(custody: CredentialCustody, receiptId: string) {
  ids.next = 200;
  return custody.rotate(receiptId, {
    subject: ROTATE_SUBJECT,
    attribution: ATTRIBUTION,
  });
}

async function verifies(receipt: CustodyReceipt): Promise<boolean> {
  const material = SecretMaterial.fromString(SECRET);
  try {
    return await verifyCustodyReceiptAttestation(receipt, material, PUBLIC_KEY);
  } finally {
    material.destroy();
  }
}

const directories: string[] = [];
const databases: DatabaseInterface[] = [];
async function openLedger(path: string): Promise<DatabaseCustodyLedger> {
  const db = await getDatabase({
    type: 'sqlite',
    url: path,
    cache: false,
    secureFile: { driver: 'node:sqlite', custody: 'trusted-parent' },
  });
  databases.push(db);
  const ledger = new DatabaseCustodyLedger({ db });
  await ledger.initialize();
  return ledger;
}
function databasePath(): string {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'sdk-custody-'));
  chmodSync(directory, 0o700);
  directories.push(directory);
  return join(directory, 'ledger.sqlite');
}

beforeEach(() => {
  ids.next = 1;
});
afterEach(() => {
  for (const db of databases.splice(0)) db.client.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('token-shaped attestation signatures', () => {
  it('issues and rotates with real signatures that verify', async () => {
    const { custody } = harness(new InMemoryCustodyLedger());
    const first = await issue(custody);
    expectTokenShaped(first.receipt.attestation.signature);
    await expect(verifies(first.receipt)).resolves.toBe(true);

    const second = await rotate(custody, first.receipt.receiptId);
    expectTokenShaped(second.receipt.attestation.signature);
    expect(second.receipt.replacesReceiptId).toBe(first.receipt.receiptId);
    await expect(verifies(second.receipt)).resolves.toBe(true);
  });

  it('survives storage, reopening and verification in the database ledger', async () => {
    const path = databasePath();
    const { custody } = harness(await openLedger(path));
    const first = await issue(custody);
    const second = await rotate(custody, first.receipt.receiptId);

    const reopened = await openLedger(path);
    const receipts = await reopened.listReceipts();
    expect(receipts).toEqual([first.receipt, second.receipt]);
    for (const receipt of receipts) {
      expectTokenShaped(receipt.attestation.signature);
      await expect(verifies(receipt)).resolves.toBe(true);
    }
    // Recovery events embed a whole receipt, signature included.
    const retirement = (await reopened.listEvents()).find(
      (event) => event.type === 'retirement-pending',
    );
    expect(retirement?.recoveryReceipt).toEqual(first.receipt);
  });

  it('accepts any canonical signature from a remote attestor', async () => {
    expectTokenShaped(TOKEN_SHAPED);
    const { custody } = harness(
      new InMemoryCustodyLedger(),
      stubAttestor(TOKEN_SHAPED),
    );
    const lease = await issue(custody);
    expect(lease.receipt.attestation.signature).toBe(TOKEN_SHAPED);
  });

  it('accepts a signature that contains a very short secret by chance', async () => {
    const { custody } = harness(
      new InMemoryCustodyLedger(),
      stubAttestor(TOKEN_SHAPED),
      'A'.repeat(7),
    );
    await expect(issue(custody)).resolves.toBeDefined();
  });
});

describe('invalid attestation signatures', () => {
  it.each([
    ['the whole secret', 'B'.repeat(85).concat('A')],
    ['a secret embedded in the signature', 'x'.repeat(8)],
  ])('rejects an attestor that echoes %s', async (_label, secret) => {
    const ledger = new InMemoryCustodyLedger();
    const signature = secret.padEnd(86, 'A');
    const { custody, revoked, stored } = harness(
      ledger,
      stubAttestor(signature),
      secret,
    );
    await expect(issue(custody)).rejects.toMatchObject({
      code: 'INVALID_CUSTODY_ATTESTATION',
    });
    expect(revoked).toEqual(['credential-1']);
    expect(stored.size).toBe(0);
    expect(await ledger.listReceipts()).toEqual([]);
    expect(await ledger.listEvents()).toEqual([]);
  });

  it('rolls back only the replacement when rotation is rejected', async () => {
    const ledger = new InMemoryCustodyLedger();
    let signature = TOKEN_SHAPED.replace('_', 'A');
    const { custody, revoked, stored } = harness(ledger, {
      name: 'stub',
      keyId: 'key-1',
      attest: async () => signature,
    });
    const first = await issue(custody);
    signature = 'not-a-signature';
    await expect(
      rotate(custody, first.receipt.receiptId),
    ).rejects.toMatchObject({ code: 'INVALID_CUSTODY_ATTESTATION' });
    expect(revoked).toEqual(['credential-2']);
    expect([...stored.keys()]).toEqual(['credential-1']);
    expect(await ledger.listReceipts()).toEqual([first.receipt]);
    expect((await ledger.listEvents()).map((event) => event.type)).toEqual([
      'finalization-pending',
      'issued',
    ]);
  });

  it('still rejects malformed signatures and token-shaped text in the ledger', async () => {
    const ledger = await openLedger(databasePath());
    const { receipt } = await issue(
      harness(
        new InMemoryCustodyLedger(),
        stubAttestor(TOKEN_SHAPED.replace('_', 'A')),
      ).custody,
    );
    const pending: CustodyEvent = {
      eventId: 'pending-1',
      type: 'finalization-pending',
      receiptId: receipt.receiptId,
      occurredAt: NOW,
    };
    const { attestation } = receipt;
    for (const invalid of [
      { signature: [attestation.signature] as unknown as string },
      { signature: `${attestation.signature}A` },
      { signature: `${attestation.signature.slice(0, -1)}B` },
      { keyId: TOKEN_SHAPED },
    ])
      await expect(
        ledger.recordIssuance(
          { ...receipt, attestation: { ...attestation, ...invalid } },
          pending,
        ),
      ).rejects.toMatchObject({ code: 'INVALID_CUSTODY_LEDGER_STATE' });
    await expect(
      ledger.recordIssuance(receipt, pending),
    ).resolves.toBeUndefined();
  });
});
