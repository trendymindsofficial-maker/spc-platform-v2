import { FieldValue, Timestamp } from "firebase-admin/firestore";
import {
  OUTLET_UNLOCK_AMOUNT,
  OUTLET_UNLOCK_AMOUNT_PAISE,
  OUTLET_UNLOCK_VALIDITY_DAYS,
} from "../config/constants";
import { getDb } from "./firebase-admin";

export interface GrantOfferUnlockInput {
  uid: string;
  offerId: string;
  businessId: string;
  paymentId: string;
  orderId: string;
  providerOrderId: string;
  amount: number;
  currency: string;
  baseDiscountPercent: number;
  extraDiscountPercent: number;
  totalDiscountPercent: number;
}

export interface GrantOfferUnlockResult {
  alreadyProcessed: boolean;
  expiresAt: string;
  activatedAt: string;
}

export async function grantOfferUnlock(
  input: GrantOfferUnlockInput
): Promise<GrantOfferUnlockResult> {
  if (
    !input.uid ||
    !input.offerId ||
    !input.businessId ||
    !input.paymentId ||
    !input.orderId ||
    !input.providerOrderId
  ) {
    throw new Error("INVALID_OFFER_UNLOCK_PAYMENT_INPUT");
  }

  if (
    input.amount !== OUTLET_UNLOCK_AMOUNT ||
    input.currency.toUpperCase() !== "INR" ||
    !Number.isInteger(input.baseDiscountPercent) ||
    !Number.isInteger(input.extraDiscountPercent) ||
    input.baseDiscountPercent < 0 ||
    input.extraDiscountPercent <= 0 ||
    input.baseDiscountPercent + input.extraDiscountPercent > 100 ||
    input.totalDiscountPercent !==
      input.baseDiscountPercent + input.extraDiscountPercent
  ) {
    throw new Error("INVALID_OFFER_UNLOCK_PAYMENT_DETAILS");
  }

  const db = getDb();
  const orderRef = db.collection("offerUnlockOrders").doc(input.orderId);
  const paymentRef = db.collection("offerUnlockPayments").doc(input.paymentId);
  const unlockRef = db
    .collection("studentOfferUnlocks")
    .doc(`${input.uid}_${input.offerId}`);

  return db.runTransaction<GrantOfferUnlockResult>(async (transaction) => {
    const [orderSnap, paymentSnap] = await Promise.all([
      transaction.get(orderRef),
      transaction.get(paymentRef),
    ]);

    if (!orderSnap.exists) {
      throw new Error("OFFER_UNLOCK_ORDER_NOT_FOUND");
    }

    const order = orderSnap.data() || {};

    if (
      String(order.uid || "") !== input.uid ||
      String(order.offerId || "") !== input.offerId ||
      String(order.businessId || "") !== input.businessId ||
      String(order.merchantOrderId || "") !== input.orderId ||
      String(order.provider || "").toLowerCase() !== "phonepe" ||
      String(order.purpose || "") !== "offer_unlock" ||
      Number(order.amountPaise) !== OUTLET_UNLOCK_AMOUNT_PAISE ||
      String(order.currency || "").toUpperCase() !== "INR" ||
      Number(order.baseDiscountPercent) !== input.baseDiscountPercent ||
      Number(order.extraDiscountPercent) !== input.extraDiscountPercent ||
      Number(order.totalDiscountPercent) !== input.totalDiscountPercent ||
      Number(order.validityDays) !== OUTLET_UNLOCK_VALIDITY_DAYS
    ) {
      throw new Error("OFFER_UNLOCK_ORDER_DETAILS_CONFLICT");
    }

    const orderStatus = String(order.status || "").toLowerCase();

    if (paymentSnap.exists) {
      const existing = paymentSnap.data() || {};

      if (
        String(existing.uid || "") !== input.uid ||
        String(existing.offerId || "") !== input.offerId ||
        String(existing.businessId || "") !== input.businessId ||
        String(existing.orderId || "") !== input.orderId ||
        String(existing.status || "") !== "paid" ||
        String(existing.paymentId || "") !== input.paymentId
      ) {
        throw new Error("OFFER_UNLOCK_PAYMENT_RECORD_CONFLICT");
      }

      if (
        orderStatus !== "paid" ||
        String(order.phonepeTransactionId || "") !== input.paymentId
      ) {
        throw new Error("OFFER_UNLOCK_ORDER_PAYMENT_CONFLICT");
      }

      const activatedAt = existing.activatedAt?.toDate?.();
      const expiresAt = existing.expiresAt?.toDate?.();

      if (!(activatedAt instanceof Date) || !(expiresAt instanceof Date)) {
        throw new Error("OFFER_UNLOCK_PAYMENT_DATES_MISSING");
      }

      return {
        alreadyProcessed: true,
        activatedAt: activatedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
      };
    }

    if (!["initiated", "pending", "initiation_failed"].includes(orderStatus)) {
      throw new Error("OFFER_UNLOCK_ORDER_STATUS_CONFLICT");
    }

    const now = new Date();
    const expiry = new Date(
      now.getTime() + OUTLET_UNLOCK_VALIDITY_DAYS * 24 * 60 * 60 * 1000
    );

    transaction.set(paymentRef, {
      uid: input.uid,
      offerId: input.offerId,
      businessId: input.businessId,
      orderId: input.orderId,
      paymentId: input.paymentId,
      providerOrderId: input.providerOrderId,
      amount: OUTLET_UNLOCK_AMOUNT,
      amountPaise: OUTLET_UNLOCK_AMOUNT_PAISE,
      currency: "INR",
      baseDiscountPercent: input.baseDiscountPercent,
      extraDiscountPercent: input.extraDiscountPercent,
      totalDiscountPercent: input.totalDiscountPercent,
      status: "paid",
      activatedAt: Timestamp.fromDate(now),
      expiresAt: Timestamp.fromDate(expiry),
      createdAt: FieldValue.serverTimestamp(),
    });

    transaction.set(unlockRef, {
      uid: input.uid,
      offerId: input.offerId,
      businessId: input.businessId,
      status: "active",
      baseDiscountPercent: input.baseDiscountPercent,
      extraDiscountPercent: input.extraDiscountPercent,
      totalDiscountPercent: input.totalDiscountPercent,
      paymentId: input.paymentId,
      orderId: input.orderId,
      amount: OUTLET_UNLOCK_AMOUNT,
      currency: "INR",
      activatedAt: Timestamp.fromDate(now),
      expiresAt: Timestamp.fromDate(expiry),
      updatedAt: FieldValue.serverTimestamp(),
    });

    transaction.set(
      orderRef,
      {
        status: "paid",
        phonepeOrderId: input.providerOrderId,
        phonepeTransactionId: input.paymentId,
        verifiedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      alreadyProcessed: false,
      activatedAt: now.toISOString(),
      expiresAt: expiry.toISOString(),
    };
  });
}
