
import { FieldValue, Timestamp } from "firebase-admin/firestore";

import {
  MEMBERSHIP_AMOUNT,
  MEMBERSHIP_AMOUNT_PAISE,
  MEMBERSHIP_PLAN,
} from "../config/constants";
import { addOneYear, toDate } from "./dates";
import { getDb } from "./firebase-admin";

/*
|--------------------------------------------------------------------------
| MEMBERSHIP GRANTING
|--------------------------------------------------------------------------
|
| Single membership grant function for PhonePe.
|
| Each successful new payment creates one membership cycle.
| membershipCycleId = paymentId (stable and deterministic).
|
| Duplicate payment callbacks return the original cycle.
| Payment record and membership update are atomic.
|
| IMPORTANT:
| Existing legacy paid payments without membershipCycleId
| are rejected for safe manual review. Never invent a new cycle
| for a duplicate payment.
|
*/

export type PaymentSource =
  | "payment_button_webhook"
  | "checkout_verify"
  | "phonepe_status_verify"
  | "phonepe_webhook";

export interface GrantMembershipInput {
  uid: string;
  paymentId: string;
  orderId: string;
  amount: number;
  currency: string;
  source: PaymentSource;
  paymentProvider: "PhonePe";
  providerOrderId?: string;
  payerContact?: string;
  payerEmail?: string;
}

export interface GrantMembershipResult {
  alreadyProcessed: boolean;
  isRenewal: boolean;
  membershipStartDate: string | null;
  membershipExpiryDate: string | null;
  membershipCycleId: string;
}

