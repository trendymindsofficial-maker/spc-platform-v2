import { Router } from "express";
import { createHash } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";

import { MAX_REDEMPTIONS_PER_BUSINESS } from "../config/constants";
import { toDate } from "../lib/dates";
import { getDb } from "../lib/firebase-admin";
import { getOfferDiscount } from "../lib/offerDiscount";
import { getOutletDiscount } from "../lib/outletDiscount";
import { ApiError, asyncHandler, badRequest, notFound, readString } from "../lib/http";
import { currentUser, requireUser } from "../middleware/auth";

export const redemptionRouter = Router();

/*
|--------------------------------------------------------------------------
| POST /api/redemption/create
|--------------------------------------------------------------------------
|
| Creates and automatically approves a redemption in one transaction.
| Keeps request records for history and idempotent retry handling.
|
| Everything the browser sends is re-checked here:
|
|   - membership must be unexpired (and the status field is corrected
|     either way, so an expired card cannot linger as "active")
|   - the student must be under the per-business redemption cap
|   - the offer must exist, be active, and actually belong to the business
|
| The cap is keyed on businessId + studentId + membershipCycleId,
| not offerId. Each membership cycle has a fresh usage cap.
|
*/


redemptionRouter.post(
  "/create",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;

    const businessId = readString(req.body?.businessId);
    const businessName = readString(req.body?.businessName);
    const businessVerificationId = readString(req.body?.businessVerificationId);
    const offerId = readString(req.body?.offerId);
    const offerTitle = readString(req.body?.offerTitle);
    const offerDiscount = readString(req.body?.offerDiscount);
    const idempotencyKey = readString(req.body?.idempotencyKey);

    if (!businessId || !offerId) {
      throw badRequest("Business and offer are required.");
    }

    if (!idempotencyKey || idempotencyKey.length > 200) {
      throw badRequest("A valid redemption attempt key is required.");
    }

    const db = getDb();
    const authStudentRef = db.collection("students").doc(uid);
    const authStudentSnap = await authStudentRef.get();

    if (!authStudentSnap.exists) {
      throw notFound("Student account was not found.");
    }

    const authStudent = authStudentSnap.data() || {};
    const isFreeLifetime =
      authStudent.membershipType === "free_lifetime" &&
      authStudent.membershipStatus === "active" &&
      authStudent.status === "active" &&
      authStudent.paymentStatus === "free" &&
      authStudent.membershipActivationSource === "server_verified_registration" &&
      Boolean(authStudent.freeMembershipActivatedAt) &&
      Boolean(String(authStudent.membershipCycleId || "").trim());

    if (!isFreeLifetime) {
      const expiryDate = toDate(authStudent.membershipExpiryDate);
      const now = new Date();

      if (!expiryDate || expiryDate.getTime() <= now.getTime()) {
        if (authStudent.membershipStatus !== "expired") {
          await authStudentRef.update({
            membershipStatus: "expired",
            membershipUpdatedAt: FieldValue.serverTimestamp(),
          });
        }

        throw new ApiError(
          403,
          "Your SBC membership has expired. Please renew your membership before redeeming offers.",
          "MEMBERSHIP_EXPIRED"
        );
      }

      if (authStudent.membershipStatus === "expired") {
        await authStudentRef.update({
          membershipStatus: "active",
          membershipUpdatedAt: FieldValue.serverTimestamp(),
        });
      }
    }

    // Stable request ID: retries of the same attempt reuse the same document.
    const requestDocumentId = createHash("sha256")
      .update(`${uid}:${businessId}:${idempotencyKey}`)
      .digest("hex");

    const requestRef = db.collection("redemptionRequests").doc(requestDocumentId);
    const redemptionRef = db.collection("redemptions").doc();
    const usageRef = db
      .collection("businessStudentUsage")
      .doc(`${businessId}_${uid}`);

    const result = await db.runTransaction(async (transaction) => {
      // Return the previous result on a retry; never award points twice.
      const existingRequestSnap = await transaction.get(requestRef);

      if (existingRequestSnap.exists) {
        const existing = existingRequestSnap.data() || {};

        if (
          String(existing.studentId || "") !== uid ||
          String(existing.businessId || "") !== businessId ||
          String(existing.offerId || "") !== offerId
        ) {
          throw badRequest("This redemption attempt key is already in use.");
        }

        if (existing.status === "approved") {
          return {
            redemptionId: String(existing.redemptionId || ""),
            usageNumber: Number(existing.usageCount || 0),
            appliedDiscountPercent: Number(existing.appliedDiscountPercent || 10),
            baseDiscountPercent: Number(existing.baseDiscountPercent || 10),
            extraDiscountPercent: Number(existing.extraDiscountPercent || 0),
            premiumActive: existing.premiumActive === true,
            alreadyProcessed: true,
          };
        }

        throw badRequest("This redemption attempt has already been processed.");
      }

      // Read and validate all records before writing anything.
      const offerRef = db.collection("offers").doc(offerId);
      const studentQuery = db
        .collection("students")
        .where("uid", "==", uid);

      const offerSnap = await transaction.get(offerRef);

      // Re-read the canonical student inside the transaction.
      const canonicalStudentSnap = await transaction.get(authStudentRef);
      if (!canonicalStudentSnap.exists) {
        throw notFound("Student account was not found.");
      }

      const canonicalStudent = canonicalStudentSnap.data() || {};
      const cycleId = String(canonicalStudent.membershipCycleId || "").trim();
      const currentExpiry = toDate(canonicalStudent.membershipExpiryDate);

      const isFreeLifetime =
        canonicalStudent.membershipType === "free_lifetime" &&
        canonicalStudent.paymentStatus === "free" &&
        canonicalStudent.membershipActivationSource === "server_verified_registration" &&
        Boolean(canonicalStudent.freeMembershipActivatedAt);

      const isPaidMembershipActive =
        canonicalStudent.paymentStatus === "paid" &&
        Boolean(currentExpiry) &&
        currentExpiry!.getTime() > Date.now();

      if (
        canonicalStudent.membershipStatus !== "active" ||
        canonicalStudent.status !== "active" ||
        (!isFreeLifetime && !isPaidMembershipActive)
      ) {
        throw new ApiError(
          403,
          "Your SBC membership is not active. Please renew your membership.",
          "MEMBERSHIP_EXPIRED"
        );
      }

      if (!cycleId) {
        throw new ApiError(
          409,
          "Membership cycle verification is required. Please contact SBC support.",
          "MEMBERSHIP_CYCLE_ID_MISSING"
        );
      }

      const usageSnap = await transaction.get(usageRef);
      const redemptionsQuery = db
        .collection("redemptions")
        .where("studentId", "==", uid)
        .where("businessId", "==", businessId)
        .where("membershipCycleId", "==", cycleId);
      const redemptionsSnap = await transaction.get(redemptionsQuery);
      const studentQuerySnap = await transaction.get(studentQuery);

      const studentDoc =
        studentQuerySnap.docs.find((item) => {
          const data = item.data();
          return Boolean(data.fullName && data.cardNumber);
        }) || studentQuerySnap.docs[0];

      let studentRef = studentDoc?.ref;

      if (!studentRef) {
        const fallbackSnap = await transaction.get(authStudentRef);
        if (fallbackSnap.exists) {
          studentRef = authStudentRef;
        }
      }

      if (!offerSnap.exists) {
        throw notFound("Offer not found.");
      }

      const offer = offerSnap.data() || {};

      if (
        String(offer.status || "").toLowerCase() !== "active" ||
        String(offer.businessId || "") !== businessId
      ) {
        throw new ApiError(409, "This offer is no longer available.");
      }

      if (!studentRef) {
        throw notFound("Student profile not found.");
      }

      const studentSnap = await transaction.get(studentRef);

      if (!studentSnap.exists) {
        throw notFound("Student profile not found.");
      }

      // Only usage saved for the current membership cycle is relevant.
      const usageData = usageSnap.exists ? usageSnap.data() || {} : {};
      const storedCount =
        usageSnap.exists &&
        String(usageData.membershipCycleId || "") === cycleId
          ? Math.max(0, Number(usageData.count || 0))
          : 0;

      // Count successful records only; records from older cycles are excluded
      // by the query above, and any non-redeemed record is not usage.
      const cycleRedemptionCount = redemptionsSnap.docs.filter(
        (item) => String(item.data().status || "") === "redeemed"
      ).length;

      const currentCount = Math.max(storedCount, cycleRedemptionCount);

      if (currentCount >= MAX_REDEMPTIONS_PER_BUSINESS) {
        throw new ApiError(
          403,
          `Redemption limit reached. You can redeem from this business only ${MAX_REDEMPTIONS_PER_BUSINESS} times in total.`,
          "REDEMPTION_LIMIT_REACHED"
        );
      }

      const usageNumber = currentCount + 1;
      // Validate the outlet's Premium unlock server-side in this transaction.
      const outletDiscountResult = await getOutletDiscount(
        transaction,
        uid,
        businessId
      );

      const offerDiscountResult = outletDiscountResult.premiumActive
        ? outletDiscountResult
        : await getOfferDiscount(
            transaction,
            uid,
            offerId,
            businessId
          );

      const studentData = studentSnap.data() || {};
      const timestamp = FieldValue.serverTimestamp();

      const finalBusinessName =
        businessName || offer.businessName || "SBC Partner Business";
      const finalOfferTitle = offerTitle || offer.title || "SBC Offer";
      const finalDiscount = offerDiscount || offer.discount || "";
      const couponDisplayText = String(offer.couponDisplayText || "").trim();

      // All writes happen atomically in this transaction.
      transaction.set(
        usageRef,
        {
          studentId: uid,
          businessId,
          membershipCycleId: cycleId,
          count: usageNumber,
          maxAllowed: MAX_REDEMPTIONS_PER_BUSINESS,
          updatedAt: timestamp,
        },
        { merge: true }
      );

      transaction.set(redemptionRef, {
        studentId: uid,
        studentProfileId: studentRef.id,
        membershipCycleId: cycleId,
        studentName:
          studentData.fullName ||
          studentData.name ||
          studentData.studentName ||
          authStudent.name ||
          authStudent.fullName ||
          "SBC Student",
        studentMobile: studentData.mobile || studentData.phone || "",
        studentCardNumber:
          studentData.cardNumber ||
          studentData.studentCardNumber ||
          authStudent.cardNumber ||
          authStudent.studentCardNumber ||
          "",
        businessId,
        businessName: finalBusinessName,
        offerId,
        offerTitle: finalOfferTitle,
        discount: finalDiscount,
        couponDisplayText,
        appliedDiscountPercent: offerDiscountResult.totalDiscountPercent,
        baseDiscountPercent: offerDiscountResult.baseDiscountPercent,
        extraDiscountPercent: offerDiscountResult.extraDiscountPercent,
        premiumActive: offerDiscountResult.premiumActive,
        requestId: requestRef.id,
        usageNumber,
        redeemedAt: timestamp,
        status: "redeemed",
      });

      transaction.set(requestRef, {
        studentId: uid,
        membershipCycleId: cycleId,
        studentName:
          studentData.fullName ||
          studentData.name ||
          studentData.studentName ||
          authStudent.name ||
          authStudent.fullName ||
          "SBC Student",
        studentCardNumber:
          studentData.cardNumber ||
          studentData.studentCardNumber ||
          authStudent.cardNumber ||
          authStudent.studentCardNumber ||
          "",
        businessId,
        businessName: finalBusinessName,
        businessVerificationId,
        offerId,
        offerTitle: finalOfferTitle,
        offerDiscount: finalDiscount,
        couponDisplayText,
        appliedDiscountPercent: offerDiscountResult.totalDiscountPercent,
        baseDiscountPercent: offerDiscountResult.baseDiscountPercent,
        extraDiscountPercent: offerDiscountResult.extraDiscountPercent,
        premiumActive: offerDiscountResult.premiumActive,
        status: "approved",
        createdAt: timestamp,
        approvedAt: timestamp,
        approvedBy: "system:auto-approval",
        updatedAt: timestamp,
        redemptionId: redemptionRef.id,
        usageCount: usageNumber,
      });

      return {
        redemptionId: redemptionRef.id,
        usageNumber,
        appliedDiscountPercent: offerDiscountResult.totalDiscountPercent,
        baseDiscountPercent: offerDiscountResult.baseDiscountPercent,
        extraDiscountPercent: offerDiscountResult.extraDiscountPercent,
        premiumActive: offerDiscountResult.premiumActive,
      };
    });

    res.json({
      success: true,
      message: "Redemption approved successfully.",
      status: "approved",
      requestId: requestRef.id,
      ...result,
    });
  })
);

