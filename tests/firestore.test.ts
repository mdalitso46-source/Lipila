import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Firestore } from "firebase-admin/firestore";

// Runs against the Firestore emulator only: `npm run test:firestore`.
// Without FIRESTORE_EMULATOR_HOST the suite is skipped, so `npm test` needs no Firebase account.
const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const PROJECT = process.env.FIREBASE_PROJECT_ID || "demo-lipila";

describe.skipIf(!emulator)("Firestore store (emulator)", () => {
  let db: Firestore;
  let store: import("../lib/store/firestore").FirestoreStore;

  beforeAll(async () => {
    const mod = await import("../lib/store/firestore");
    db = mod.openFirestore({ FIREBASE_PROJECT_ID: PROJECT, FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST });
    store = new mod.FirestoreStore(db);
  });

  beforeEach(async () => {
    await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, {
      method: "DELETE",
    });
  });

  it("creates a user once per phone and per public key", async () => {
    const user = {
      phone: "+260971111111",
      publicKey: "GAAA",
      encryptedSecret: "enc",
      status: "pending" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await store.insertUser(user);
    expect(await store.getUser(user.phone)).toEqual(user);
    await expect(store.insertUser(user)).rejects.toThrow();
    await expect(store.insertUser({ ...user, phone: "+260972222222" })).rejects.toThrow();
    await store.updateUser(user.phone, { status: "active" });
    expect((await store.getUser(user.phone))?.status).toBe("active");
    await store.updateUser("+260979999999", { status: "active" });
    expect(await store.getUser("+260979999999")).toBeNull();
  });

  it("keeps one OTP per phone and counts attempts", async () => {
    const otp = { phone: "+260971111111", codeHash: "h1", expiresAt: "2026-01-01T00:10:00.000Z", attempts: 0 };
    await store.saveOtp(otp);
    await store.saveOtp({ ...otp, codeHash: "h2" });
    await store.incrementOtpAttempts(otp.phone);
    await store.incrementOtpAttempts(otp.phone);
    expect(await store.getOtp(otp.phone)).toEqual({ ...otp, codeHash: "h2", attempts: 2 });
    await store.incrementOtpAttempts("+260970000000");
    await store.deleteOtp(otp.phone);
    expect(await store.getOtp(otp.phone)).toBeNull();
    await store.deleteOtp(otp.phone);
  });

  it("saves, reads and deletes sessions", async () => {
    const session = { tokenHash: "tok", phone: "+260971111111", expiresAt: "2026-02-01T00:00:00.000Z" };
    await store.saveSession(session);
    expect(await store.getSession("tok")).toEqual(session);
    await store.deleteSession("tok");
    expect(await store.getSession("tok")).toBeNull();
  });

  it("lists claims newest first and only patches the fields given", async () => {
    const base = {
      senderPhone: "+260971111111",
      recipientPhone: "+260972222222",
      asset: "USDC" as const,
      amount: "5",
      balanceId: "bal",
      recipientPublicKey: "GRECIP",
      encryptedRecipientSecret: "enc",
      status: "open" as const,
      txHash: "hash",
      claimTxHash: null,
      expiresAt: "2026-01-09T00:00:00.000Z",
    };
    await store.insertClaim({ ...base, id: "c1", createdAt: "2026-01-01T00:00:00.000Z" });
    await store.insertClaim({ ...base, id: "c2", createdAt: "2026-01-03T00:00:00.000Z" });
    await store.insertClaim({ ...base, id: "c3", createdAt: "2026-01-02T00:00:00.000Z", status: "claimed" });
    expect((await store.listClaimsByRecipient("+260972222222")).map((c) => c.id)).toEqual(["c2", "c3", "c1"]);
    expect((await store.listClaimsByRecipient("+260972222222", "open")).map((c) => c.id)).toEqual(["c2", "c1"]);
    expect((await store.listClaimsBySender("+260971111111")).map((c) => c.id)).toEqual(["c2", "c3", "c1"]);
    await store.updateClaim("c1", { status: "claimed", claimTxHash: "claimhash", balanceId: null });
    const claim = await store.getClaim("c1");
    expect(claim).toMatchObject({ status: "claimed", claimTxHash: "claimhash", balanceId: "bal", txHash: "hash" });
    await store.updateClaim("missing", { status: "reclaimed" });
    expect(await store.getClaim("missing")).toBeNull();
  });

  it("returns the latest activity first, capped by the limit", async () => {
    for (let i = 0; i < 5; i += 1) {
      await store.addActivity({
        id: `a${i}`,
        ownerPhone: "+260971111111",
        kind: "send",
        title: `Sent ${i}`,
        asset: "XLM",
        amount: String(i),
        direction: "out",
        counterparty: null,
        txHash: null,
        claimId: null,
        createdAt: `2026-01-0${i + 1}T00:00:00.000Z`,
      });
    }
    const items = await store.listActivity("+260971111111", 3);
    expect(items.map((a) => a.id)).toEqual(["a4", "a3", "a2"]);
    expect(items[0]?.counterparty).toBeNull();
    expect(await store.listActivity("+260971111111")).toHaveLength(5);
  });

  it("keeps a single sponsor", async () => {
    expect(await store.getSponsor()).toBeNull();
    await store.saveSponsor({ publicKey: "GS1", encryptedSecret: "e1" });
    await store.saveSponsor({ publicKey: "GS2", encryptedSecret: "e2" });
    expect(await store.getSponsor()).toEqual({ publicKey: "GS2", encryptedSecret: "e2" });
  });

  it("tracks cash-outs", async () => {
    await store.insertCashout({
      id: "co1",
      phone: "+260971111111",
      asset: "USDC",
      amount: "3",
      provider: "airtel",
      anchorTxId: null,
      status: "pending",
      interactiveUrl: null,
      stellarTxHash: null,
      detail: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await store.updateCashout("co1", { status: "completed", anchorTxId: "anc", detail: undefined });
    expect(await store.getCashout("co1")).toMatchObject({ status: "completed", anchorTxId: "anc", detail: null });
    expect(await store.listCashouts("+260971111111")).toHaveLength(1);
  });

  it("keeps pilot feedback per phone and rejects ratings outside 1 to 5", async () => {
    for (let index = 0; index < 5; index += 1) {
      await store.insertFeedback({
        id: `note-${index}`,
        phone: `+26097111111${index}`,
        rating: index + 1,
        area: "send",
        message: `Pilot note ${index}`,
        createdAt: `2026-11-21T00:00:0${index}.000Z`,
      });
    }
    const notes = await store.listFeedback("+260971111112");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.message).toContain("Pilot note 2");
    await expect(
      store.insertFeedback({ id: "bad", phone: "+260971", rating: 6, area: "general", message: "x", createdAt: "2026-11-21T00:00:00.000Z" }),
    ).rejects.toThrow();
  });
});
