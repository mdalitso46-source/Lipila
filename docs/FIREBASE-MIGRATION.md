# Moving Lipila's data to Firebase Firestore

Lipila keeps every read and write behind the `Store` interface in `lib/store/types.ts`.
`lib/store/firestore.ts` is a new implementation of that interface. The screens, API routes,
Stellar logic and the demo SMS sign-in are unchanged. When `FIREBASE_SERVICE_ACCOUNT` (or
`FIREBASE_PROJECT_ID`) is set, `getStore()` picks Firestore before any Postgres URL.

## Data model

One collection per Postgres table. The document id is the old primary key, so every
lookup is still a single read. Fields are camelCase, the same names the app already uses.
Timestamps stay ISO-8601 UTC strings, which sort the same way `TIMESTAMPTZ` did.

| Postgres table | Firestore collection | Document id | Notes |
| --- | --- | --- | --- |
| `users` | `users` | phone | `encryptedSecret` stays ciphertext |
| (UNIQUE `public_key`) | `user_public_keys` | Stellar public key | `{ phone }`. Written in the same batch as the user, so a duplicate key fails like the UNIQUE index did |
| `otps` | `otps` | phone | `attempts` uses an atomic increment |
| `sessions` | `sessions` | token hash | only the hash is stored |
| `claims` | `claims` | claim id | |
| `activities` | `activities` | activity id | |
| `sponsor` (single row, id 1) | `sponsor` | `1` | |
| `cashouts` | `cashouts` | cash-out id | |
| `feedback` | `feedback` | feedback id | rating 1 to 5 is checked before the write, like the old CHECK |

Behaviour kept from Postgres:

- Updates only touch the fields that are given (the old `COALESCE`), and updating a missing
  document does nothing instead of throwing.
- Inserts fail if the id already exists (`create()`), like a primary-key clash.
- Lists are filtered by phone and sorted newest first. The composite indexes for those
  queries are in `firestore.indexes.json`.

There were no SQL functions, triggers, RLS policies or edge functions. The 7-day refund of
an unclaimed payment is a Stellar claimable-balance predicate, enforced on chain, so no
Cloud Functions are needed and the Spark (free) plan is enough.

## Security rules

`firestore.rules` denies all direct client access. Only Lipila's server routes reach
Firestore, through the Admin SDK, which is the same as before: the Postgres tables had no
grants for browser roles.

## One-time setup

1. In the Firebase project, create the Firestore database (Native mode).
2. `firebase deploy --only firestore` to push `firestore.rules` and `firestore.indexes.json`.
3. Create a service-account key and set it on the host as `FIREBASE_SERVICE_ACCOUNT`.

## Copying the existing data

```bash
# 1. Export from Postgres (read-only). Works for Supabase and Netlify Database.
DATABASE_URL=... npm run db:export -- ./pg-export
# 2. Import into Firestore. Re-running overwrites the same documents.
FIREBASE_SERVICE_ACCOUNT=... npm run firestore:import -- ./pg-export
```

The import prints the row count of each table beside the document count in Firestore and
exits non-zero if anything is missing. The export files hold encrypted wallet secrets, so
they are written with mode 600 and `*-export/` is gitignored. Use the same
`WALLET_ENCRYPTION_KEY` on the new host, or the imported wallets cannot be decrypted.

## Tests

`npm run test:firestore` starts the Firestore emulator and runs `tests/firestore.test.ts`
against it (needs Java 11+). `npm test` skips that file when no emulator is running.
