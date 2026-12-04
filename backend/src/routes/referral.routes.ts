import { Router } from "express";
import { FieldValue } from "firebase-admin/firestore";

import { getAdminAuth, getDb } from "../lib/firebase-admin";
import { toDate } from "../lib/dates";
import { isValidIndianMobile, normalizeMobile } from "../lib/mobile";
import {
  asyncHandler,
  badRequest,
  forbidden,
  notFound,
  readString,
} from "../lib/http";
import { currentUser, requireUser } from "../middleware/auth";

export const referralRouter = Router();

/*
|--------------------------------------------------------------------------
| REFERRAL CREDITING
|--------------------------------------------------------------------------
|
| A referral only counts once the referred student has actually paid:
|
|     status === "active" AND paymentStatus === "paid"
|
| /process credits a single student (called right after their payment).
| /reconcile sweeps every student who used the caller's code, recovering
| referrals that were never credited at payment time.
|
| Both write referrals/<referredUid> as the idempotency key, so a referral
| can never be counted twice no matter how often either endpoint runs.
|
*/

async function isReferralEligibleStudent(
  uid: string,
  data: Record<string, unknown>
): Promise<boolean> {
  const active =
    String(data.status || "").toLowerCase() === "active" &&
    String(data.membershipStatus || "").toLowerCase() === "active";

  if (!active) return false;

  // Verify the actual Firebase Auth phone number, not the client-written
  // phoneVerified field in Firestore.
  let authUser;
  try {
    authUser = await getAdminAuth().getUser(uid);
  } catch (error) {
    if ((error as { code?: string })?.code === "auth/user-not-found") {
      return false;
    }
    throw error;
  }

  const authMobile = normalizeMobile(authUser.phoneNumber);
  const studentMobile = normalizeMobile(data.mobile);

  if (
    !isValidIndianMobile(authMobile) ||
    !isValidIndianMobile(studentMobile) ||
    authMobile !== studentMobile
  ) {
    return false;
  }

  const membershipCycleId = String(data.membershipCycleId || "").trim();

  const verifiedFreeMembership =
    String(data.membershipType || "").toLowerCase() === "free_lifetime" &&
    String(data.paymentStatus || "").toLowerCase() === "free" &&
    String(data.membershipActivationSource || "") === "server_verified_registration" &&
    Boolean(data.freeMembershipActivatedAt) &&
    Boolean(membershipCycleId);

  if (verifiedFreeMembership) return true;

  const expiry = toDate(data.membershipExpiryDate);
  const paymentId = String(data.phonepeTransactionId || "").trim();
  const orderId = String(data.phonepeMerchantOrderId || "").trim();

  if (
    String(data.paymentStatus || "").toLowerCase() !== "paid" ||
    !membershipCycleId ||
    !expiry ||
    expiry.getTime() <= Date.now() ||
    !paymentId ||
    !orderId
  ) {
    return false;
  }

  // Confirm the matching server-verified PhonePe payment record.
  const paymentSnap = await getDb()
    .collection("membershipPayments")
    .doc(paymentId)
    .get();

  if (!paymentSnap.exists) return false;

  const payment = paymentSnap.data() || {};

  return (
    String(payment.uid || "") === uid &&
    String(payment.status || "").toLowerCase() === "paid" &&
    String(payment.paymentProvider || "").toLowerCase() === "phonepe" &&
    String(payment.phonepeTransactionId || "") === paymentId &&
    String(payment.phonepeMerchantOrderId || "") === orderId &&
    String(payment.membershipCycleId || "") === membershipCycleId &&
    Boolean(payment.verifiedAt)
  );
}

/*
|--------------------------------------------------------------------------
| POST /api/referral/process
|--------------------------------------------------------------------------
*/

