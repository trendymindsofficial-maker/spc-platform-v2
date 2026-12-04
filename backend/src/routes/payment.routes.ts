
import crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { Router } from "express";

import {
  MEMBERSHIP_AMOUNT,
  MEMBERSHIP_AMOUNT_PAISE,
  MEMBERSHIP_PLAN,
  OUTLET_UNLOCK_AMOUNT,
  OUTLET_UNLOCK_AMOUNT_PAISE,
  OUTLET_UNLOCK_VALIDITY_DAYS,
} from "../config/constants";
import {
  APP_PUBLIC_URL,
  PHONEPE_WEBHOOK_USERNAME,
  PHONEPE_WEBHOOK_PASSWORD,
} from "../config/env";
import { toDate } from "../lib/dates";
import { getDb } from "../lib/firebase-admin";
import {
  ApiError,
  asyncHandler,
  badRequest,
  notFound,
  readString,
} from "../lib/http";
import { grantMembership } from "../lib/membership";
import { grantOutletUnlock } from "../lib/outletUnlock";
import { grantOfferUnlock } from "../lib/offerUnlock";
import { getPhonePeClient } from "../lib/phonepe";
import { currentUser, requireUser } from "../middleware/auth";

type PhonePePaymentDetailLike = {
  state?: unknown;
  amount?: unknown;
  transactionId?: unknown;
};

function getUniqueCompletedPhonePeTransaction(
  paymentDetails: unknown,
  expectedAmountPaise: number = MEMBERSHIP_AMOUNT_PAISE
): string {
  const details = Array.isArray(paymentDetails) ? paymentDetails : [];

  const eligible = details.filter(
    (payment): payment is PhonePePaymentDetailLike => {
      if (!payment || typeof payment !== "object") return false;

      const detail = payment as PhonePePaymentDetailLike;

      return (
        String(detail.state || "").toUpperCase() === "COMPLETED" &&
        Number(detail.amount) === expectedAmountPaise &&
        Boolean(String(detail.transactionId || "").trim())
      );
    }
  );

  const uniqueTransactions = [
    ...new Set(
      eligible.map((payment) => String(payment.transactionId).trim())
    ),
  ];

  if (uniqueTransactions.length !== 1) {
    throw new ApiError(
      409,
      "PhonePe completed transaction could not be uniquely verified."
    );
  }

  return uniqueTransactions[0];
}

export const paymentRouter = Router();

paymentRouter.get("/config", (_req, res) => {
  res.json({
    success: true,
    amount: MEMBERSHIP_AMOUNT,
    currency: "INR",
    plan: MEMBERSHIP_PLAN,
    provider: "PhonePe",
  });
});

paymentRouter.get(
  "/membership-status",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const snap = await getDb().collection("students").doc(uid).get();

    if (!snap.exists) {
      throw notFound("Student account was not found.");
    }

    const student = snap.data() || {};
    const expiry = toDate(student.membershipExpiryDate);
    const start = toDate(student.membershipStartDate);

    const isVerifiedFreeLifetime =
      student.registrationType === "free_lifetime" &&
      student.membershipType === "free_lifetime" &&
      student.membershipPlan === "lifetime_free" &&
      student.status === "active" &&
      student.membershipStatus === "active" &&
      student.paymentStatus === "free" &&
      student.membershipActivationSource === "server_verified_registration" &&
      Boolean(student.freeMembershipActivatedAt) &&
      Boolean(String(student.membershipCycleId || "").trim());

    const membershipActive =
      isVerifiedFreeLifetime ||
      (!!expiry && expiry.getTime() > Date.now());

    res.json({
      success: true,
      paid: String(student.paymentStatus || "").toLowerCase() === "paid",
      status: String(student.status || ""),
      membershipStatus: String(student.membershipStatus || ""),
      membershipActive,
      membershipStartDate: start?.toISOString() || null,
      membershipExpiryDate: expiry?.toISOString() || null,
      cardNumber: String(student.cardNumber || ""),
    });
  })
);


paymentRouter.get(
  "/outlet-unlock/status",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const db = getDb();

    const settingsSnap = await db.collection("outletPremiumSettings").get();

    const outlets = await Promise.all(
      settingsSnap.docs.map(async (settingsDoc) => {
        const settings = settingsDoc.data();
        const businessId = settingsDoc.id;
        const baseValue = Number(settings.baseDiscountPercent ?? 10);
        const extraValue = Number(settings.extraDiscountPercent ?? 0);
        const validBase = Number.isInteger(baseValue) && baseValue >= 0 && baseValue <= 100;
        const validExtra = Number.isInteger(extraValue) && extraValue >= 0 && extraValue <= 100;
        if (!validBase || !validExtra || baseValue + extraValue > 100) return null;

        const unlockSnap = await db
          .collection("studentOutletUnlocks")
          .doc(`${uid}_${businessId}`)
          .get();
        const unlock = unlockSnap.exists ? unlockSnap.data() || {} : {};
        const expiresAt = toDate(unlock.expiresAt);
        const active =
          unlock.status === "active" &&
          !!expiresAt &&
          expiresAt.getTime() > Date.now();

        const paidBase = Number(unlock.baseDiscountPercent ?? 10);
        const paidExtra = Number(unlock.extraDiscountPercent ?? 0);
        const paidTotal = Number(unlock.totalDiscountPercent ?? paidBase + paidExtra);
        const premiumValid =
          active &&
          Number.isInteger(paidBase) &&
          Number.isInteger(paidExtra) &&
          paidExtra > 0 &&
          paidBase >= 0 &&
          paidBase + paidExtra <= 100 &&
          paidTotal === paidBase + paidExtra;

        return {
          businessId,
          enabled: settings.enabled === true && extraValue > 0,
          baseDiscountPercent: premiumValid ? paidBase : baseValue,
          extraDiscountPercent: settings.enabled === true ? extraValue : 0,
          totalDiscountPercent: premiumValid ? paidTotal : baseValue,
          premiumActive: premiumValid,
          expiresAt: premiumValid ? expiresAt!.toISOString() : null,
        };
      })
    );

    res.json({
      success: true,
      outlets: outlets.filter(Boolean),
    });
  })
);


