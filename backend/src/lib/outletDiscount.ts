import type { Transaction } from "firebase-admin/firestore";

import { toDate } from "./dates";
import { getDb } from "./firebase-admin";

export interface OutletDiscountResult {
  baseDiscountPercent: number;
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
  const unlockRef = db.collection("studentOutletUnlocks").doc(`${uid}_${businessId}`);
  const settingsRef = db.collection("outletPremiumSettings").doc(businessId);
  const businessRef = db.collection("businesses").doc(businessId);

  const [unlockSnap, settingsSnap, businessSnap] = await Promise.all([
    transaction.get(unlockRef),
    transaction.get(settingsRef),
    transaction.get(businessRef),
  ]);

  const settings = settingsSnap.exists ? settingsSnap.data() || {} : {};
  const businessApproved =
    businessSnap.exists &&
    String(businessSnap.data()?.status || "").toLowerCase() === "approved";

  const configuredBase = Number(settings.baseDiscountPercent ?? 10);
  const baseDiscountPercent =
    Number.isInteger(configuredBase) && configuredBase >= 0 && configuredBase <= 100
      ? configuredBase
      : 0;

  const freeResult = {
    baseDiscountPercent,
    extraDiscountPercent: 0,
    totalDiscountPercent: baseDiscountPercent,
    premiumActive: false,
  };

  if (!businessApproved || !unlockSnap.exists) return freeResult;

  const unlock = unlockSnap.data() || {};
  const paymentId = String(unlock.paymentId || "");
  const expiry = toDate(unlock.expiresAt);
  const now = new Date();

  if (
    unlock.status !== "active" ||
    unlock.uid !== uid ||
    unlock.businessId !== businessId ||
    !paymentId ||
    !expiry ||
    expiry.getTime() <= now.getTime()
  ) {
    return freeResult;
  }

  const paymentRef = db.collection("outletUnlockPayments").doc(paymentId);
  const paymentSnap = await transaction.get(paymentRef);
  if (!paymentSnap.exists) return freeResult;

  const payment = paymentSnap.data() || {};
  const paymentExpiry = toDate(payment.expiresAt);
  const paidBase = Number(unlock.baseDiscountPercent ?? payment.baseDiscountPercent ?? 10);
  const paidExtra = Number(unlock.extraDiscountPercent ?? payment.extraDiscountPercent);
  const paidTotal = Number(unlock.totalDiscountPercent ?? payment.totalDiscountPercent ?? paidBase + paidExtra);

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
    paymentExpiry.getTime() !== expiry.getTime() ||
    !Number.isInteger(paidBase) ||
    !Number.isInteger(paidExtra) ||
    paidBase < 0 ||
    paidExtra <= 0 ||
    paidBase + paidExtra > 100 ||
    paidTotal !== paidBase + paidExtra ||
    paidBase !== Number(payment.baseDiscountPercent ?? paidBase) ||
    paidExtra !== Number(payment.extraDiscountPercent ?? paidExtra)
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
