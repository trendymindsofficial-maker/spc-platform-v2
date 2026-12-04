import type { Transaction } from "firebase-admin/firestore";

import { toDate } from "./dates";
import { getDb } from "./firebase-admin";

export interface OutletDiscountResult {
  baseDiscountPercent: 10;
  extraDiscountPercent: number;
  totalDiscountPercent: number;
  premiumActive: boolean;
}

export async function getOutletDiscount(
  transaction: Transaction,
  uid: string,
  businessId: string
): Promise<OutletDiscountResult> {
  const db = getDb();

  const unlockRef = db
    .collection("studentOutletUnlocks")
    .doc(`${uid}_${businessId}`);

  const settingsRef = db
    .collection("outletPremiumSettings")
    .doc(businessId);

  const unlockSnap = await transaction.get(unlockRef);
  const settingsSnap = await transaction.get(settingsRef);

  const businessRef = db.collection("businesses").doc(businessId);
  const businessSnap = await transaction.get(businessRef);

  const baseDiscountPercent = 10 as const;

  if (
    !unlockSnap.exists ||
    !settingsSnap.exists ||
    !businessSnap.exists ||
    businessSnap.data()?.status !== "approved"
  ) {
    return {
      baseDiscountPercent,
      extraDiscountPercent: 0,
      totalDiscountPercent: baseDiscountPercent,
      premiumActive: false,
    };
  }

  const unlock = unlockSnap.data() || {};
  const settings = settingsSnap.data() || {};

  const paymentId = String(unlock.paymentId || "");
  const expiry = toDate(unlock.expiresAt);
  const now = new Date();

  if (
    unlock.status !== "active" ||
    unlock.uid !== uid ||
    unlock.businessId !== businessId ||
    settings.enabled !== true ||
    ![5, 10].includes(Number(settings.extraDiscountPercent)) ||
    Number(unlock.extraDiscountPercent) !== Number(settings.extraDiscountPercent) ||
    !paymentId ||
    !expiry ||
    expiry.getTime() <= now.getTime()
  ) {
    return {
      baseDiscountPercent,
      extraDiscountPercent: 0,
      totalDiscountPercent: baseDiscountPercent,
      premiumActive: false,
    };
  }

  const paymentRef = db.collection("outletUnlockPayments").doc(paymentId);
  const paymentSnap = await transaction.get(paymentRef);

  if (!paymentSnap.exists) {
    return {
      baseDiscountPercent,
      extraDiscountPercent: 0,
      totalDiscountPercent: baseDiscountPercent,
      premiumActive: false,
    };
  }

  const payment = paymentSnap.data() || {};
  const paymentExpiry = toDate(payment.expiresAt);

  if (
    payment.status !== "paid" ||
    payment.uid !== uid ||
    payment.businessId !== businessId ||
    payment.paymentId !== paymentId ||
    !unlock.orderId ||
    payment.orderId !== unlock.orderId ||
    Number(payment.amount) !== 39 ||
    Number(payment.amountPaise) !== 3900 ||
    String(payment.currency || "").toUpperCase() !== "INR" ||
    !payment.providerOrderId ||
    !paymentExpiry ||
    paymentExpiry.getTime() !== expiry.getTime()
  ) {
    return {
      baseDiscountPercent,
      extraDiscountPercent: 0,
      totalDiscountPercent: baseDiscountPercent,
      premiumActive: false,
    };
  }

  const extraDiscountPercent = Number(settings.extraDiscountPercent);

  return {
    baseDiscountPercent,
    extraDiscountPercent,
    totalDiscountPercent: baseDiscountPercent + extraDiscountPercent,
    premiumActive: true,
  };
}