paymentRouter.get(
  "/offer-unlock/status",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const snap = await getDb()
      .collection("studentOfferUnlocks")
      .where("uid", "==", uid)
      .get();

    const unlocks = snap.docs.map((doc) => {
      const data = doc.data();
      const expiry = toDate(data.expiresAt);
      const active =
        data.status === "active" &&
        !!expiry &&
        expiry.getTime() > Date.now();

      return {
        offerId: String(data.offerId || ""),
        businessId: String(data.businessId || ""),
        premiumActive: active,
        baseDiscountPercent: Number(data.baseDiscountPercent || 0),
        extraDiscountPercent: Number(data.extraDiscountPercent || 0),
        totalDiscountPercent: Number(data.totalDiscountPercent || 0),
        expiresAt: active ? expiry!.toISOString() : null,
      };
    });

    res.json({ success: true, unlocks });
  })
);

paymentRouter.post(
  "/create-order",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const mode = readString(req.body?.mode).toLowerCase();

    if (mode !== "registration" && mode !== "renewal") {
      throw badRequest("Invalid membership payment mode.");
    }

    const db = getDb();
    const studentRef = db.collection("students").doc(uid);
    const studentSnap = await studentRef.get();

    if (!studentSnap.exists) {
      throw notFound("Student account was not found. Please complete registration first.");
    }

    const merchantOrderId = `SBC${Date.now()}${crypto
      .randomBytes(8)
      .toString("hex")}`;

    const returnUrl = new URL("/student/payment-return", APP_PUBLIC_URL);
    returnUrl.searchParams.set("merchantOrderId", merchantOrderId);
    returnUrl.searchParams.set("mode", mode);

    const orderRef = db.collection("phonepeOrders").doc(merchantOrderId);

    await orderRef.set({
      uid,
      merchantOrderId,
      amount: MEMBERSHIP_AMOUNT,
      amountPaise: MEMBERSHIP_AMOUNT_PAISE,
      currency: "INR",
      purpose: mode,
      plan: MEMBERSHIP_PLAN,
      status: "initiated",
      provider: "PhonePe",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    try {
      const payRequest = (
        await import("@phonepe-pg/pg-sdk-node")
      ).StandardCheckoutPayRequest.builder()
        .merchantOrderId(merchantOrderId)
        .amount(MEMBERSHIP_AMOUNT_PAISE)
        .redirectUrl(returnUrl.toString())
        .message("SBC one-year student membership")
        .expireAfter(900)
        .build();

      const phonePeResponse = await getPhonePeClient().pay(payRequest);

      if (!phonePeResponse.redirectUrl) {
        throw new Error("PhonePe did not return a checkout URL.");
      }

      await orderRef.set(
        {
          status: "pending",
          phonepeOrderId: phonePeResponse.orderId,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      res.json({
        success: true,
        merchantOrderId,
        redirectUrl: phonePeResponse.redirectUrl,
      });
    } catch (error) {
      await orderRef.set(
        {
          status: "initiation_failed",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      throw error;
    }
  })
);

paymentRouter.post(
  "/outlet-unlock/create-order",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const businessId = readString(req.body?.businessId);

    if (!businessId) {
      throw badRequest("Business outlet is required.");
    }

    const db = getDb();
    const studentRef = db.collection("students").doc(uid);
    const businessRef = db.collection("businesses").doc(businessId);
    const settingsRef = db.collection("outletPremiumSettings").doc(businessId);

    const [studentSnap, businessSnap, settingsSnap] = await Promise.all([
      studentRef.get(),
      businessRef.get(),
      settingsRef.get(),
    ]);

    if (!studentSnap.exists) {
      throw notFound("Student account was not found.");
    }
    if (!businessSnap.exists) {
      throw notFound("Business outlet was not found.");
    }

    const student = studentSnap.data() || {};
    const business = businessSnap.data() || {};
    const settings = settingsSnap.data() || {};

    const isVerifiedFreeLifetime =
      student.registrationType === "free_lifetime" &&
      student.membershipType === "free_lifetime" &&
      student.membershipPlan === "lifetime_free" &&
      student.status === "active" &&
      student.membershipStatus === "active" &&
      student.paymentStatus === "free" &&
      student.membershipActivationSource === "server_verified_registration" &&
      Boolean(student.freeMembershipActivatedAt) &&
      Boolean(String(student.membershipCycleId || "").trim());

    const membershipExpiry = toDate(student.membershipExpiryDate);
    const isActivePaidMembership =
      student.status === "active" &&
      student.membershipStatus === "active" &&
      student.paymentStatus === "paid" &&
      Boolean(String(student.membershipCycleId || "").trim()) &&
      Boolean(membershipExpiry) &&
      membershipExpiry!.getTime() > Date.now();

    if (!isVerifiedFreeLifetime && !isActivePaidMembership) {
      throw new ApiError(
        403,
        "An active SBC membership is required to unlock this outlet.",
        "MEMBERSHIP_EXPIRED"
      );
    }

    if (String(business.status || "").toLowerCase() !== "approved") {
      throw badRequest("Premium unlock is available only for approved outlets.");
    }

    const baseDiscountPercent = Number(settings.baseDiscountPercent ?? 10);
    const extraDiscountPercent = Number(settings.extraDiscountPercent);
    const totalDiscountPercent = baseDiscountPercent + extraDiscountPercent;

    if (
      settings.enabled !== true ||
      !Number.isInteger(baseDiscountPercent) ||
      !Number.isInteger(extraDiscountPercent) ||
      baseDiscountPercent < 0 ||
      extraDiscountPercent <= 0 ||
      baseDiscountPercent + extraDiscountPercent > 100
    ) {
      throw badRequest("Premium unlock is not currently available for this outlet.");
    }

    const merchantOrderId = `SBCU${Date.now()}${crypto
      .randomBytes(8)
      .toString("hex")}`;

    const returnUrl = new URL("/student/offers", APP_PUBLIC_URL);
    returnUrl.searchParams.set("outletUnlockOrderId", merchantOrderId);
    returnUrl.searchParams.set("businessId", businessId);

    const orderRef = db.collection("outletUnlockOrders").doc(merchantOrderId);

    await orderRef.set({
      uid,
      businessId,
      merchantOrderId,
      amount: OUTLET_UNLOCK_AMOUNT,
      amountPaise: OUTLET_UNLOCK_AMOUNT_PAISE,
      currency: "INR",
      purpose: "outlet_unlock",
      baseDiscountPercent,
      extraDiscountPercent,
      totalDiscountPercent,
      validityDays: OUTLET_UNLOCK_VALIDITY_DAYS,
      status: "initiated",
      provider: "PhonePe",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    try {
      const payRequest = (
        await import("@phonepe-pg/pg-sdk-node")
      ).StandardCheckoutPayRequest.builder()
        .merchantOrderId(merchantOrderId)
        .amount(OUTLET_UNLOCK_AMOUNT_PAISE)
        .redirectUrl(returnUrl.toString())
        .message("SBC Premium outlet unlock")
        .expireAfter(900)
        .build();

      const phonePeResponse = await getPhonePeClient().pay(payRequest);

      if (!phonePeResponse.redirectUrl) {
        throw new Error("PhonePe did not return a checkout URL.");
      }

      await orderRef.set(
        {
          status: "pending",
          phonepeOrderId: phonePeResponse.orderId,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      res.json({
        success: true,
        merchantOrderId,
        businessId,
        amount: OUTLET_UNLOCK_AMOUNT,
        currency: "INR",
        redirectUrl: phonePeResponse.redirectUrl,
      });
    } catch (error) {
      await orderRef.set(
        {
          status: "initiation_failed",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      throw error;
    }
  })
);


paymentRouter.post(
  "/offer-unlock/create-order",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const offerId = readString(req.body?.offerId);

    if (!offerId) throw badRequest("Offer is required.");

    const db = getDb();
    const studentRef = db.collection("students").doc(uid);
    const offerRef = db.collection("offers").doc(offerId);
    const [studentSnap, offerSnap] = await Promise.all([
      studentRef.get(),
      offerRef.get(),
    ]);

    if (!studentSnap.exists) throw notFound("Student account was not found.");
    if (!offerSnap.exists) throw notFound("Offer was not found.");

    const student = studentSnap.data() || {};
    const offer = offerSnap.data() || {};
    const businessId = String(offer.businessId || "");

    if (
      String(offer.status || "").toLowerCase() !== "active" ||
      !businessId
    ) {
      throw badRequest("This offer is not available.");
    }

    const businessSnap = await db.collection("businesses").doc(businessId).get();
    if (!businessSnap.exists) throw notFound("Business outlet was not found.");

    const business = businessSnap.data() || {};
    if (String(business.status || "").toLowerCase() !== "approved") {
      throw badRequest("Premium unlock is available only for approved outlets.");
    }

    const isVerifiedFreeLifetime =
      student.registrationType === "free_lifetime" &&
      student.membershipType === "free_lifetime" &&
      student.membershipPlan === "lifetime_free" &&
      student.status === "active" &&
      student.membershipStatus === "active" &&
      student.paymentStatus === "free" &&
      student.membershipActivationSource === "server_verified_registration" &&
      Boolean(student.freeMembershipActivatedAt) &&
      Boolean(String(student.membershipCycleId || "").trim());

    const membershipExpiry = toDate(student.membershipExpiryDate);
    const isActivePaidMembership =
      student.status === "active" &&
      student.membershipStatus === "active" &&
      student.paymentStatus === "paid" &&
      Boolean(String(student.membershipCycleId || "").trim()) &&
      Boolean(membershipExpiry) &&
      membershipExpiry!.getTime() > Date.now();

    if (!isVerifiedFreeLifetime && !isActivePaidMembership) {
      throw new ApiError(
        403,
        "An active SBC membership is required to unlock this offer.",
        "MEMBERSHIP_EXPIRED"
      );
    }

    const legacyMatch = String(offer.discount || "").match(/(\d+(?:\.\d+)?)\s*%/);
    const baseDiscountPercent = Number(
      offer.baseDiscountPercent ?? legacyMatch?.[1] ?? 0
    );
    const extraDiscountPercent = Number(offer.extraDiscountPercent ?? 0);
    const totalDiscountPercent = baseDiscountPercent + extraDiscountPercent;

    if (
      offer.premiumEnabled !== true ||
      !Number.isInteger(baseDiscountPercent) ||
      !Number.isInteger(extraDiscountPercent) ||
      baseDiscountPercent < 0 ||
      extraDiscountPercent <= 0 ||
      totalDiscountPercent > 100
    ) {
      throw badRequest("Premium unlock is not available for this offer.");
    }

    const existingUnlock = await db
      .collection("studentOfferUnlocks")
      .doc(`${uid}_${offerId}`)
      .get();
    const existingExpiry = existingUnlock.exists
      ? toDate(existingUnlock.data()?.expiresAt)
      : null;

    if (
      existingUnlock.exists &&
      existingUnlock.data()?.status === "active" &&
      existingExpiry &&
      existingExpiry.getTime() > Date.now()
    ) {
      throw badRequest("Premium is already active for this offer.");
    }

    const merchantOrderId = `SBCO${Date.now()}${crypto
      .randomBytes(8)
      .toString("hex")}`;

    const returnUrl = new URL("/student/offers", APP_PUBLIC_URL);
    returnUrl.searchParams.set("offerUnlockOrderId", merchantOrderId);
    returnUrl.searchParams.set("offerId", offerId);

    const orderRef = db.collection("offerUnlockOrders").doc(merchantOrderId);

    await orderRef.set({
      uid,
      offerId,
      businessId,
      merchantOrderId,
      amount: OUTLET_UNLOCK_AMOUNT,
      amountPaise: OUTLET_UNLOCK_AMOUNT_PAISE,
      currency: "INR",
      purpose: "offer_unlock",
      baseDiscountPercent,
      extraDiscountPercent,
      totalDiscountPercent,
      validityDays: OUTLET_UNLOCK_VALIDITY_DAYS,
      status: "initiated",
      provider: "PhonePe",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    try {
      const payRequest = (
        await import("@phonepe-pg/pg-sdk-node")
      ).StandardCheckoutPayRequest.builder()
        .merchantOrderId(merchantOrderId)
        .amount(OUTLET_UNLOCK_AMOUNT_PAISE)
        .redirectUrl(returnUrl.toString())
        .message("SBC Premium offer unlock")
        .expireAfter(900)
        .build();

      const phonePeResponse = await getPhonePeClient().pay(payRequest);
      if (!phonePeResponse.redirectUrl) {
        throw new Error("PhonePe did not return a checkout URL.");
      }

      await orderRef.set(
        {
          status: "pending",
          phonepeOrderId: phonePeResponse.orderId,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      res.json({
        success: true,
        merchantOrderId,
        offerId,
        amount: OUTLET_UNLOCK_AMOUNT,
        currency: "INR",
        redirectUrl: phonePeResponse.redirectUrl,
      });
    } catch (error) {
      await orderRef.set(
        {
          status: "initiation_failed",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      throw error;
    }
  })
);

paymentRouter.post(
  "/verify",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const merchantOrderId = readString(req.body?.merchantOrderId);

    if (!merchantOrderId || !/^SBC[A-Za-z0-9]+$/.test(merchantOrderId)) {
      throw badRequest("Invalid PhonePe order reference.");
    }

    const db = getDb();
    const orderRef = db.collection("phonepeOrders").doc(merchantOrderId);
    const orderSnap = await orderRef.get();

    if (!orderSnap.exists) {
      throw notFound("PhonePe membership order was not found.");
    }

    const order = orderSnap.data() || {};

    if (String(order.uid || "") !== uid) {
      throw new ApiError(403, "This payment order does not belong to your account.");
    }

    if (
      Number(order.amountPaise) !== MEMBERSHIP_AMOUNT_PAISE ||
      String(order.currency || "").toUpperCase() !== "INR"
    ) {
      throw badRequest("Invalid SBC membership order amount.");
    }

    const phonePeStatus = await getPhonePeClient().getOrderStatus(
      merchantOrderId,
      true
    );

    const orderState = String(phonePeStatus.state || "").toUpperCase();
    const responseAmount = Number(phonePeStatus.amount);

    if (orderState !== "COMPLETED") {
      res.status(200).json({
        success: false,
        pending: orderState !== "FAILED" && orderState !== "DECLINED",
        message:
          orderState === "FAILED" || orderState === "DECLINED"
            ? "PhonePe reports that this payment failed. You can try again."
            : "Payment is not confirmed yet. Please wait and check again.",
      });
      return;
    }

    if (responseAmount !== MEMBERSHIP_AMOUNT_PAISE) {
      throw badRequest("PhonePe payment amount does not match the SBC membership fee.");
    }

    const transactionId = getUniqueCompletedPhonePeTransaction(
      phonePeStatus.paymentDetails
    );

    const studentSnap = await db.collection("students").doc(uid).get();

    if (!studentSnap.exists) {
      throw notFound("Student account was not found.");
    }

    const result = await grantMembership({
      uid,
      paymentProvider: "PhonePe",
      paymentId: transactionId,
      orderId: merchantOrderId,
      providerOrderId: phonePeStatus.orderId,
      amount: MEMBERSHIP_AMOUNT,
      currency: "INR",
      source: "phonepe_status_verify",
    });

    res.json({
      success: true,
      verified: true,
      paymentId: transactionId,
      merchantOrderId,
      membershipStartDate: result.membershipStartDate,
      membershipExpiryDate: result.membershipExpiryDate,
      membershipUpdated: !result.alreadyProcessed,
      alreadyProcessed: result.alreadyProcessed,
    });
  })
);




paymentRouter.post(
  "/offer-unlock/verify",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const merchantOrderId = readString(req.body?.merchantOrderId);

    if (!merchantOrderId || !/^SBCO[A-Za-z0-9]+$/.test(merchantOrderId)) {
      throw badRequest("Invalid offer unlock order reference.");
    }

    const db = getDb();
    const orderRef = db.collection("offerUnlockOrders").doc(merchantOrderId);
    const orderSnap = await orderRef.get();

    if (!orderSnap.exists) throw notFound("Offer unlock order was not found.");

    const order = orderSnap.data() || {};
    if (String(order.uid || "") !== uid) {
      throw new ApiError(403, "This payment order does not belong to your account.");
    }

    const base = Number(order.baseDiscountPercent);
    const extra = Number(order.extraDiscountPercent);
    const total = Number(order.totalDiscountPercent);

    if (
      String(order.merchantOrderId || "") !== merchantOrderId ||
      String(order.provider || "").toLowerCase() !== "phonepe" ||
      String(order.purpose || "") !== "offer_unlock" ||
      Number(order.amountPaise) !== OUTLET_UNLOCK_AMOUNT_PAISE ||
      String(order.currency || "").toUpperCase() !== "INR" ||
      Number(order.validityDays) !== OUTLET_UNLOCK_VALIDITY_DAYS ||
      !Number.isInteger(base) ||
      !Number.isInteger(extra) ||
      base < 0 ||
      extra <= 0 ||
      total !== base + extra ||
      total > 100
    ) {
      throw new ApiError(409, "Offer unlock order details do not match.");
    }

    const phonePeStatus = await getPhonePeClient().getOrderStatus(
      merchantOrderId,
      true
    );

    if (
      phonePeStatus.merchantOrderId &&
      phonePeStatus.merchantOrderId !== merchantOrderId
    ) {
      throw new ApiError(409, "PhonePe status merchant order mismatch.");
    }

    const state = String(phonePeStatus.state || "").toUpperCase();
    if (state !== "COMPLETED") {
      res.status(200).json({
        success: false,
        verified: false,
        pending: state !== "FAILED" && state !== "DECLINED",
        message: "Offer unlock payment is not confirmed yet.",
      });
      return;
    }

    if (Number(phonePeStatus.amount) !== OUTLET_UNLOCK_AMOUNT_PAISE) {
      throw new ApiError(409, "PhonePe payment amount does not match ₹39.");
    }

    const providerOrderId = String(phonePeStatus.orderId || "").trim();
    if (
      !providerOrderId ||
      (order.phonepeOrderId &&
        String(order.phonepeOrderId) !== providerOrderId)
    ) {
      throw new ApiError(409, "PhonePe provider order ID mismatch.");
    }

    const paymentId = getUniqueCompletedPhonePeTransaction(
      phonePeStatus.paymentDetails,
      OUTLET_UNLOCK_AMOUNT_PAISE
    );

    const result = await grantOfferUnlock({
      uid,
      offerId: String(order.offerId || ""),
      businessId: String(order.businessId || ""),
      paymentId,
      orderId: merchantOrderId,
      providerOrderId,
      amount: OUTLET_UNLOCK_AMOUNT,
      currency: "INR",
      baseDiscountPercent: base,
      extraDiscountPercent: extra,
      totalDiscountPercent: total,
    });

    res.json({
      success: true,
      verified: true,
      alreadyProcessed: result.alreadyProcessed,
      merchantOrderId,
      offerId: String(order.offerId || ""),
      activatedAt: result.activatedAt,
      expiresAt: result.expiresAt,
    });
  })
);

paymentRouter.post(
  "/outlet-unlock/verify",
  requireUser,
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    const merchantOrderId = readString(req.body?.merchantOrderId);

    if (!merchantOrderId || !/^SBCU[A-Za-z0-9]+$/.test(merchantOrderId)) {
      throw badRequest("Invalid outlet unlock order reference.");
    }

    const db = getDb();
    const orderRef = db.collection("outletUnlockOrders").doc(merchantOrderId);
    const orderSnap = await orderRef.get();

    if (!orderSnap.exists) {
      throw notFound("Outlet unlock payment order was not found.");
    }

    const order = orderSnap.data() || {};

    if (String(order.uid || "") !== uid) {
      throw new ApiError(403, "This payment order does not belong to your account.");
    }

    if (
      String(order.merchantOrderId || "") !== merchantOrderId ||
      String(order.provider || "").toLowerCase() !== "phonepe" ||
      String(order.purpose || "") !== "outlet_unlock" ||
      Number(order.amountPaise) !== OUTLET_UNLOCK_AMOUNT_PAISE ||
      String(order.currency || "").toUpperCase() !== "INR" ||
      Number(order.validityDays) !== OUTLET_UNLOCK_VALIDITY_DAYS ||
      !Number.isInteger(Number(order.baseDiscountPercent ?? 10)) ||
      !Number.isInteger(Number(order.extraDiscountPercent)) ||
      Number(order.baseDiscountPercent ?? 10) < 0 ||
      Number(order.extraDiscountPercent) <= 0 ||
      Number(order.baseDiscountPercent ?? 10) + Number(order.extraDiscountPercent) > 100
    ) {
      throw new ApiError(409, "Outlet unlock order details do not match.");
    }

    const phonePeStatus = await getPhonePeClient().getOrderStatus(
      merchantOrderId,
      true
    );

    if (
      phonePeStatus.merchantOrderId &&
      phonePeStatus.merchantOrderId !== merchantOrderId
    ) {
      throw new ApiError(409, "PhonePe status merchant order mismatch.");
    }

    const orderState = String(phonePeStatus.state || "").toUpperCase();

    if (orderState !== "COMPLETED") {
      res.status(200).json({
        success: false,
        verified: false,
        pending: orderState !== "FAILED" && orderState !== "DECLINED",
        message:
          orderState === "FAILED" || orderState === "DECLINED"
            ? "PhonePe reports that this outlet unlock payment failed."
            : "Outlet unlock payment is not confirmed yet. Please check again.",
      });
      return;
    }

    if (Number(phonePeStatus.amount) !== OUTLET_UNLOCK_AMOUNT_PAISE) {
      throw new ApiError(409, "PhonePe payment amount does not match ₹39.");
    }

    const statusProviderOrderId = String(phonePeStatus.orderId || "").trim();

    if (
      !statusProviderOrderId ||
      (order.phonepeOrderId &&
        String(order.phonepeOrderId) !== statusProviderOrderId)
    ) {
      throw new ApiError(409, "PhonePe provider order ID mismatch.");
    }

    const transactionId = getUniqueCompletedPhonePeTransaction(
      phonePeStatus.paymentDetails,
      OUTLET_UNLOCK_AMOUNT_PAISE
    );

    const result = await grantOutletUnlock({
      uid,
      businessId: String(order.businessId || ""),
      paymentId: transactionId,
      orderId: merchantOrderId,
      providerOrderId: statusProviderOrderId,
      amount: OUTLET_UNLOCK_AMOUNT,
      currency: "INR",
      baseDiscountPercent: Number(order.baseDiscountPercent ?? 10),
      extraDiscountPercent: Number(order.extraDiscountPercent),
      totalDiscountPercent: Number(order.totalDiscountPercent ?? (Number(order.baseDiscountPercent ?? 10) + Number(order.extraDiscountPercent))),
    });

    res.json({
      success: true,
      verified: true,
      alreadyProcessed: result.alreadyProcessed,
      merchantOrderId,
      businessId: String(order.businessId || ""),
      activatedAt: result.activatedAt,
      expiresAt: result.expiresAt,
      baseDiscountPercent: Number(order.baseDiscountPercent ?? 10),
      extraDiscountPercent: Number(order.extraDiscountPercent),
      totalDiscountPercent: Number(order.totalDiscountPercent ?? (Number(order.baseDiscountPercent ?? 10) + Number(order.extraDiscountPercent))),
    });
  })
);

// PhonePe server-to-server payment callback.
// The callback triggers verification; PhonePe order status remains authoritative.
paymentRouter.post(
  "/phonepe-webhook",
  asyncHandler(async (req, res) => {
    const username = String(PHONEPE_WEBHOOK_USERNAME || "").trim();
    const password = String(PHONEPE_WEBHOOK_PASSWORD || "");

    if (!username || !password) {
      console.error("PhonePe webhook credentials are not configured.");
      throw new ApiError(503, "PhonePe webhook is not configured.");
    }

    const authorization = String(req.get("authorization") || "").trim();
    if (!authorization || !req.body || typeof req.body !== "object") {
      throw badRequest("Invalid PhonePe callback.");
    }

    let callback;
    try {
      callback = getPhonePeClient().validateCallback(
        username,
        password,
        authorization,
        JSON.stringify(req.body)
      );
    } catch {
      console.warn("PhonePe callback authentication/validation failed.");
      throw new ApiError(401, "Invalid PhonePe callback authentication.");
    }

    const eventType = Number(callback.type);
    const successEvents = new Set([0, 6]);

    if (!successEvents.has(eventType)) {
      res.status(200).json({ success: true, ignored: true });
      return;
    }

    const payload = callback.payload;
    if (!payload || String(payload.state || "").toUpperCase() !== "COMPLETED") {
      res.status(200).json({ success: true, ignored: true });
      return;
    }

    const callbackMerchantOrderId = String(payload.merchantOrderId || "").trim();
    const callbackProviderOrderId = String(payload.orderId || "").trim();
    const db = getDb();
    let merchantOrderId = callbackMerchantOrderId;

    if (merchantOrderId && !/^SBC[A-Za-z0-9]+$/.test(merchantOrderId)) {
      throw badRequest("Invalid PhonePe merchant order reference.");
    }

    if (!merchantOrderId) {
      if (!callbackProviderOrderId) {
        throw badRequest("PhonePe callback does not contain an order reference.");
      }
      const [membershipMatches, unlockMatches, offerMatches] = await Promise.all([
        db.collection("phonepeOrders")
          .where("phonepeOrderId", "==", callbackProviderOrderId)
          .limit(2)
          .get(),
        db.collection("outletUnlockOrders")
          .where("phonepeOrderId", "==", callbackProviderOrderId)
          .limit(2)
          .get(),
        db.collection("offerUnlockOrders")
          .where("phonepeOrderId", "==", callbackProviderOrderId)
          .limit(2)
          .get(),
      ]);

      const allMatches = [
        ...membershipMatches.docs,
        ...unlockMatches.docs,
        ...offerMatches.docs,
      ];

      if (allMatches.length !== 1) {
        throw new ApiError(409, "PhonePe callback order mapping is missing or ambiguous.");
      }
      merchantOrderId = allMatches[0].id;
    }

    // ₹39 outlet unlock orders use a separate collection and activation flow.

    if (merchantOrderId.startsWith("SBCO")) {
      const offerOrderRef = db.collection("offerUnlockOrders").doc(merchantOrderId);
      const offerOrderSnap = await offerOrderRef.get();

      if (!offerOrderSnap.exists) {
        throw notFound("PhonePe offer unlock order was not found.");
      }

      const offerOrder = offerOrderSnap.data() || {};
      const uid = String(offerOrder.uid || "");
      const offerId = String(offerOrder.offerId || "");
      const businessId = String(offerOrder.businessId || "");
      const base = Number(offerOrder.baseDiscountPercent);
      const extra = Number(offerOrder.extraDiscountPercent);
      const total = Number(offerOrder.totalDiscountPercent);

      if (
        !uid ||
        !offerId ||
        !businessId ||
        String(offerOrder.merchantOrderId || "") !== merchantOrderId ||
        String(offerOrder.provider || "").toLowerCase() !== "phonepe" ||
        String(offerOrder.purpose || "") !== "offer_unlock"
      ) {
        throw new ApiError(409, "PhonePe offer unlock order identity conflict.");
      }

      if (
        Number(offerOrder.amountPaise) !== OUTLET_UNLOCK_AMOUNT_PAISE ||
        String(offerOrder.currency || "").toUpperCase() !== "INR" ||
        Number(offerOrder.validityDays) !== OUTLET_UNLOCK_VALIDITY_DAYS ||
        !Number.isInteger(base) ||
        !Number.isInteger(extra) ||
        base < 0 ||
        extra <= 0 ||
        total !== base + extra ||
        total > 100
      ) {
        throw badRequest("Invalid SBC offer unlock order amount or settings.");
      }

      if (
        callbackProviderOrderId &&
        String(offerOrder.phonepeOrderId || "") !== callbackProviderOrderId
      ) {
        throw new ApiError(409, "PhonePe offer unlock provider order mapping conflict.");
      }

      const offerPhonePeStatus = await getPhonePeClient().getOrderStatus(
        merchantOrderId,
        true
      );

      if (
        offerPhonePeStatus.merchantOrderId &&
        offerPhonePeStatus.merchantOrderId !== merchantOrderId
      ) {
        throw new ApiError(409, "PhonePe status merchant order mismatch.");
      }

      if (
        String(offerPhonePeStatus.state || "").toUpperCase() !== "COMPLETED" ||
        Number(offerPhonePeStatus.amount) !== OUTLET_UNLOCK_AMOUNT_PAISE
      ) {
        res.status(200).json({ success: true, pending: true });
        return;
      }

      const providerOrderId = String(offerPhonePeStatus.orderId || "").trim();
      if (
        !providerOrderId ||
        (callbackProviderOrderId && providerOrderId !== callbackProviderOrderId) ||
        (offerOrder.phonepeOrderId &&
          String(offerOrder.phonepeOrderId) !== providerOrderId)
      ) {
        throw new ApiError(409, "PhonePe offer unlock provider order ID mismatch.");
      }

      const paymentId = getUniqueCompletedPhonePeTransaction(
        offerPhonePeStatus.paymentDetails,
        OUTLET_UNLOCK_AMOUNT_PAISE
      );

      const result = await grantOfferUnlock({
        uid,
        offerId,
        businessId,
        paymentId,
        orderId: merchantOrderId,
        providerOrderId,
        amount: OUTLET_UNLOCK_AMOUNT,
        currency: "INR",
        baseDiscountPercent: base,
        extraDiscountPercent: extra,
        totalDiscountPercent: total,
      });

      res.status(200).json({
        success: true,
        verified: true,
        merchantOrderId,
        offerId,
        alreadyProcessed: result.alreadyProcessed,
      });
      return;
    }

    if (merchantOrderId.startsWith("SBCU")) {
      const unlockOrderRef = db.collection("outletUnlockOrders").doc(merchantOrderId);
      const unlockOrderSnap = await unlockOrderRef.get();

      if (!unlockOrderSnap.exists) {
        throw notFound("PhonePe outlet unlock order was not found.");
      }

      const unlockOrder = unlockOrderSnap.data() || {};
      const uid = String(unlockOrder.uid || "");
      const businessId = String(unlockOrder.businessId || "");
      const baseDiscountPercent = Number(unlockOrder.baseDiscountPercent ?? 10);
      const extraDiscountPercent = Number(unlockOrder.extraDiscountPercent);
      const totalDiscountPercent = Number(unlockOrder.totalDiscountPercent ?? (baseDiscountPercent + extraDiscountPercent));

      if (
        !uid ||
        !businessId ||
        String(unlockOrder.merchantOrderId || "") !== merchantOrderId ||
        String(unlockOrder.provider || "").toLowerCase() !== "phonepe" ||
        String(unlockOrder.purpose || "") !== "outlet_unlock"
      ) {
        throw new ApiError(409, "PhonePe outlet unlock order identity conflict.");
      }

      if (
        Number(unlockOrder.amountPaise) !== OUTLET_UNLOCK_AMOUNT_PAISE ||
        String(unlockOrder.currency || "").toUpperCase() !== "INR" ||
        Number(unlockOrder.validityDays) !== OUTLET_UNLOCK_VALIDITY_DAYS ||
        !Number.isInteger(baseDiscountPercent) ||
        !Number.isInteger(extraDiscountPercent) ||
        baseDiscountPercent < 0 ||
        extraDiscountPercent <= 0 ||
        totalDiscountPercent !== baseDiscountPercent + extraDiscountPercent ||
        totalDiscountPercent > 100
      ) {
        throw badRequest("Invalid SBC outlet unlock order amount or settings.");
      }

      if (
        callbackProviderOrderId &&
        String(unlockOrder.phonepeOrderId || "") !== callbackProviderOrderId
      ) {
        throw new ApiError(409, "PhonePe outlet unlock provider order mapping conflict.");
      }

      const unlockPhonePeStatus = await getPhonePeClient().getOrderStatus(
        merchantOrderId,
        true
      );

      if (
        unlockPhonePeStatus.merchantOrderId &&
        unlockPhonePeStatus.merchantOrderId !== merchantOrderId
      ) {
        throw new ApiError(409, "PhonePe status merchant order mismatch.");
      }

      if (
        String(unlockPhonePeStatus.state || "").toUpperCase() !== "COMPLETED" ||
        Number(unlockPhonePeStatus.amount) !== OUTLET_UNLOCK_AMOUNT_PAISE
      ) {
        res.status(200).json({ success: true, pending: true });
        return;
      }

      const unlockProviderOrderId = String(unlockPhonePeStatus.orderId || "").trim();

      if (
        !unlockProviderOrderId ||
        (callbackProviderOrderId && unlockProviderOrderId !== callbackProviderOrderId) ||
        (unlockOrder.phonepeOrderId &&
          String(unlockOrder.phonepeOrderId) !== unlockProviderOrderId)
      ) {
        throw new ApiError(409, "PhonePe outlet unlock provider order ID mismatch.");
      }

      const unlockTransactionId = getUniqueCompletedPhonePeTransaction(
        unlockPhonePeStatus.paymentDetails,
        OUTLET_UNLOCK_AMOUNT_PAISE
      );

      const unlockResult = await grantOutletUnlock({
        uid,
        businessId,
        paymentId: unlockTransactionId,
        orderId: merchantOrderId,
        providerOrderId: unlockProviderOrderId,
        amount: OUTLET_UNLOCK_AMOUNT,
        currency: "INR",
        baseDiscountPercent,
        extraDiscountPercent,
        totalDiscountPercent,
      });

      res.status(200).json({
        success: true,
        verified: true,
        merchantOrderId,
        businessId,
        alreadyProcessed: unlockResult.alreadyProcessed,
      });
      return;
    }

    const orderRef = db.collection("phonepeOrders").doc(merchantOrderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      throw notFound("PhonePe membership order was not found.");
    }

    const order = orderSnap.data() || {};
    const uid = String(order.uid || "");
    if (!uid || String(order.merchantOrderId || "") !== merchantOrderId ||
        String(order.provider || "").toLowerCase() !== "phonepe") {
      throw new ApiError(409, "PhonePe order identity conflict.");
    }

    if (Number(order.amountPaise) !== MEMBERSHIP_AMOUNT_PAISE ||
        String(order.currency || "").toUpperCase() !== "INR") {
      throw badRequest("Invalid SBC membership order amount.");
    }

    if (callbackProviderOrderId &&
        String(order.phonepeOrderId || "") !== callbackProviderOrderId) {
      throw new ApiError(409, "PhonePe provider order mapping conflict.");
    }

    const phonePeStatus = await getPhonePeClient().getOrderStatus(
      merchantOrderId,
      true
    );

    if (phonePeStatus.merchantOrderId &&
        phonePeStatus.merchantOrderId !== merchantOrderId) {
      throw new ApiError(409, "PhonePe status merchant order mismatch.");
    }

    if (String(phonePeStatus.state || "").toUpperCase() !== "COMPLETED" ||
        Number(phonePeStatus.amount) !== MEMBERSHIP_AMOUNT_PAISE) {
      res.status(200).json({ success: true, pending: true });
      return;
    }

    const statusProviderOrderId = String(phonePeStatus.orderId || "").trim();
    if (!statusProviderOrderId ||
        (callbackProviderOrderId && statusProviderOrderId !== callbackProviderOrderId) ||
        (order.phonepeOrderId && String(order.phonepeOrderId) !== statusProviderOrderId)) {
      throw new ApiError(409, "PhonePe provider order ID mismatch.");
    }

    const transactionId = getUniqueCompletedPhonePeTransaction(
      phonePeStatus.paymentDetails
    );
    const studentSnap = await db.collection("students").doc(uid).get();
    if (!studentSnap.exists) {
      throw notFound("Student account was not found.");
    }

    const result = await grantMembership({
      uid,
      paymentProvider: "PhonePe",
      paymentId: transactionId,
      orderId: merchantOrderId,
      providerOrderId: statusProviderOrderId,
      amount: MEMBERSHIP_AMOUNT,
      currency: "INR",
      source: "phonepe_webhook",
    });

    res.status(200).json({
      success: true,
      verified: true,
      merchantOrderId,
      alreadyProcessed: result.alreadyProcessed,
    });
  })
);