/*
|--------------------------------------------------------------------------
| GET /api/redemption/discount-preview
|--------------------------------------------------------------------------
| Returns the verified discount for the authenticated student and outlet.
| This is a preview only; redemption validates the discount again.
*/
redemptionRouter.get(
  "/discount-preview",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const businessId = readString(req.query.businessId);
    const offerId = readString(req.query.offerId);

    if (!businessId || !offerId) {
      throw badRequest("Business and offer are required.");
    }

    const db = getDb();

    const preview = await db.runTransaction(async (transaction) => {
      const offerRef = db.collection("offers").doc(offerId);
      const offerSnap = await transaction.get(offerRef);

      if (!offerSnap.exists) {
        throw notFound("Offer not found.");
      }

      const offer = offerSnap.data() || {};

      if (
        String(offer.status || "").toLowerCase() !== "active" ||
        String(offer.businessId || "") !== businessId
      ) {
        throw new ApiError(403, "Offer is not available for this business.");
      }

      const outletResult = await getOutletDiscount(
        transaction,
        uid,
        businessId
      );

      const discountResult = outletResult.premiumActive
        ? outletResult
        : await getOfferDiscount(
            transaction,
            uid,
            offerId,
            businessId
          );

      return {
        appliedDiscountPercent: discountResult.totalDiscountPercent,
        baseDiscountPercent: discountResult.baseDiscountPercent,
        extraDiscountPercent: discountResult.extraDiscountPercent,
        premiumActive: discountResult.premiumActive,
      };
    });

    res.json({
      success: true,
      ...preview,
    });
  })
);


/*
|--------------------------------------------------------------------------
| GET /api/redemption/usage
|--------------------------------------------------------------------------
| Returns the authenticated student's usage for one business.
*/
redemptionRouter.get(
  "/usage",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const businessId = readString(req.query.businessId);
    const offerId = readString(req.query.offerId);

    if (!businessId || !offerId) {
      throw badRequest("Business and offer are required.");
    }

    const db = getDb();
    const offerSnap = await db.collection("offers").doc(offerId).get();

    if (!offerSnap.exists) {
      throw notFound("Offer not found.");
    }

    const offer = offerSnap.data() || {};

    if (
      String(offer.status || "").toLowerCase() !== "active" ||
      String(offer.businessId || "") !== businessId
    ) {
      throw new ApiError(403, "Offer is not available for this business.");
    }

    const usageSnap = await db
      .collection("businessStudentUsage")
      .doc(`${businessId}_${uid}`)
      .get();

    const usage = usageSnap.exists ? usageSnap.data() || {} : {};

    res.json({
      success: true,
      count: Math.max(0, Number(usage.count || 0)),
      membershipCycleId: String(usage.membershipCycleId || ""),
    });
  })
);