export async function grantMembership(
  input: GrantMembershipInput
): Promise<GrantMembershipResult> {
  if (!input.uid || !input.paymentId || !input.orderId) {
    throw new Error("INVALID_MEMBERSHIP_PAYMENT_INPUT");
  }

  const db = getDb();

  const studentRef = db.collection("students").doc(input.uid);
const paymentRef = db.collection("membershipPayments").doc(input.paymentId);
const orderRef = db.collection("phonepeOrders").doc(input.orderId);
const guarded = input.source === "phonepe_status_verify" ||
  input.source === "phonepe_webhook";

if (input.paymentProvider !== "PhonePe" ||
    input.currency.toUpperCase() !== "INR" ||
    input.amount !== MEMBERSHIP_AMOUNT) {
  throw new Error("INVALID_MEMBERSHIP_PAYMENT_DETAILS");
}

return db.runTransaction<GrantMembershipResult>(async (transaction) => {
  const [paymentSnap, orderSnap, studentSnap] = await Promise.all([
    transaction.get(paymentRef),
    transaction.get(orderRef),
    transaction.get(studentRef),
  ]);

  let order: Record<string, unknown> = {};
  if (guarded) {
    if (!orderSnap.exists) throw new Error("PHONEPE_ORDER_NOT_FOUND");
    order = (orderSnap.data() || {}) as Record<string, unknown>;
    if (String(order.uid || "") !== input.uid ||
        String(order.merchantOrderId || "") !== input.orderId ||
        String(order.provider || "").toLowerCase() !== "phonepe" ||
        Number(order.amountPaise) !== MEMBERSHIP_AMOUNT_PAISE ||
        String(order.currency || "").toUpperCase() !== "INR") {
      throw new Error("PHONEPE_ORDER_DETAILS_CONFLICT");
    }
  }

  if (paymentSnap.exists) {
    const existing = paymentSnap.data() || {};
    if (existing.status !== "paid" ||
        String(existing.uid || "") !== input.uid) {
      throw new Error("PAYMENT_RECORD_CONFLICT");
    }

    const cycleId = String(existing.membershipCycleId || "");
    if (!cycleId) throw new Error("MEMBERSHIP_CYCLE_ID_MISSING");

    if (guarded) {
      if (String(existing.phonepeTransactionId || "") !== input.paymentId ||
          String(existing.phonepeMerchantOrderId || "") !== input.orderId ||
          Number(existing.amount) !== MEMBERSHIP_AMOUNT ||
          String(existing.currency || "").toUpperCase() !== "INR") {
        throw new Error("PHONEPE_PAYMENT_ORDER_CONFLICT");
      }
      const state = String(order.status || "").toLowerCase();
      const recordedTxn = String(order.phonepeTransactionId || "");
      if (state === "paid" && recordedTxn !== input.paymentId) {
        throw new Error("PHONEPE_ORDER_ALREADY_PAID_CONFLICT");
      }
      if (state !== "paid" &&
          !["initiated", "pending", "initiation_failed"].includes(state)) {
        throw new Error("PHONEPE_ORDER_STATUS_CONFLICT");
      }
      if (state !== "paid") {
        transaction.set(orderRef, {
          status: "paid",
          phonepeOrderId: input.providerOrderId || order.phonepeOrderId || null,
          phonepeTransactionId: input.paymentId,
          verifiedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
      }
    }

    const start = toDate(existing.membershipStartDate);
    const expiry = toDate(existing.membershipExpiryDate);
    return {
      alreadyProcessed: true,
      isRenewal: existing.type === "renewal",
      membershipStartDate: start?.toISOString() || null,
      membershipExpiryDate: expiry?.toISOString() || null,
      membershipCycleId: cycleId,
    };
  }

  if (!studentSnap.exists) throw new Error(`STUDENT_NOT_FOUND:${input.uid}`);
  if (guarded) {
    const state = String(order.status || "").toLowerCase();
    if (state === "paid") throw new Error("PHONEPE_ORDER_ALREADY_PAID_CONFLICT");
    if (!["initiated", "pending", "initiation_failed"].includes(state)) {
      throw new Error("PHONEPE_ORDER_STATUS_CONFLICT");
    }
  }

  const student = studentSnap.data() || {};
  const start = new Date();
  const expiry = addOneYear(start);
  const cycleId = input.paymentId;
  const isRenewal = !!toDate(student.membershipExpiryDate);

  transaction.set(studentRef, {
    status: "active",
    paymentStatus: "paid",
    membershipStatus: "active",
    membershipStartDate: Timestamp.fromDate(start),
    membershipExpiryDate: Timestamp.fromDate(expiry),
    membershipPlan: MEMBERSHIP_PLAN,
    membershipCycleId: cycleId,
    paymentAmount: input.amount,
    paymentCurrency: input.currency,
    phonepeTransactionId: input.paymentId,
    phonepeMerchantOrderId: input.orderId,
    paymentProvider: "PhonePe",
    lastMembershipPaymentId: input.paymentId,
    lastMembershipOrderId: input.orderId,
    lastMembershipPaymentAt: FieldValue.serverTimestamp(),
    paidAt: FieldValue.serverTimestamp(),
    membershipUpdatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  transaction.set(paymentRef, {
    uid: input.uid,
    type: isRenewal ? "renewal" : "registration",
    source: input.source,
    amount: input.amount,
    currency: input.currency,
    membershipCycleId: cycleId,
    phonepeTransactionId: input.paymentId,
    phonepeMerchantOrderId: input.orderId,
    paymentProvider: "PhonePe",
    membershipStartDate: Timestamp.fromDate(start),
    membershipExpiryDate: Timestamp.fromDate(expiry),
    status: "paid",
    paidAt: FieldValue.serverTimestamp(),
    verifiedAt: FieldValue.serverTimestamp(),
  });

  if (guarded) {
    transaction.set(orderRef, {
      status: "paid",
      phonepeOrderId: input.providerOrderId || order.phonepeOrderId || null,
      phonepeTransactionId: input.paymentId,
      verifiedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  }

  return {
    alreadyProcessed: false,
    isRenewal,
    membershipStartDate: start.toISOString(),
    membershipExpiryDate: expiry.toISOString(),
    membershipCycleId: cycleId,
  };
});
}
