import { cert, getApp, getApps, initializeApp, type App, type ServiceAccount } from "firebase-admin/app";
import { FieldValue, getFirestore, type DocumentData, type Firestore } from "firebase-admin/firestore";
import type {
  Activity,
  Cashout,
  Claim,
  ClaimStatus,
  Feedback,
  Otp,
  Session,
  Sponsor,
  Store,
  User,
} from "./types";

/**
 * Firestore collections. Each mirrors one Postgres table from netlify/database/migrations.
 * Document ids are the old primary keys, so lookups stay one read.
 * Timestamps stay ISO-8601 UTC strings, which sort the same way as TIMESTAMPTZ.
 */
export const COLLECTIONS = {
  users: "users",
  userKeys: "user_public_keys",
  otps: "otps",
  sessions: "sessions",
  claims: "claims",
  activities: "activities",
  sponsor: "sponsor",
  cashouts: "cashouts",
  feedback: "feedback",
} as const;

/** The sponsor table only ever had one row (id = 1). */
export const SPONSOR_DOC = "1";

const APP_NAME = "lipila";

/** Reads FIREBASE_SERVICE_ACCOUNT, FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY,
 * FIRESTORE_DATABASE_ID and FIRESTORE_EMULATOR_HOST. */
type FirebaseEnv = Record<string, string | undefined>;

function parseServiceAccount(raw: string): ServiceAccount & { project_id?: string } {
  const text = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
  return JSON.parse(text);
}

function credentials(env: FirebaseEnv): { projectId?: string; credential?: ReturnType<typeof cert> } {
  const raw = env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (raw) {
    const account = parseServiceAccount(raw);
    return { projectId: account.project_id ?? account.projectId, credential: cert(account) };
  }
  const projectId = env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (projectId && clientEmail && privateKey) {
    return { projectId, credential: cert({ projectId, clientEmail, privateKey }) };
  }
  // Emulator, or Google default credentials on the host.
  if (projectId) return { projectId };
  throw new Error("Set FIREBASE_SERVICE_ACCOUNT, or FIREBASE_PROJECT_ID with FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY.");
}

export function openFirestore(env: FirebaseEnv = process.env): Firestore {
  let app: App;
  if (getApps().some((item) => item.name === APP_NAME)) {
    app = getApp(APP_NAME);
  } else {
    app = initializeApp(credentials(env), APP_NAME);
  }
  const databaseId = env.FIRESTORE_DATABASE_ID?.trim();
  const db = databaseId ? getFirestore(app, databaseId) : getFirestore(app);
  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // settings() can only run once per instance; a reused app already has it.
  }
  return db;
}

function isNotFound(error: unknown): boolean {
  return (error as { code?: number | string }).code === 5 || (error as { code?: string }).code === "not-found";
}

function isAlreadyExists(error: unknown): boolean {
  return (error as { code?: number | string }).code === 6 || (error as { code?: string }).code === "already-exists";
}