referralRouter.post(
  "/process",
  requireUser,
  asyncHandler(async (req, res) => {
    const decoded = currentUser(req);

    const referredUid = readString(req.body?.referredUid) || decoded.uid;

    /*
     * A student may only trigger crediting for their own payment.
     */
    if (referredUid !== decoded.uid) {
      throw forbidden("Invalid student.");
    }

    const db = getDb();

    const studentRef = db.collection("students").doc(referredUid);
    const studentSnap = await studentRef.get();

    if (!studentSnap.exists) {
      throw notFound("Student profile not found.");
    }

    const student = studentSnap.data() || {};

    if (!(await isReferralEligibleStudent(referredUid, student))) {
      throw badRequest(
        "Student membership is not eligible for referral credit."
      );
    }

    const isFreeMembership =
      String(student.membershipType || "").toLowerCase() === "free_lifetime" &&
      String(student.paymentStatus || "").toLowerCase() === "free";

    const verifiedPaymentId = String(
      student.phonepeTransactionId || ""
    ).trim();

    const verifiedOrderId = String(
      student.phonepeMerchantOrderId || ""
    ).trim();

    if (!isFreeMembership && (!verifiedPaymentId || !verifiedOrderId)) {
      throw badRequest("Verified payment details are missing.");
    }

    const referralCode = String(student.referredBy || "").trim();

    /*
     * No code used at registration is a normal outcome, not an error.
     */
    if (!referralCode) {
      res.json({ success: true, counted: false, reason: "no_referral" });
      return;
    }

    const referrerQuery = await db
      .collection("students")
      .where("referralCode", "==", referralCode)
      .limit(2)
      .get();

    if (referrerQuery.empty) {
      throw badRequest("Referrer not found.");
    }

    if (referrerQuery.size !== 1) {
      throw badRequest(
        "This referral code is duplicated. Please contact SBC support."
      );
    }

    const referrerDoc = referrerQuery.docs[0];

    if (referrerDoc.id === referredUid) {
      throw badRequest("Self referral is not allowed.");
    }

    const referralRef = db.collection("referrals").doc(referredUid);

    let counted = false;
    let successfulReferrals = 0;

    await db.runTransaction(async (tx) => {
      const [referralSnap, referrerSnap] = await Promise.all([
        tx.get(referralRef),
        tx.get(referrerDoc.ref),
      ]);

      const referrer = referrerSnap.data() || {};

      /*
       * Reset per attempt: a transaction callback can be retried.
       */
      successfulReferrals = Number(referrer.successfulReferrals || 0);
      counted = false;

      if (
        referralSnap.exists &&
        String(referralSnap.data()?.status || "") === "success"
      ) {
        return;
      }

      const next = successfulReferrals + 1;

      successfulReferrals = next;
      counted = true;

      tx.set(
        referralRef,
        {
          referredUid,
          referrerUid: referrerDoc.id,
          referralCode,
          status: "success",
          paymentStatus: isFreeMembership ? "free_membership" : "paid",
          paymentProvider: isFreeMembership ? "SBC Free Membership" : "PhonePe",
          ...(isFreeMembership
            ? {}
            : {
                paymentId: verifiedPaymentId,
                orderId: verifiedOrderId,
              }),
          successfulAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      tx.set(
        studentRef,
        {
          referralStatus: "success",
          referralPaymentStatus: isFreeMembership
            ? "free_membership_success"
            : "success",
          referralProcessedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      tx.set(
        referrerDoc.ref,
        {
          successfulReferrals: next,
          referralUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });

    res.json({
      success: true,
      counted,
      successfulReferrals,
      freeFoodRewardsEarned: Math.floor(Math.max(0, successfulReferrals) / 100),
      nextRewardProgress: Math.max(0, successfulReferrals) % 100,
    });
  })
);

/*
|--------------------------------------------------------------------------
| POST /api/referral/reconcile
|--------------------------------------------------------------------------
|
| Called by the student dashboard before showing the referral wallet.
|
*/

referralRouter.post(
  "/reconcile",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const db = getDb();

    const referrerRef = db.collection("students").doc(uid);
    const referrerSnap = await referrerRef.get();

    if (!referrerSnap.exists) {
      throw notFound("Student not found.");
    }

    const referrer = referrerSnap.data() || {};
    const code = String(referrer.referralCode || "").trim();

    if (!code) {
      res.json({ success: true, counted: 0 });
      return;
    }

    const studentsSnap = await db
      .collection("students")
      .where("referredBy", "==", code)
      .get();

    let counted = 0;

    for (const referred of studentsSnap.docs) {
      if (referred.id === uid) continue;

      const data = referred.data() || {};

      if (!(await isReferralEligibleStudent(referred.id, data))) continue;

      const referralRef = db.collection("referrals").doc(referred.id);

      /*
       * The transaction reports whether it credited anything. Counting
       * outside the callback keeps the total accurate even if Firestore
       * retries the transaction.
       */
      const didCount = await db.runTransaction(async (tx) => {
        const referralSnap = await tx.get(referralRef);

        if (
          referralSnap.exists &&
          String(referralSnap.data()?.status || "") === "success"
        ) {
          const existingReferrerUid = String(
            referralSnap.data()?.referrerUid || ""
          ).trim();

          if (existingReferrerUid && existingReferrerUid !== uid) {
            throw badRequest(
              "This referral has already been credited to another referrer."
            );
          }

          return false;
        }

        const freshReferrer = await tx.get(referrerRef);
        const fresh = freshReferrer.data() || {};

        const next = Number(fresh.successfulReferrals || 0) + 1;

        tx.set(
          referralRef,
          {
            referredUid: referred.id,
            referrerUid: uid,
            referralCode: code,
            status: "success",
            paymentStatus:
              String(data.membershipType || "").toLowerCase() === "free_lifetime"
                ? "free_membership"
                : "paid",
            paymentProvider:
              String(data.membershipType || "").toLowerCase() === "free_lifetime"
                ? "SBC Free Membership"
                : "PhonePe",
            ...(String(data.membershipType || "").toLowerCase() === "free_lifetime"
              ? {}
              : {
                  paymentId: String(data.phonepeTransactionId || ""),
                  orderId: String(data.phonepeMerchantOrderId || ""),
                }),
            successfulAt: FieldValue.serverTimestamp(),
            reconciled: true,
          },
          { merge: true }
        );

        tx.set(
          referred.ref,
          {
            referralStatus: "success",
            referralPaymentStatus:
              String(data.membershipType || "").toLowerCase() === "free_lifetime"
                ? "free_membership_success"
                : "success",
            referralProcessedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        tx.set(
          referrerRef,
          {
            successfulReferrals: next,
            referralUpdatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return true;
      });

      if (didCount) counted += 1;
    }

    const finalSnap = await referrerRef.get();
    const finalData = finalSnap.data() || {};

    const successful = Number(finalData.successfulReferrals || 0);

    res.json({
      success: true,
      counted,
      successfulReferrals: successful,
      freeFoodRewardsEarned: Math.floor(Math.max(0, successful) / 100),
      nextRewardProgress: Math.max(0, successful) % 100,
    });
  })
);
