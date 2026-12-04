import type { Transaction } from "firebase-admin/firestore";
import { toDate } from "./dates";
import { getDb } from "./firebase-admin";

export interface OfferDiscountResult {
  baseDiscountPercent: number;
  extraDiscountPercent: number;
  totalDiscountPercent: number;
  premiumActive: boolean;
}

export async function getOfferDiscount(
  transaction: Transaction,
  uid: string,
  offerId: string,
  businessId: string
): Promise<OfferDiscountResult> {
  const db = getDb();
  const offerRef = db.collection("offers").doc(offerId);
  const unlockRef = db.collection("studentOfferUnlocks").doc(`${uid}_${offerId}`);

  const [offerSnap, unlockSnap] = await Promise.all([
    transaction.get(offerRef),
    transaction.get(unlockRef),
  ]);

  if (!offerSnap.exists) {
    throw new Error("Offer not found while calculating discount.");
  }

  const offer = offerSnap.data() || {};
  if (
    String(offer.businessId || "") !== businessId ||
    String(offer.status || "").toLowerCase() !== "active"
  ) {
    throw new Error("Offer is not active or does not belong to this business.");
  }

  const legacyMatch = String(offer.discount || "").match(/(\d+(?:\.\d+)?)\s*%/);
  const configuredBase = Number(
    offer.baseDiscountPercent ?? legacyMatch?.[1] ?? 0
  );
  const configuredExtra = Number(offer.extraDiscountPercent ?? 0);

  const validBase =
    Number.isInteger(configuredBase) &&
    configuredBase >= 0 &&
    configuredBase <= 100
      ? configuredBase
      : 0;

  const validExtra =
    Number.isInteger(configuredExtra) &&
    configuredExtra >= 0 &&
    validBase + configuredExtra <= 100
      ? configuredExtra
      : 0;

  const freeResult: OfferDiscountResult = {
    baseDiscountPercent: validBase,
    extraDiscountPercent: 0,
    totalDiscountPercent: validBase,
    premiumActive: false,
  };

  if (
    offer.premiumEnabled !== true ||
    validExtra <= 0 ||
    !unlockSnap.exists
  ) {
    return freeResult;
  }

  const unlock = unlockSnap.data() || {};
  const paymentId = String(unlock.paymentId || "");
  const expiry = toDate(unlock.expiresAt);

  if (
    unlock.status !== "active" ||
    unlock.uid !== uid ||
    unlock.offerId !== offerId ||
    unlock.businessId !== businessId ||
    !paymentId ||
    !expiry ||
    expiry.getTime() <= Date.now()
  ) {
    return freeResult;
  }

  const paymentRef = db.collection("offerUnlockPayments").doc(paymentId);
  const paymentSnap = await transaction.get(paymentRef);
  if (!paymentSnap.exists) return freeResult;

  const payment = paymentSnap.data() || {};
  const paymentExpiry = toDate(payment.expiresAt);
  const paidBase = Number(unlock.baseDiscountPercent);
  const paidExtra = Number(unlock.extraDiscountPercent);
  const paidTotal = Number(unlock.totalDiscountPercent);

  if (
    payment.status !== "paid" ||
    payment.uid !== uid ||
    payment.offerId !== offerId ||
    payment.businessId !== businessId ||
    payment.paymentId !== paymentId ||
    !unlock.orderId ||
    payment.orderId !== unlock.orderId ||
    Number(payment.amount) !== 39 ||
    Number(payment.amountPaise) !== 3900 ||
    String(payment.currency || "").toUpperCase() !== "INR" ||
    !payment.providerOrderId ||
    !paymentExpiry ||
    paymentExpiry.getTime() !== expiry.getTime() ||
    !Number.isInteger(paidBase) ||
    !Number.isInteger(paidExtra) ||
    !Number.isInteger(paidTotal) ||
    paidBase !== validBase ||
    paidExtra !== validExtra ||
    paidTotal !== paidBase + paidExtra ||
    paidTotal > 100
  ) {
    return freeResult;
  }

  return {
    baseDiscountPercent: paidBase,
    extraDiscountPercent: paidExtra,
    totalDiscountPercent: paidTotal,
    premiumActive: true,
  };
}
