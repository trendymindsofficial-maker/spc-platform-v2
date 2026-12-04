import { Router } from "express";
import { FieldValue } from "firebase-admin/firestore";

import { getAdminAuth, getDb } from "../lib/firebase-admin";
import {
  asyncHandler,
  badRequest,
  forbidden,
  notFound,
} from "../lib/http";
import { currentUser, requireUser } from "../middleware/auth";
import { digitsOnly, isValidIndianMobile, normalizeMobile, toE164 } from "../lib/mobile";

export const studentRouter = Router();

/*
|--------------------------------------------------------------------------
| POST /api/student/check-mobile
|--------------------------------------------------------------------------
|
| Public. Tells the registration page whether a mobile number is already
| taken, checking both the students collection and Firebase Auth.
|
| excludeUid matters: registration calls this again *after* OTP
| verification, at which point Firebase Auth has already created a phone
| user for that number. Without the exclusion the caller would be
| reported as a duplicate of itself and could never finish signing up.
|
*/

studentRouter.post(
  "/check-mobile",
  asyncHandler(async (req, res) => {
    const mobile = digitsOnly(req.body?.mobile);

    const excludeUid =
      typeof req.body?.excludeUid === "string"
        ? req.body.excludeUid.trim()
        : "";

    if (!isValidIndianMobile(mobile)) {
      res.status(400).json({
        success: false,
        error: "Please enter a valid 10-digit Indian mobile number.",
      });

      return;
    }

    try {
      const db = getDb();

      /*
       * Both lookups are needed, and neither depends on the other, so
       * they run together. Sequentially this was two round trips on the
       * critical path before the OTP could even be requested.
       */
      const [snapshot, authUser] = await Promise.all([
        db
          .collection("students")
          .where("mobile", "==", mobile)
          .limit(10)
          .get(),

        getAdminAuth()
          .getUserByPhoneNumber(toE164(mobile))
          .catch((authError: { code?: string }) => {
            /*
             * Not found is the expected result for a new number.
             */
            if (authError?.code === "auth/user-not-found") {
              return null;
            }

            throw authError;
          }),
      ]);
      console.log("[check-mobile] Firestore matches:", snapshot.size);
console.log("[check-mobile] Firebase Auth user found:", Boolean(authUser));
console.log(
  "[check-mobile] Auth UID:",
  authUser?.uid ?? "not-found"
);
console.log(
  "[check-mobile] Auth phone matches requested:",
  authUser?.phoneNumber === toE164(mobile)
);
      if (!snapshot.empty) {
        const matchingStudent = snapshot.docs.find((item) => {
          const data = item.data();

          const studentUid =
            typeof data.uid === "string" ? data.uid : item.id;

          return !excludeUid || studentUid !== excludeUid;
        });

        if (matchingStudent) {
          res.json({
            success: true,
            exists: true,
            message: "This mobile number is already registered.",
          });

          return;
        }
      }

      /*
       * No student document. An auth account belonging to somebody else
       * still counts as taken.
       */
      if (authUser && authUser.uid !== excludeUid) {
        res.json({
          success: true,
          exists: true,
          message: "This mobile number is already registered.",
        });

        return;
      }

      res.json({ success: true, exists: false });
    } catch (error) {
      console.error("Student mobile check error:", error);

      res.status(500).json({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to check mobile number.",
      });
    }
  })
);


/*
|--------------------------------------------------------------------------
| POST /api/student/activate-free-membership
|--------------------------------------------------------------------------
|
| Activates a newly registered, OTP-verified lifetime-free student.
| Trusted membership fields are written only by the backend.
|
*/

studentRouter.post(
  "/activate-free-membership",
  requireUser,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const uid = user.uid;

    // Fetch the authoritative Firebase Auth user record.
    // Do not rely only on the phone_number claim in the ID token.
    const authUser = await getAdminAuth().getUser(uid);
    const verifiedPhone = normalizeMobile(authUser.phoneNumber || "");

    if (!isValidIndianMobile(verifiedPhone)) {
      throw forbidden("A verified Indian mobile number is required.");
    }

    const db = getDb();
    const studentRef = db.collection("students").doc(uid);

    const result = await db.runTransaction(async (tx) => {
      const studentSnap = await tx.get(studentRef);

      if (!studentSnap.exists) {
        throw notFound("Student registration was not found.");
      }

      const student = studentSnap.data() || {};
      const storedMobile = digitsOnly(String(student.mobile || ""));

      if (storedMobile !== verifiedPhone) {
        throw forbidden("Verified mobile number does not match this account.");
      }

      if (
        student.membershipType === "free_lifetime" &&
        student.membershipStatus === "active" &&
        student.status === "active" &&
        student.paymentStatus === "free" &&
        student.membershipActivationSource === "server_verified_registration" &&
        Boolean(student.freeMembershipActivatedAt) &&
        Boolean(String(student.membershipCycleId || "").trim())
      ) {
        return {
          alreadyActive: true,
          membershipCycleId: String(student.membershipCycleId).trim(),
        };
      }

      // Do not silently reactivate an inconsistent or partially modified
      // Free Lifetime account.
      if (
        student.registrationType === "free_lifetime" &&
        (
          student.status === "active" ||
          student.membershipStatus === "active" ||
          student.membershipType === "free_lifetime"
        )
      ) {
        throw forbidden(
          "Free membership record requires support verification."
        );
      }



      if (
        student.status !== "pending_payment" ||
        student.paymentStatus !== "pending" ||
        student.membershipStatus !== "pending_payment"
      ) {
        throw badRequest("Student account is not in a valid activation state.");
      }

      const cycleId = `FREE_LIFETIME_${uid}`;

      tx.set(studentRef, {
        registrationType: "free_lifetime",
        status: "active",
        membershipStatus: "active",
        paymentStatus: "free",
        membershipType: "free_lifetime",
        membershipPlan: "lifetime_free",
        membershipCycleId: cycleId,
        membershipStartDate: FieldValue.serverTimestamp(),
        freeMembershipActivatedAt: FieldValue.serverTimestamp(),
        membershipActivationSource: "server_verified_registration",
        membershipUpdatedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });

      return {
        alreadyActive: false,
        membershipCycleId: cycleId,
      };
    });

    res.json({
      success: true,
      alreadyActive: result.alreadyActive,
      membershipType: "free_lifetime",
      membershipCycleId: result.membershipCycleId,
    });
  })
);
