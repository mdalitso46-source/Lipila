/**
 * Copies a Lipila Postgres export (Supabase or Netlify Database) into Firestore.
 *
 *   FIREBASE_SERVICE_ACCOUNT=... npx tsx scripts/import-to-firestore.ts <export-dir>
 *
 * <export-dir> holds one JSON array per table, named after the table:
 * users.json, otps.json, sessions.json, claims.json, activities.json,
 * sponsor.json, cashouts.json, feedback.json. Rows use the Postgres column
 * names (snake_case). Missing files count as empty tables.
 *
 * Writes use the old primary keys as document ids, so running it twice
 * overwrites the same documents instead of duplicating them. It finishes by
 * counting every collection and exits non-zero if a count does not match.
 * Secrets stay encrypted exactly as they were in Postgres; nothing is printed.
 */
import { readFile } from "fs/promises";
import path from "path";
import type { DocumentData } from "firebase-admin/firestore";
import { COLLECTIONS, SPONSOR_DOC, openFirestore } from "../lib/store/firestore";

type Row = Record<string, unknown>;

function iso(value: unknown): string {
  return new Date(String(value)).toISOString();
}

function orNull(value: unknown): unknown {
  return value === undefined ? null : value;
}

const tables: Record<string, { collection: string; id: (row: Row) => string; map: (row: Row) => DocumentData }> = {
  users: {
    collection: COLLECTIONS.users,
    id: (row) => String(row.phone),
    map: (row) => ({
      phone: row.phone,
      publicKey: row.public_key,
      encryptedSecret: row.encrypted_secret,
      status: row.status,
      createdAt: iso(row.created_at),
    }),
  },
  otps: {
    collection: COLLECTIONS.otps,
    id: (row) => String(row.phone),
    map: (row) => ({
      phone: row.phone,
      codeHash: row.code_hash,
      expiresAt: iso(row.expires_at),
      attempts: Number(row.attempts ?? 0),
    }),
  },
  sessions: {
    collection: COLLECTIONS.sessions,
    id: (row) => String(row.token_hash),
    map: (row) => ({ tokenHash: row.token_hash, phone: row.phone, expiresAt: iso(row.expires_at) }),
  },
  claims: {
    collection: COLLECTIONS.claims,
    id: (row) => String(row.id),
    map: (row) => ({
      id: row.id,
      senderPhone: row.sender_phone,
      recipientPhone: row.recipient_phone,
      asset: row.asset,
      amount: row.amount,
      balanceId: orNull(row.balance_id),
      recipientPublicKey: row.recipient_public_key,
      encryptedRecipientSecret: row.encrypted_recipient_secret,
      status: row.status,
      txHash: orNull(row.tx_hash),
      claimTxHash: orNull(row.claim_tx_hash),
      createdAt: iso(row.created_at),
      expiresAt: iso(row.expires_at),
    }),
  },
  activities: {
    collection: COLLECTIONS.activities,
    id: (row) => String(row.id),
    map: (row) => ({
      id: row.id,
      ownerPhone: row.owner_phone,
      kind: row.kind,
      title: row.title,
      asset: row.asset,
      amount: row.amount,
      direction: row.direction,
      counterparty: orNull(row.counterparty),
      txHash: orNull(row.tx_hash),
      claimId: orNull(row.claim_id),
      createdAt: iso(row.created_at),
    }),
  },
  sponsor: {
    collection: COLLECTIONS.sponsor,
    id: () => SPONSOR_DOC,
    map: (row) => ({ publicKey: row.public_key, encryptedSecret: row.encrypted_secret }),
  },
  cashouts: {
    collection: COLLECTIONS.cashouts,
    id: (row) => String(row.id),
    map: (row) => ({
      id: row.id,
      phone: row.phone,
      asset: row.asset,
      amount: row.amount,
      provider: row.provider,
      anchorTxId: orNull(row.anchor_tx_id),
      status: row.status,
      interactiveUrl: orNull(row.interactive_url),
      stellarTxHash: orNull(row.stellar_tx_hash),
      detail: orNull(row.detail),
      createdAt: iso(row.created_at),
    }),
  },
  feedback: {
    collection: COLLECTIONS.feedback,
    id: (row) => String(row.id),
    map: (row) => ({
      id: row.id,
      phone: row.phone,
      rating: Number(row.rating),
      area: row.area,
      message: row.message,
      createdAt: iso(row.created_at),
    }),
  },
};

async function readRows(dir: string, table: string): Promise<Row[]> {
  try {
    const parsed = JSON.parse(await readFile(path.join(dir, `${table}.json`), "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function main() {
  const dir = process.argv[2];
  if (!dir) throw new Error("Usage: tsx scripts/import-to-firestore.ts <export-dir>");
  const db = openFirestore();
  const expected: Record<string, number> = {};

  for (const [table, spec] of Object.entries(tables)) {
    const rows = await readRows(dir, table);
    expected[spec.collection] = rows.length;
    for (let start = 0; start < rows.length; start += 400) {
      const batch = db.batch();
      for (const row of rows.slice(start, start + 400)) {
        batch.set(db.collection(spec.collection).doc(spec.id(row)), spec.map(row));
        if (table === "users") {
          // Keeps public_key UNIQUE, the same index the app writes on sign-up.
          batch.set(db.collection(COLLECTIONS.userKeys).doc(String(row.public_key)), { phone: row.phone });
        }
      }
      await batch.commit();
    }
  }
  expected[COLLECTIONS.userKeys] = expected[COLLECTIONS.users];

  let ok = true;
  const report: Record<string, { expected: number; firestore: number }> = {};
  for (const [collection, count] of Object.entries(expected)) {
    const actual = (await db.collection(collection).count().get()).data().count;
    report[collection] = { expected: count, firestore: actual };
    if (actual < count) ok = false;
  }
  console.table(report);
  if (!ok) {
    console.error("Some collections have fewer documents than the export.");
    process.exit(1);
  }
  console.log("Import finished. Every collection has at least the exported rows.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
