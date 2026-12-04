import { Router } from "express";
import { referralTotalEarned } from "../config/constants";
import { getDb } from "../lib/firebase-admin";
import { asyncHandler, notFound } from "../lib/http";
import { currentUser, requireUser } from "../middleware/auth";

export const payoutRouter = Router();

/*
|--------------------------------------------------------------------------
| WALLET MATHS
|--------------------------------------------------------------------------
|
| available = earned - already paid - currently reserved by open requests
|
| "pending" is money reserved by a payout request that an admin has not
| settled yet, which is what stops a student requesting the same ₹250
| twice.
|
*/

interface Wallet {
  successfulReferrals: number;
  totalEarned: number;
  paidAmount: number;
  pendingPayout: number;
  available: number;
}

function buildWallet(data: Record<string, unknown>): Wallet {
  const successfulReferrals = Number(data.successfulReferrals || 0);
  const totalEarned = referralTotalEarned(successfulReferrals);
  const paidAmount = Number(data.referralPaidAmount || 0);
  const pendingPayout = Number(data.referralPendingPayoutAmount || 0);

  return {
    successfulReferrals,
    totalEarned,
    paidAmount,
    pendingPayout,
    available: Math.max(totalEarned - paidAmount - pendingPayout, 0),
  };
}

function requestedAtMillis(value: unknown): number {
  const candidate = value as { toMillis?: () => number } | undefined;

  return typeof candidate?.toMillis === "function" ? candidate.toMillis() : 0;
}

/*
|--------------------------------------------------------------------------
| GET /api/payout/history
|--------------------------------------------------------------------------
|
| Returns the student's referral wallet plus their payout requests,
| newest first.
|
*/

payoutRouter.get(
  "/history",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const db = getDb();

    const studentSnap = await db.collection("students").doc(uid).get();

    if (!studentSnap.exists) {
      throw notFound("Student not found.");
    }

    const wallet = buildWallet(studentSnap.data() || {});

    const snap = await db
      .collection("payoutRequests")
      .where("uid", "==", uid)
      .get();

    const history = snap.docs
      .map((doc) => ({ id: doc.id, ...doc.data() }))
      .sort(
        (a, b) =>
          requestedAtMillis((b as { requestedAt?: unknown }).requestedAt) -
          requestedAtMillis((a as { requestedAt?: unknown }).requestedAt)
      );

    res.json({ success: true, wallet, history });
  })
);

/*
|--------------------------------------------------------------------------
| POST /api/payout/request
|--------------------------------------------------------------------------
|
| New cash referral payouts are disabled.
| Existing payout history and admin processing remain untouched.
|
*/

payoutRouter.post(
  "/request",
  requireUser,
  asyncHandler(async (_req, res) => {
    res.status(410).json({
      success: false,
      code: "CASH_REFERRAL_PAYOUTS_DISABLED",
      message: "Cash referral payouts are no longer available.",
    });
  })
);
