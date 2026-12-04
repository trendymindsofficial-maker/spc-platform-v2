import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from "@firebase/rules-unit-testing";

import {
  doc,
  setDoc,
  updateDoc,
  serverTimestamp,
} from "firebase/firestore";

import { readFileSync } from "node:fs";

const PROJECT_ID = "demo-sbc-rules";

const testEnv = await initializeTestEnvironment({
  projectId: PROJECT_ID,
  firestore: {
    rules: readFileSync("../firestore.rules", "utf8"),
  },
});

function registrationData(uid, extra = {}) {
  return {
    uid,
    fullName: "Test Student",
    mobile: "9876543210",
    email: `${uid}@example.com`,
    college: "Test College",
    course: "B.Tech",
    year: "1",
    cardNumber: `SBC-${uid}`,
    membershipStatus: "pending_payment",
    membershipPlan: "lifetime_free",
    registrationType: "free_lifetime",
    status: "pending_payment",
    phoneVerified: true,
    referralCode: uid.slice(0, 8).toUpperCase(),
    paymentStatus: "pending",
    termsAccepted: true,
    termsVersion: "1.0",
    termsAcceptedAt: serverTimestamp(),
    privacyPolicyVersion: "1.0",
    refundPolicyVersion: "1.0",
    createdAt: serverTimestamp(),
    ...extra,
  };
}

async function runTest(name, test) {
  try {
    await test();
    console.log(`PASS: ${name}`);
  } catch (error) {
    console.error(`FAIL: ${name}`);
    console.error(error.message);
    throw error;
  }
}

try {
  await runTest("Valid free registration is allowed", async () => {
    const db = testEnv.authenticatedContext("student001", {
      phone_number: "+919876543210",
    }).firestore();

    await assertSucceeds(
      setDoc(
        doc(db, "students/student001"),
        registrationData("student001")
      )
    );
  });

  await runTest("Registration with mismatched phone claim is rejected", async () => {
    const db = testEnv.authenticatedContext("student006", {
      phone_number: "+919999999999",
    }).firestore();

    await assertFails(
      setDoc(
        doc(db, "students/student006"),
        registrationData("student006")
      )
    );
  });

  await runTest("Registration without phone claim is rejected", async () => {
    const db = testEnv.authenticatedContext("student002").firestore();

    await assertFails(
      setDoc(
        doc(db, "students/student002"),
        registrationData("student002")
      )
    );
  });

  await runTest("Registration with extra field is rejected", async () => {
    const db = testEnv.authenticatedContext("student003", {
      phone_number: "+919876543210",
    }).firestore();

    await assertFails(
      setDoc(
        doc(db, "students/student003"),
        registrationData("student003", {
          isAdmin: true,
        })
      )
    );
  });

  await runTest("Client cannot create an active membership", async () => {
    const db = testEnv.authenticatedContext("student004", {
      phone_number: "+919876543210",
    }).firestore();

    await assertFails(
      setDoc(
        doc(db, "students/student004"),
        registrationData("student004", {
          status: "active",
          membershipStatus: "active",
          paymentStatus: "free",
        })
      )
    );
  });

  await runTest("Client cannot activate membership by updating fields", async () => {
    const db = testEnv.authenticatedContext("student001", {
      phone_number: "+919876543210",
    }).firestore();

    await assertFails(
      updateDoc(doc(db, "students/student001"), {
        membershipStatus: "active",
        status: "active",
        paymentStatus: "free",
        membershipType: "free_lifetime",
      })
    );
  });

  await runTest("Student cannot read another student's document", async () => {
    const db = testEnv.authenticatedContext("student005").firestore();

    const { getDoc } = await import("firebase/firestore");

    await assertFails(
      getDoc(doc(db, "students/student001"))
    );
  });

  console.log("\nAll Firestore Rules tests passed.");
} finally {
  await testEnv.cleanup();
}