/** UPDATE ... WHERE id = $1 touches nothing when the row is missing. Firestore update() throws, so ignore that. */
async function updateIfExists(ref: FirebaseFirestore.DocumentReference, patch: DocumentData): Promise<void> {
  if (Object.keys(patch).length === 0) return;
  try {
    await ref.update(patch);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** Mirrors COALESCE($n, column): null or undefined leaves the field as it is. */
function present<T extends object>(patch: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== null && value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

function nullable<T>(value: T | null | undefined): T | null {
  return value === undefined ? null : value;
}

function toUser(data: DocumentData): User {
  return {
    phone: data.phone,
    publicKey: data.publicKey,
    encryptedSecret: data.encryptedSecret,
    status: data.status,
    createdAt: data.createdAt,
  };
}

function toClaim(data: DocumentData): Claim {
  return {
    id: data.id,
    senderPhone: data.senderPhone,
    recipientPhone: data.recipientPhone,
    asset: data.asset,
    amount: data.amount,
    balanceId: nullable(data.balanceId),
    recipientPublicKey: data.recipientPublicKey,
    encryptedRecipientSecret: data.encryptedRecipientSecret,
    status: data.status,
    txHash: nullable(data.txHash),
    claimTxHash: nullable(data.claimTxHash),
    createdAt: data.createdAt,
    expiresAt: data.expiresAt,
  };
}

function toActivity(data: DocumentData): Activity {
  return {
    id: data.id,
    ownerPhone: data.ownerPhone,
    kind: data.kind,
    title: data.title,
    asset: data.asset,
    amount: data.amount,
    direction: data.direction,
    counterparty: nullable(data.counterparty),
    txHash: nullable(data.txHash),
    claimId: nullable(data.claimId),
    createdAt: data.createdAt,
  };
}

function toCashout(data: DocumentData): Cashout {
  return {
    id: data.id,
    phone: data.phone,
    asset: data.asset,
    amount: data.amount,
    provider: data.provider,
    anchorTxId: nullable(data.anchorTxId),
    status: data.status,
    interactiveUrl: nullable(data.interactiveUrl),
    stellarTxHash: nullable(data.stellarTxHash),
    detail: nullable(data.detail),
    createdAt: data.createdAt,
  };
}

function toFeedback(data: DocumentData): Feedback {
  return {
    id: data.id,
    phone: data.phone,
    rating: data.rating,
    area: data.area,
    message: data.message,
    createdAt: data.createdAt,
  };
}

export class FirestoreStore implements Store {
  constructor(private db: Firestore) {}

  static connect(env: FirebaseEnv = process.env): FirestoreStore {
    return new FirestoreStore(openFirestore(env));
  }

  private col(name: keyof typeof COLLECTIONS) {
    return this.db.collection(COLLECTIONS[name]);
  }

  async getUser(phone: string): Promise<User | null> {
    const snap = await this.col("users").doc(phone).get();
    return snap.exists ? toUser(snap.data()!) : null;
  }

  async insertUser(user: User): Promise<User> {
    // phone is the primary key and public_key is UNIQUE, as in Postgres. create() fails if either exists.
    const batch = this.db.batch();
    batch.create(this.col("users").doc(user.phone), {
      phone: user.phone,
      publicKey: user.publicKey,
      encryptedSecret: user.encryptedSecret,
      status: user.status,
      createdAt: user.createdAt,
    });
    batch.create(this.col("userKeys").doc(user.publicKey), { phone: user.phone });
    try {
      await batch.commit();
    } catch (error) {
      if (isAlreadyExists(error)) throw new Error("That phone number is already registered.");
      throw error;
    }
    return user;
  }

  async updateUser(phone: string, patch: Partial<Pick<User, "status">>): Promise<void> {
    if (!patch.status) return;
    await updateIfExists(this.col("users").doc(phone), { status: patch.status });
  }

  async saveOtp(otp: Otp): Promise<void> {
    await this.col("otps").doc(otp.phone).set({
      phone: otp.phone,
      codeHash: otp.codeHash,
      expiresAt: otp.expiresAt,
      attempts: otp.attempts,
    });
  }

  async getOtp(phone: string): Promise<Otp | null> {
    const snap = await this.col("otps").doc(phone).get();
    if (!snap.exists) return null;
    const data = snap.data()!;
    return { phone: data.phone, codeHash: data.codeHash, expiresAt: data.expiresAt, attempts: data.attempts };
  }

  async incrementOtpAttempts(phone: string): Promise<void> {
    await updateIfExists(this.col("otps").doc(phone), { attempts: FieldValue.increment(1) });
  }

  async deleteOtp(phone: string): Promise<void> {
    await this.col("otps").doc(phone).delete();
  }

  async saveSession(session: Session): Promise<void> {
    await this.col("sessions").doc(session.tokenHash).set({
      tokenHash: session.tokenHash,
      phone: session.phone,
      expiresAt: session.expiresAt,
    });
  }

  async getSession(tokenHash: string): Promise<Session | null> {
    const snap = await this.col("sessions").doc(tokenHash).get();
    if (!snap.exists) return null;
    const data = snap.data()!;
    return { tokenHash: data.tokenHash, phone: data.phone, expiresAt: data.expiresAt };
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.col("sessions").doc(tokenHash).delete();
  }

  async insertClaim(claim: Claim): Promise<Claim> {
    await this.col("claims").doc(claim.id).create({
      id: claim.id,
      senderPhone: claim.senderPhone,
      recipientPhone: claim.recipientPhone,
      asset: claim.asset,
      amount: claim.amount,
      balanceId: claim.balanceId,
      recipientPublicKey: claim.recipientPublicKey,
      encryptedRecipientSecret: claim.encryptedRecipientSecret,
      status: claim.status,
      txHash: claim.txHash,
      claimTxHash: claim.claimTxHash,
      createdAt: claim.createdAt,
      expiresAt: claim.expiresAt,
    });
    return claim;
  }

  async getClaim(id: string): Promise<Claim | null> {
    const snap = await this.col("claims").doc(id).get();
    return snap.exists ? toClaim(snap.data()!) : null;
  }

  async updateClaim(
    id: string,
    patch: Partial<Pick<Claim, "status" | "balanceId" | "txHash" | "claimTxHash">>,
  ): Promise<void> {
    await updateIfExists(
      this.col("claims").doc(id),
      present({
        status: patch.status,
        balanceId: patch.balanceId,
        txHash: patch.txHash,
        claimTxHash: patch.claimTxHash,
      }),
    );
  }

  async listClaimsByRecipient(phone: string, status?: ClaimStatus): Promise<Claim[]> {
    let query = this.col("claims").where("recipientPhone", "==", phone);
    if (status) query = query.where("status", "==", status);
    const snap = await query.orderBy("createdAt", "desc").get();
    return snap.docs.map((doc) => toClaim(doc.data()));
  }

  async listClaimsBySender(phone: string): Promise<Claim[]> {
    const snap = await this.col("claims").where("senderPhone", "==", phone).orderBy("createdAt", "desc").get();
    return snap.docs.map((doc) => toClaim(doc.data()));
  }

  async addActivity(activity: Activity): Promise<void> {
    await this.col("activities").doc(activity.id).create({
      id: activity.id,
      ownerPhone: activity.ownerPhone,
      kind: activity.kind,
      title: activity.title,
      asset: activity.asset,
      amount: activity.amount,
      direction: activity.direction,
      counterparty: activity.counterparty,
      txHash: activity.txHash,
      claimId: activity.claimId,
      createdAt: activity.createdAt,
    });
  }

  async listActivity(phone: string, limit = 30): Promise<Activity[]> {
    const snap = await this.col("activities")
      .where("ownerPhone", "==", phone)
      .orderBy("createdAt", "desc")
      .limit(limit)
      .get();
    return snap.docs.map((doc) => toActivity(doc.data()));
  }

  async getSponsor(): Promise<Sponsor | null> {
    const snap = await this.col("sponsor").doc(SPONSOR_DOC).get();
    if (!snap.exists) return null;
    const data = snap.data()!;
    return { publicKey: data.publicKey, encryptedSecret: data.encryptedSecret };
  }

  async saveSponsor(sponsor: Sponsor): Promise<void> {
    await this.col("sponsor").doc(SPONSOR_DOC).set({
      publicKey: sponsor.publicKey,
      encryptedSecret: sponsor.encryptedSecret,
    });
  }

  async insertCashout(cashout: Cashout): Promise<Cashout> {
    await this.col("cashouts").doc(cashout.id).create({
      id: cashout.id,
      phone: cashout.phone,
      asset: cashout.asset,
      amount: cashout.amount,
      provider: cashout.provider,
      anchorTxId: cashout.anchorTxId,
      status: cashout.status,
      interactiveUrl: cashout.interactiveUrl,
      stellarTxHash: cashout.stellarTxHash,
      detail: cashout.detail,
      createdAt: cashout.createdAt,
    });
    return cashout;
  }

  async getCashout(id: string): Promise<Cashout | null> {
    const snap = await this.col("cashouts").doc(id).get();
    return snap.exists ? toCashout(snap.data()!) : null;
  }

  async updateCashout(
    id: string,
    patch: Partial<Pick<Cashout, "anchorTxId" | "status" | "interactiveUrl" | "stellarTxHash" | "detail">>,
  ): Promise<void> {
    await updateIfExists(
      this.col("cashouts").doc(id),
      present({
        anchorTxId: patch.anchorTxId,
        status: patch.status,
        interactiveUrl: patch.interactiveUrl,
        stellarTxHash: patch.stellarTxHash,
        detail: patch.detail,
      }),
    );
  }

  async listCashouts(phone: string): Promise<Cashout[]> {
    const snap = await this.col("cashouts").where("phone", "==", phone).orderBy("createdAt", "desc").get();
    return snap.docs.map((doc) => toCashout(doc.data()));
  }

  async insertFeedback(note: Feedback): Promise<Feedback> {
    // Same rule as CHECK (rating BETWEEN 1 AND 5).
    if (!Number.isInteger(note.rating) || note.rating < 1 || note.rating > 5) {
      throw new Error("Rating must be a whole number from 1 to 5.");
    }
    await this.col("feedback").doc(note.id).create({
      id: note.id,
      phone: note.phone,
      rating: note.rating,
      area: note.area,
      message: note.message,
      createdAt: note.createdAt,
    });
    return note;
  }

  async listFeedback(phone: string): Promise<Feedback[]> {
    const snap = await this.col("feedback").where("phone", "==", phone).orderBy("createdAt", "desc").get();
    return snap.docs.map((doc) => toFeedback(doc.data()));
  }
}
