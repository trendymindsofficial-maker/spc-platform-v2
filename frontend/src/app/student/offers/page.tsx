"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { auth, db } from "@/lib/firebase";
import { apiFetch } from "@/lib/api";

import { onAuthStateChanged, signOut } from "firebase/auth";

import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  where,
} from "firebase/firestore";


interface Offer {
  id: string;
  title?: string;
  discount?: string;
  baseDiscountPercent?: number;
  extraDiscountPercent?: number;
  totalDiscountPercent?: number;
  premiumEnabled?: boolean;
  premiumUnlockAmount?: number;
  premiumValidityDays?: number;
  freeOfferText?: string;
  premiumOfferText?: string;
  description?: string;
  category?: string;
  image?: string;
  desktopImage?: string;
  mobileImage?: string;
  displayPriority?: number | null;
  googleReviewLink?: string;

  businessId?: string;
  businessName?: string;
  businessMobile?: string;
  businessAddress?: string;

  status?: string;
}

interface BusinessInfo {
  businessId: string;
  businessName: string;
}

const MAX_REDEMPTIONS = 6;

const OFFER_ORDER_SESSION_KEY = "sbc_offer_order_seed";

const getOfferOrderSeed = () => {
  if (typeof window === "undefined") {
    return 1;
  }

  const existing =
    window.sessionStorage.getItem(
      OFFER_ORDER_SESSION_KEY
    );

  if (existing) {
    const parsed = Number(existing);

    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  let seed = Date.now();

  try {
    const values = new Uint32Array(1);
    window.crypto.getRandomValues(values);
    seed = values[0];
  } catch {
    seed = Date.now() + Math.floor(Math.random() * 1000000);
  }

  window.sessionStorage.setItem(
    OFFER_ORDER_SESSION_KEY,
    String(seed)
  );

  return seed;
};

const seededShuffle = <T,>(
  input: T[],
  seed: number
): T[] => {
  const result = [...input];
  let state = seed >>> 0;

  const random = () => {
    state += 0x6D2B79F5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }

  return result;
};

export default function StudentOffers() {
  const router = useRouter();

  const offerUnlockVerifiedRef = useRef<string | null>(null);

  const [unlockPaymentMessage, setUnlockPaymentMessage] = useState("");
  const [unlockPaymentStatus, setUnlockPaymentStatus] = useState<"success" | "pending" | "failed" | "">("");
  const [unlockVerifying, setUnlockVerifying] = useState(false);
  const [offerPremiumStatuses, setOfferPremiumStatuses] = useState<Record<string, {
    premiumActive: boolean;
    expiresAt: string | null;
  }>>({});
  const [unlockingOfferId, setUnlockingOfferId] = useState<string | null>(null);

  const [offers, setOffers] =
    useState<Offer[]>([]);

  const [categories, setCategories] =
    useState<string[]>([]);

  const [usageCounts, setUsageCounts] =
    useState<Record<string, number>>({});

  const [loading, setLoading] =
    useState(true);

  const [search, setSearch] =
    useState("");

  const [category, setCategory] =
    useState("All");


  /*
   * ==========================================
   * REDEMPTION STATES
   * ==========================================
   */

  const [selectedOffer, setSelectedOffer] =
    useState<Offer | null>(null);

  const [pendingOffer, setPendingOffer] =
    useState<Offer | null>(null);

  const [approvedOffer, setApprovedOffer] =
    useState<Offer | null>(null);

  const [rejectedOffer, setRejectedOffer] =
    useState<Offer | null>(null);

  /*
   * ==========================================
   * FULL OFFER DETAILS MODAL
   * ==========================================
   */

  const [detailsOffer, setDetailsOffer] =
    useState<Offer | null>(null);

  const [showLimitPopup, setShowLimitPopup] =
  useState(false);

  const [pendingRequestId, setPendingRequestId] =
    useState<string | null>(null);

  const [redeemLoading, setRedeemLoading] =
    useState(false);

  /*
   * ==========================================
   * BUSINESS VERIFICATION
   * ==========================================
   */

  const [showVerificationModal, setShowVerificationModal] =
    useState(false);

  const [scannerOpen, setScannerOpen] =
    useState(false);

  const [businessIdInput, setBusinessIdInput] =
    useState("");

  const [verifiedBusiness, setVerifiedBusiness] =
    useState<BusinessInfo | null>(null);

  const [verificationLoading, setVerificationLoading] =
    useState(false);

  const [verificationError, setVerificationError] =
    useState("");

  const [scannerError, setScannerError] =
    useState("");

  /*
   * ==========================================
   * AUTH + LOAD DATA
   * ==========================================
   */

  useEffect(() => {
    const unsubscribe =
      onAuthStateChanged(
        auth,
        async (user) => {
          if (!user) {
            router.replace(
              "/student/login"
            );

            return;
          }

          try {
            await Promise.all([
              loadOffers(),
              loadCategories(),
              loadOfferPremiumStatus().catch((error) =>
                console.error("Offer premium status loading error:", error)
              ),
            ]);

            await loadBusinessUsage(
              user.uid
            );
          } catch (error) {
            console.error(
              "Student offers loading error:",
              error
            );
          } finally {
            setLoading(false);
          }
        }
      );

    return () =>
      unsubscribe();
  }, [router]);

  /*
   * ==========================================
   * RESET OFFER UNLOCK LOADING AFTER RETURN
   * ==========================================
   *
   * Mobile browsers may restore this page from the
   * back/forward cache after the student returns from
   * the payment gateway. React state is restored too,
   * so clear the stale Processing state on pageshow.
   */

  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setUnlockingOfferId(null);
      }
    };

    window.addEventListener("pageshow", handlePageShow);

    return () => {
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, []);

  /*
   * ==========================================
   * OFFER PREMIUM PAYMENT VERIFICATION
   * ==========================================
   */

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const merchantOrderId = params.get("offerUnlockOrderId");

    if (!merchantOrderId || offerUnlockVerifiedRef.current === merchantOrderId) return;

    offerUnlockVerifiedRef.current = merchantOrderId;
    let cancelled = false;
    setUnlockVerifying(true);
    setUnlockPaymentMessage("Verifying your ₹39 offer Premium payment...");

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (!user) {
        router.replace("/student/login");
        return;
      }

      try {
        const token = await user.getIdToken();
        const response = await apiFetch("/api/payment/offer-unlock/verify", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ merchantOrderId }),
        });
        const result = await response.json().catch(() => ({}));

        if (!response.ok || !result?.success) {
          throw new Error(result?.error || result?.message || "Payment verification is not complete.");
        }
        if (cancelled) return;

        setUnlockPaymentStatus("success");
        setUnlockPaymentMessage("Payment successful! Premium discount is active for this offer for 30 days.");
        await loadOfferPremiumStatus();
        router.replace("/student/offers");
      } catch (error) {
        if (cancelled) return;
        console.error("Offer Premium payment verification failed:", error);
        setUnlockPaymentStatus("failed");
        setUnlockPaymentMessage(error instanceof Error ? error.message : "Unable to verify payment.");
      } finally {
        if (!cancelled) setUnlockVerifying(false);
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [router]);

  /*
   * ==========================================
   * REAL-TIME REDEMPTION STATUS
   * ==========================================
   *
   * When student creates a request:
   *
   * pendingRequestId = document ID
   *
   * Student listens to:
   *
   * redemptionRequests/{pendingRequestId}
   *
   * Business Approve:
   *
   * pending -> approved
   *
   * Student immediately sees Approved.
   * ==========================================
   */

  useEffect(() => {
    if (
      !pendingRequestId
    ) {
      return;
    }

    const requestRef =
      doc(
        db,
        "redemptionRequests",
        pendingRequestId
      );

    const unsubscribe =
      onSnapshot(
        requestRef,
        (snapshot) => {
          if (
            !snapshot.exists()
          ) {
            return;
          }

          const data =
            snapshot.data();

          const status =
            String(
              data.status ||
              "pending"
            );

          /*
           * ======================================
           * APPROVED
           * ======================================
           */

          if (
            status ===
            "approved"
          ) {

            const approvedBusinessName =
              data.businessName ||
              pendingOffer?.businessName ||
              "SBC Partner Business";

            const appliedDiscount = Number(
              data.appliedDiscountPercent ??
              data.baseDiscountPercent ??
              pendingOffer?.totalDiscountPercent ??
              0
            );

            const baseDiscount = Number(
              data.baseDiscountPercent ??
              pendingOffer?.baseDiscountPercent ??
              appliedDiscount
            );

            const extraDiscount = Number(
              data.extraDiscountPercent ??
              pendingOffer?.extraDiscountPercent ??
              0
            );

            const approvedOfferData: Offer = {
              ...(pendingOffer || {
                id: data.offerId || "",
                title: data.offerTitle || "SBC Offer",
                businessId: data.businessId || "",
              }),
              businessName: approvedBusinessName,
              discount: appliedDiscount > 0
                ? `${appliedDiscount}% OFF`
                : pendingOffer?.discount || data.offerDiscount || "",
              baseDiscountPercent: baseDiscount,
              extraDiscountPercent: extraDiscount,
              totalDiscountPercent: appliedDiscount,
              premiumEnabled: data.premiumActive === true,
            };

            setApprovedOffer(
              approvedOfferData
            );

            setPendingOffer(
              null
            );

            setPendingRequestId(
              null
            );

            /*
             * Reload usage.
             *
             * NOTE:
             * Actual usage document creation
             * will be handled in the next step.
             */

            if (
              auth.currentUser
            ) {
              loadBusinessUsage(
                auth.currentUser.uid
              );
            }

            return;
          }

          /*
           * ======================================
           * REJECTED
           * ======================================
           */

          if (
            status ===
            "rejected"
          ) {

            const rejectedOfferData: Offer =
              pendingOffer || {
                id:
                  data.offerId ||
                  "",
                title:
                  data.offerTitle ||
                  "SBC Offer",
                discount:
                  data.offerDiscount ||
                  "",
                businessId:
                  data.businessId ||
                  "",
                businessName:
                  data.businessName ||
                  "SBC Partner Business",
              };

            setRejectedOffer(
              rejectedOfferData
            );

            setPendingOffer(
              null
            );

            setPendingRequestId(
              null
            );

            return;
          }
        },
        (error) => {
          console.error(
            "Redemption realtime listener error:",
            error
          );
        }
      );

    return () =>
      unsubscribe();
  }, [
    pendingRequestId,
    pendingOffer,
  ]);

  /*
   * ==========================================
   * LOAD OFFERS
   * ==========================================
   */

  const loadOfferPremiumStatus = async () => {
    const user = auth.currentUser;
    if (!user) return;

    const token = await user.getIdToken();
    const response = await apiFetch("/api/payment/offer-unlock/status", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const result = await response.json();

    if (!response.ok || !result.success) {
      throw new Error(result.message || result.error || "Unable to load offer Premium status.");
    }

    const mapped: Record<string, { premiumActive: boolean; expiresAt: string | null }> = {};
    for (const unlock of result.unlocks || []) {
      if (unlock.offerId) {
        mapped[unlock.offerId] = {
          premiumActive: Boolean(unlock.premiumActive),
          expiresAt: unlock.expiresAt || null,
        };
      }
    }
    setOfferPremiumStatuses(mapped);
  };

  const unlockOfferPremium = async (offerId: string) => {
    const user = auth.currentUser;
    if (!user) {
      router.replace("/student/login");
      return;
    }

    try {
      setUnlockingOfferId(offerId);
      const token = await user.getIdToken();
      const response = await apiFetch("/api/payment/offer-unlock/create-order", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ offerId }),
      });
      const result = await response.json();

      if (!response.ok || !result.success || !result.redirectUrl) {
        throw new Error(result.message || result.error || "Unable to start payment.");
      }
      window.location.assign(result.redirectUrl);
    } catch (error) {
      console.error("Offer Premium unlock error:", error);
      alert(error instanceof Error ? error.message : "Unable to start payment.");
      setUnlockingOfferId(null);
    }
  };

  const loadOffers = async () => {
    try {
      const offerQuery =
        query(
          collection(
            db,
            "offers"
          ),
          where(
            "status",
            "==",
            "active"
          )
        );

      const offerSnap =
        await getDocs(
          offerQuery
        );

      const businessSnap =
        await getDocs(
          collection(
            db,
            "businesses"
          )
        );

      const businessMap =
        new Map<
          string,
          {
            name: string;
            mobile: string;
            address: string;
            googleReviewLink: string;
          }
        >();

      businessSnap.docs.forEach(
        (businessDoc) => {
          const data =
            businessDoc.data();

          businessMap.set(
            businessDoc.id,
            {
              name:
                data.businessName ||
                "",

              mobile:
                data.mobile ||
                data.phone ||
                data.businessMobile ||
                data.ownerMobile ||
                "",

              address:
                data.address ||
                data.businessAddress ||
                data.location ||
                data.fullAddress ||
                "",

              googleReviewLink:
                data.googleReviewLink ||
                data.googleReviewUrl ||
                data.googleReview ||
                "",
            }
          );
        }
      );

      const data: Offer[] =
        offerSnap.docs.map(
          (item) => {
            const offerData =
              item.data();

            const businessId =
              String(
                offerData.businessId ||
                ""
              );

            const business =
              businessMap.get(
                businessId
              );

            return {
              id:
                item.id,

              title:
                offerData.title ||
                "",

              discount:
                offerData.discount ||
                "",

              baseDiscountPercent:
                Number(offerData.baseDiscountPercent ?? String(offerData.discount || "").match(/\\d+(?:\\.\\d+)?/)?.[0] ?? 0),
              extraDiscountPercent: Number(offerData.extraDiscountPercent || 0),
              totalDiscountPercent: Number(
                offerData.totalDiscountPercent ??
                (Number(offerData.baseDiscountPercent || 0) + Number(offerData.extraDiscountPercent || 0))
              ),
              premiumEnabled: offerData.premiumEnabled === true,
              premiumUnlockAmount: Number(offerData.premiumUnlockAmount || 39),
              premiumValidityDays: Number(offerData.premiumValidityDays || 30),

              description:
                offerData.description ||
                "",

              category:
                offerData.category ||
                "Other",

              image:
                offerData.image ||
                offerData.imageUrl ||
                "",
              desktopImage:
                offerData.desktopImage ||
                offerData.image ||
                offerData.imageUrl ||
                "",
              mobileImage:
                offerData.mobileImage ||
                offerData.image ||
                offerData.imageUrl ||
                "",

              displayPriority:
                [1, 2, 3].includes(
                  Number(offerData.displayPriority)
                )
                  ? Number(offerData.displayPriority)
                  : null,

              googleReviewLink:
                offerData.googleReviewLink ||
                business?.googleReviewLink ||
                "",

              businessId,

              businessName:
                offerData.businessName ||
                business?.name ||
                "SBC Partner Business",

              businessMobile:
                offerData.businessMobile ||
                business?.mobile ||
                "",

              businessAddress:
                offerData.businessAddress ||
                offerData.address ||
                business?.address ||
                "",

              status:
                offerData.status ||
                "active",
            };
          }
        );

      setOffers(
        data
      );

    } catch (error) {
      console.error(
        "Offer loading error:",
        error
      );

      setOffers([]);
    }
  };

  /*
   * ==========================================
   * FIND STUDENT IDS
   * ==========================================
   */

  const findStudentIds =
    async (
      studentUid: string
    ) => {
      // businessStudentUsage uses Firebase Auth UID,
      // not the Firestore student profile document ID.
      return [studentUid];
    };

  /*
   * ==========================================
   * LOAD BUSINESS USAGE
   * ==========================================
   */

  const loadBusinessUsage =
    async (
      studentUid: string
    ) => {

      try {

        const canonicalStudentSnap = await getDoc(
          doc(db, "students", studentUid)
        );

        if (!canonicalStudentSnap.exists()) {
          console.error("Canonical student document not found.");
          setUsageCounts({});
          return;
        }

        const currentCycleId = String(
          canonicalStudentSnap.data().membershipCycleId || ""
        ).trim();

        if (!currentCycleId) {
          console.error("Current membership cycle ID is missing.");
          setUsageCounts({});
          return;
        }

        const studentIds =
          await findStudentIds(
            studentUid
          );

        const offerQuery =
          query(
            collection(
              db,
              "offers"
            ),
            where(
              "status",
              "==",
              "active"
            )
          );

        const offerSnap =
          await getDocs(
            offerQuery
          );

        const businessIds =
          new Set<string>();

        offerSnap.docs.forEach(
          (offerDoc) => {

            const data =
              offerDoc.data();

            const businessId =
              String(
                data.businessId ||
                ""
              );

            if (
              businessId
            ) {
              businessIds.add(
                businessId
              );
            }

          }
        );

        const counts: Record<
          string,
          number
        > = {};

        for (
          const businessId of businessIds
        ) {

          let highestCount =
            0;

          for (
            const studentId of studentIds
          ) {

            try {

              const usageRef =
                doc(
                  db,
                  "businessStudentUsage",
                  `${businessId}_${studentId}`
                );

              const usageSnap =
                await getDoc(
                  usageRef
                );

              if (
                usageSnap.exists()
              ) {

                const data =
                  usageSnap.data();

                if (
                  String(data.membershipCycleId || "").trim() !==
                  currentCycleId
                ) {
                  continue;
                }

                const count =
                  Number(
                    data.count ||
                    0
                  );

                if (
                  count >
                  highestCount
                ) {
                  highestCount =
                    count;
                }

              }

            } catch (error) {

              console.error(
                "BUSINESS USAGE FIREBASE DEBUG:",
                {
                  businessId,
                  studentId,
                  documentPath: `businessStudentUsage/${businessId}_${studentId}`,
                  errorCode: (error as { code?: string })?.code,
                  errorMessage: (error as { message?: string })?.message,
                  fullError: error,
                }
              );

            }

          }

          if (
            highestCount >
            0
          ) {

            counts[
              businessId
            ] =
              Math.min(
                highestCount,
                MAX_REDEMPTIONS
              );

          }

        }

        /*
         * Legacy redemption fallback
         */

        const legacyCounts: Record<
          string,
          number
        > = {};

        const redemptionDocs =
          new Map<
            string,
            any
          >();

        for (
          const studentId of studentIds
        ) {

          try {

            const redemptionQuery =
              query(
                collection(
                  db,
                  "redemptions"
                ),
                where(
                  "studentId",
                  "==",
                  studentId
                )
              );

            const redemptionSnap =
              await getDocs(
                redemptionQuery
              );

            redemptionSnap.docs.forEach(
              (redemptionDoc) => {

                redemptionDocs.set(
                  redemptionDoc.id,
                  redemptionDoc.data()
                );

              }
            );

          } catch (error) {

            console.error(
              "Legacy redemption query error:",
              error
            );

          }

        }

        redemptionDocs.forEach(
          (data) => {

            if (
              String(data.membershipCycleId || "").trim() !==
                currentCycleId ||
              data.status !== "redeemed"
            ) {
              return;
            }

            const businessId =
              String(
                data.businessId ||
                ""
              );

            if (
              !businessId
            ) {
              return;
            }

            legacyCounts[
              businessId
            ] =
              (
                legacyCounts[
                  businessId
                ] ||
                0
              ) + 1;

          }
        );

        Object.keys(
          legacyCounts
        ).forEach(
          (businessId) => {

            if (
              counts[
                businessId
              ] === undefined
            ) {

              counts[
                businessId
              ] =
                Math.min(
                  legacyCounts[
                    businessId
                  ],
                  MAX_REDEMPTIONS
                );

            }

          }
        );

        setUsageCounts(
          counts
        );

      } catch (error) {

        console.error(
          "Business usage loading error:",
          error
        );

        setUsageCounts(
          {}
        );

      }

    };

  /*
   * ==========================================
   * LOAD CATEGORIES
   * ==========================================
   */

  const loadCategories =
    async () => {

      try {

        const snap =
          await getDocs(
            collection(
              db,
              "categories"
            )
          );

        const data =
          snap.docs
            .map(
              (item) =>
                item.data()
            )
            .filter(
              (item: any) =>
                item.status !==
                "inactive"
            )
            .map(
              (item: any) =>
                item.name
            )
            .filter(Boolean);

        setCategories(
          Array.from(
            new Set(data)
          ) as string[]
        );

      } catch (error) {

        console.error(
          "Category loading error:",
          error
        );

      }

    };

  /*
   * ==========================================
   * FILTER OFFERS
   * ==========================================
   */

  const filteredOffers =
    useMemo(() => {

      let list =
        [...offers];

      if (
        category !==
        "All"
      ) {

        list =
          list.filter(
            (offer) =>
              offer.category ===
              category
          );

      }

      const searchText =
        search
          .trim()
          .toLowerCase();

      if (
        searchText
      ) {

        list =
          list.filter(
            (offer) =>
              offer.title
                ?.toLowerCase()
                .includes(
                  searchText
                ) ||

              offer.businessName
                ?.toLowerCase()
                .includes(
                  searchText
                ) ||

              offer.category
                ?.toLowerCase()
                .includes(
                  searchText
                )
          );

      }

      /*
       * DISPLAY ORDER
       *
       * If no priority (1/2/3) is configured in Admin,
       * every offer is randomized.
       *
       * If Admin has configured priorities, those offers
       * always occupy the first 3 positions in priority
       * order. Every other offer is randomized after them.
       *
       * This is applied AFTER category/search filtering, so
       * category pages follow the exact same rule.
       */
      const prioritized = list
        .filter((offer) =>
          [1, 2, 3].includes(
            Number(offer.displayPriority)
          )
        )
        .sort(
          (a, b) =>
            Number(a.displayPriority) -
            Number(b.displayPriority)
        );

      const randomOffers = list.filter(
        (offer) =>
          ![1, 2, 3].includes(
            Number(offer.displayPriority)
          )
      );

      const seed = getOfferOrderSeed();
      const randomized = seededShuffle(
        randomOffers,
        seed
      );

      return [
        ...prioritized,
        ...randomized,
      ];

    }, [
      offers,
      search,
      category,
    ]);

  /*
   * ==========================================
   * CALL BUSINESS
   * ==========================================
   */

  
const openOfferDetails = (offer: Offer) => {
  const usedCount = offer.businessId
    ? getUsageCount(offer.businessId)
    : 0;

  setDetailsOffer(offer);
  setShowLimitPopup(
    usedCount >= MAX_REDEMPTIONS &&
      Boolean(offer.businessId)
  );
};

const closeOfferDetails = () => {
  setShowLimitPopup(false);
  setDetailsOffer(null);
};


  const callBusiness =
    (
      offer: Offer
    ) => {

      const phone =
        offer.businessMobile ||
        "";

      if (!phone) {

        alert(
          "📞 Business phone number is not available."
        );

        return;
      }

      window.location.href =
        `tel:${phone}`;

    };

  /*
   * ==========================================
   * GET USAGE
   * ==========================================
   */

  const getUsageCount =
    (
      businessId?: string
    ) => {

      if (
        !businessId
      ) {
        return 0;
      }

      return usageCounts[
        businessId
      ] || 0;

    };

  /*
   * ==========================================
   * OPEN REDEEM
   * ==========================================
   */

  const openRedeemVerification =
    (
      offer: Offer
    ) => {

      if (
        !offer.businessId
      ) {

        alert(
          "❌ Business information is missing for this offer."
        );

        return;
      }

      const usedCount =
        getUsageCount(
          offer.businessId
        );

      // SBC RULE:
      // One student can redeem from one business a maximum
      // of 4 times in total, regardless of which offer is selected.
      if (usedCount >= MAX_REDEMPTIONS) {
        alert(
          `🚫 Redemption limit reached. You can redeem from "${offer.businessName || "this business"}" only 4 times in total.`
        );
        return;
      }

      setSelectedOffer(
        offer
      );

      setVerifiedBusiness(
        null
      );

      setBusinessIdInput(
        ""
      );

      setVerificationError(
        ""
      );

      setScannerError(
        ""
      );

      setShowVerificationModal(
        true
      );

    };

  /*
   * ==========================================
   * EXTRACT BUSINESS ID FROM QR
   * ==========================================
   */

  const extractBusinessIdFromQr =
    (
      decodedText: string
    ) => {

      const value =
        decodedText.trim();

      try {

        const parsed =
          JSON.parse(
            value
          );

        if (
          parsed?.type ===
            "SBC_BUSINESS" &&
          parsed?.businessId
        ) {

          return String(
            parsed.businessId
          ).trim();

        }

      } catch {
        /*
         * Plain text QR fallback.
         */
      }

      if (
        value
          .toUpperCase()
          .startsWith(
            "SBC-BIZ-"
          )
      ) {
        return value;
      }

      return "";

    };

  /*
   * ==========================================
   * VERIFY BUSINESS ID
   * ==========================================
   */

  const verifyBusinessId =
    async (
      enteredBusinessId: string
    ) => {

      if (
        !selectedOffer
      ) {
        return;
      }

      const cleanBusinessId =
        enteredBusinessId
          .trim();

      if (
        !cleanBusinessId
      ) {

        setVerificationError(
          "Please enter a Business ID."
        );

        return;
      }

      if (
        !selectedOffer.businessId
      ) {

        setVerificationError(
          "Offer business information is missing."
        );

        return;
      }

      try {

        setVerificationLoading(
          true
        );

        setVerificationError(
          ""
        );

        const businessQuery =
          query(
            collection(
              db,
              "businesses"
            ),
            where(
              "businessId",
              "==",
              cleanBusinessId
            )
          );

        const businessSnap =
          await getDocs(
            businessQuery
          );

        if (
          businessSnap.empty
        ) {

          setVerifiedBusiness(
            null
          );

          setVerificationError(
            "❌ Invalid Business ID. Please check the ID and try again."
          );

          return;
        }

        const businessDoc =
          businessSnap.docs[0];

        const businessData =
          businessDoc.data();

        const actualBusinessId =
          businessDoc.id;

        if (
          actualBusinessId !==
          selectedOffer.businessId
        ) {

          setVerifiedBusiness(
            null
          );

          setVerificationError(
            `❌ This Business QR/ID belongs to "${businessData.businessName || "another business"}", not "${selectedOffer.businessName || "this offer's business"}".`
          );

          return;
        }

        setVerifiedBusiness({
          businessId:
            actualBusinessId,

          businessName:
            businessData.businessName ||
            selectedOffer.businessName ||
            "SBC Partner Business",
        });

      } catch (error) {

        console.error(
          "Business verification error:",
          error
        );

        setVerificationError(
          "❌ Unable to verify business. Please try again."
        );

      } finally {

        setVerificationLoading(
          false
        );

      }

    };

  /*
   * ==========================================
   * START QR SCANNER
   * ==========================================
   */

  const startScanner =
    async () => {

      setScannerError(
        ""
      );

      setScannerOpen(
        true
      );

      setTimeout(
        async () => {

          try {

            const { Html5Qrcode } = await import("html5-qrcode");

            const scanner =
              new Html5Qrcode(
                "sbc-business-qr-reader"
              );

            await scanner.start(
              {
                facingMode:
                  "environment",
              },
              {
                fps: 10,
                qrbox: {
                  width: 250,
                  height: 250,
                },
                aspectRatio: 1,
              },
              async (
                decodedText
              ) => {

                try {

                  await scanner.stop();

                } catch {}

                try {

                  scanner.clear();

                } catch {}

                setScannerOpen(
                  false
                );

                const businessId =
                  extractBusinessIdFromQr(
                    decodedText
                  );

                if (
                  !businessId
                ) {

                  setScannerError(
                    "❌ This is not a valid SBC Business QR."
                  );

                  return;
                }

                await verifyBusinessId(
                  businessId
                );

              },
              () => {}
            );

          } catch (error) {

            console.error(
              "QR scanner error:",
              error
            );

            setScannerError(
              "❌ Camera could not be opened. Please allow camera permission or use Business ID."
            );

          }

        },
        300
      );

    };

  /*
   * ==========================================
   * CLOSE SCANNER
   * ==========================================
   */

  const closeScanner =
    () => {
      setScannerOpen(
        false
      );
    };

  /*
   * ==========================================
   * REDEEM MY BENEFIT
   * ==========================================
   */

  const redeemMyBenefit =
    async () => {

      // Prevent rapid repeat submissions from the same UI.
      if (redeemLoading) {
        return;
      }

      if (
        !auth.currentUser
      ) {

        alert(
          "Please login again."
        );

        router.replace(
          "/student/login"
        );

        return;
      }

      if (
        !selectedOffer
      ) {
        return;
      }

      if (
        !verifiedBusiness
      ) {

        alert(
          "Please verify the business first."
        );

        return;
      }

      if (
        verifiedBusiness.businessId !==
        selectedOffer.businessId
      ) {

        alert(
          "❌ Business verification does not match this offer."
        );

        return;
      }

      const usedCount =
        getUsageCount(
          selectedOffer.businessId
        );

      // Re-check immediately before creating the request.
      // This prevents an old/open modal from bypassing the 4-use limit.
      if (usedCount >= MAX_REDEMPTIONS) {
        alert(
          `🚫 Redemption limit reached. You can redeem from "${selectedOffer.businessName || "this business"}" only 4 times in total.`
        );

        setShowVerificationModal(false);
        setSelectedOffer(null);
        setVerifiedBusiness(null);

        if (auth.currentUser) {
          await loadBusinessUsage(
            auth.currentUser.uid
          );
        }

        return;
      }

      try {

        setRedeemLoading(
          true
        );

        const studentUid =
          auth.currentUser.uid;

        /*
         * LOAD STUDENT
         */

        let studentName =
          "SBC Student";

        let studentCardNumber =
          "";

        try {

          const studentRef =
            doc(
              db,
              "students",
              studentUid
            );

          const studentSnap =
            await getDoc(
              studentRef
            );

          if (
            studentSnap.exists()
          ) {

            const studentData =
              studentSnap.data();

            studentName =
              studentData.name ||
              studentData.fullName ||
              studentData.studentName ||
              "SBC Student";

            studentCardNumber =
              studentData.cardNumber ||
              studentData.studentCardNumber ||
              "";

          }

          // Some student profiles are stored under a different document ID.
          // Use the UID field lookup before falling back to a generic name/card.
          if (!studentCardNumber || studentName === "SBC Student") {
            const studentQuery = query(
              collection(db, "students"),
              where("uid", "==", studentUid)
            );
            const studentQuerySnap = await getDocs(studentQuery);
            const completeProfile = studentQuerySnap.docs.find((studentDoc) => {
              const data = studentDoc.data();
              return Boolean(data.fullName && data.cardNumber);
            }) || studentQuerySnap.docs[0];
            if (completeProfile) {
              const data = completeProfile.data();
              studentName = data.fullName || data.name || data.studentName || studentName;
              studentCardNumber = data.cardNumber || data.studentCardNumber || studentCardNumber;
            }
          }

        } catch (error) {

          console.error(
            "Student profile loading error:",
            error
          );

        }

        /*
         * ========================================
         * CREATE PENDING REQUEST
         * ========================================
         *
         * IMPORTANT:
         *
         * The secure server API returns the request ID.
         *
         * We save it in pendingRequestId
         * so Student can listen in real-time.
         * ========================================
         */

        const idToken =
          await auth.currentUser.getIdToken();

        // Keep the same key if this exact attempt must be retried.
        const attemptStorageKey =
          `sbc_redemption_attempt_${studentUid}_${selectedOffer.businessId}_${selectedOffer.id}`;

        let idempotencyKey =
          window.localStorage.getItem(attemptStorageKey);

        if (!idempotencyKey) {
          idempotencyKey = window.crypto.randomUUID();
          window.localStorage.setItem(
            attemptStorageKey,
            idempotencyKey
          );
        }

        const response = await apiFetch(
          "/api/redemption/create",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              businessId:
                selectedOffer.businessId,
              businessName:
                verifiedBusiness.businessName,
              businessVerificationId:
                verifiedBusiness.businessId,
              offerId:
                selectedOffer.id,
              offerTitle:
                selectedOffer.title ||
                "SBC Offer",
              offerDiscount:
                selectedOffer.discount ||
                "",
              idempotencyKey,
            }),
          }
        );

        const result =
          await response.json().catch(() => ({}));

        if (!response.ok || !result?.success) {
          throw new Error(
            result?.error ||
              "Unable to send redemption request."
          );
        }

        // The server has confirmed the result; the next intentional attempt
        // should receive a fresh key.
        window.localStorage.removeItem(attemptStorageKey);

        /* Save a local coupon index for the student dashboard. The request itself
         * remains server-created; status is always refreshed from Firestore. */
        const couponRequestId = String(result.requestId || "");
        if (couponRequestId) {
          try {
            const storageKey = `sbc_redemption_coupons_${studentUid}`;
            const rawCoupons = window.localStorage.getItem(storageKey);
            const existingCoupons = rawCoupons ? JSON.parse(rawCoupons) : [];
            const coupon = {
              requestId: couponRequestId,
              studentUid,
              studentName,
              cardNumber: studentCardNumber,
              businessName: verifiedBusiness.businessName || selectedOffer.businessName || "SBC Partner Business",
              offerTitle: selectedOffer.title || "SBC Offer",
              offerDiscount: result.appliedDiscountPercent != null
                ? `${Number(result.appliedDiscountPercent)}% OFF`
                : selectedOffer.discount || "",
              appliedDiscountPercent: result.appliedDiscountPercent ?? null,
              baseDiscountPercent: result.baseDiscountPercent ?? null,
              extraDiscountPercent: result.extraDiscountPercent ?? null,
              premiumActive: Boolean(result.premiumActive),
              requestedAt: new Date().toISOString(),
              status: String(result.status || "pending"),
              redemptionId: String(result.redemptionId || ""),
            };
            const safeExisting = Array.isArray(existingCoupons) ? existingCoupons : [];
            window.localStorage.setItem(storageKey, JSON.stringify([coupon, ...safeExisting.filter((item: any) => item?.requestId !== couponRequestId)]));
          } catch (storageError) {
            console.error("Unable to save coupon shortcut:", storageError);
          }
        }

        /* Save request ID BEFORE closing the verification modal. */
        setPendingRequestId(
          couponRequestId
        );

        /*
         * Save offer for waiting screen.
         */

        setPendingOffer(
          selectedOffer
        );

        /*
         * Close verification.
         */

        setShowVerificationModal(
          false
        );

        setSelectedOffer(
          null
        );

        setVerifiedBusiness(
          null
        );

      } catch (error) {

        console.error(
          "Create redemption request error:",
          error
        );

        alert(
          "❌ Unable to send redemption request. Please try again."
        );

      } finally {

        setRedeemLoading(
          false
        );

      }

    };

  /*
   * ==========================================
   * CLOSE APPROVED
   * ==========================================
   */

  const shareGoogleReview = (offer: Offer | null) => {
    const reviewLink = String(
      offer?.googleReviewLink || ""
    ).trim();

    if (!reviewLink) {
      return;
    }

    window.open(
      reviewLink,
      "_blank",
      "noopener,noreferrer"
    );
  };

  const closeApproved =
    () => {

      setApprovedOffer(
        null
      );

    };

  /*
   * ==========================================
   * CLOSE REJECTED
   * ==========================================
   */

  const closeRejected =
    () => {

      setRejectedOffer(
        null
      );

    };

  /*
   * ==========================================
   * RESPONSIVE OFFER IMAGE
   * ==========================================
   *
   * Desktop uses desktopImage.
   * Mobile uses mobileImage.
   * Old offers fall back to image.
   */

  const getOfferDesktopImage = (offer: Offer) =>
    offer.desktopImage ||
    offer.image ||
    "";

  const getOfferMobileImage = (offer: Offer) =>
    offer.mobileImage ||
    offer.desktopImage ||
    offer.image ||
    "";

  /*
   * ==========================================
   * PAGE
   * ==========================================
   */

  const shareReferralLink = async () => {
    try {
      const user = auth.currentUser;

      if (!user) {
        router.replace("/student/login");
        return;
      }

      const studentSnap = await getDoc(
        doc(db, "students", user.uid)
      );

      if (!studentSnap.exists()) {
        alert("Referral link is not available.");
        return;
      }

      const referralCode = String(
        studentSnap.data()?.referralCode || ""
      ).trim();

      if (!referralCode) {
        alert("Referral link is not available.");
        return;
      }

      const link =
        `${window.location.origin}/student/register?ref=${encodeURIComponent(referralCode)}`;

      const shareText =
        `Join Student Benefit Card (SBC) using my referral link and unlock student benefits: ${link}`;

      if (navigator.share) {
        await navigator.share({
          title: "Student Benefit Card - SBC",
          text: "Join Student Benefit Card using my referral link.",
          url: link,
        });
        return;
      }

      window.open(
        `https://wa.me/?text=${encodeURIComponent(shareText)}`,
        "_blank",
        "noopener,noreferrer"
      );
    } catch (error) {
      if ((error as DOMException)?.name === "AbortError") return;
      console.error("Referral sharing failed:", error);
    }
  };

  const logout = async () => {
    try {
      if (typeof window !== "undefined") {
        window.sessionStorage.removeItem(
          OFFER_ORDER_SESSION_KEY
        );
      }

      await signOut(auth);
      router.replace("/student/login");
    } catch (error) {
      console.error("Logout error:", error);
    }
  };

  return (
    <main className="min-h-screen bg-[#f5f3ed] text-slate-900 py-8">

      <div className="mx-auto max-w-7xl px-4 sm:px-6">

        {/* HEADER */}

        <header className="sticky top-0 z-30 -mx-4 mb-8 border-b border-black/10 bg-[#07111f]/95 text-white backdrop-blur-xl sm:-mx-6">
          <div className="mx-auto flex max-w-7xl items-center justify-between px-5 py-4 sm:px-8">
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[#d4af37]/50 bg-[#d4af37]/10 text-lg font-black text-[#f1cf63] shadow-[0_0_30px_rgba(212,175,55,0.12)]">
                SBC
              </div>

              <div>
                <p className="break-words text-xs font-black uppercase tracking-[0.18em] text-[#FFD700] sm:text-[15px] sm:tracking-[0.25em]">
                  Student Benefit Card
                </p>

                <p className="text-xs font-medium text-white/70 sm:text-sm">
                  Premium Student Dashboard
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <button
                onClick={() => router.push("/student/dashboard")}
                className="hidden md:inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-5 py-2.5 text-sm font-bold text-white transition hover:border-[#d4af37]/60 hover:bg-[#d4af37]/10 hover:text-[#f1cf63]"
              >
                <span aria-hidden="true">⌂</span>
                Home
              </button>

              <button
                onClick={logout}
                className="rounded-full border border-white/15 bg-white/5 px-5 py-2.5 text-sm font-bold text-white transition hover:border-[#d4af37]/60 hover:bg-[#d4af37]/10 hover:text-[#f1cf63]"
              >
                Logout
              </button>
            </div>
          </div>
        </header>

        {(unlockVerifying || unlockPaymentMessage) && (
          <div
            role="status"
            className={`mb-6 rounded-2xl border p-4 font-semibold ${
              unlockPaymentStatus === "success"
                ? "border-green-300 bg-green-50 text-green-800"
                : unlockPaymentStatus === "failed"
                ? "border-red-300 bg-red-50 text-red-800"
                : "border-amber-300 bg-amber-50 text-amber-800"
            }`}
          >
            <p>{unlockPaymentMessage}</p>

            {unlockPaymentStatus === "failed" && (
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="mt-3 rounded-lg bg-slate-900 px-4 py-2 text-sm font-bold text-white"
              >
                Retry Verification
              </button>
            )}
          </div>
        )}

        <div>
          <div className="mb-8">
            <h1 className="text-4xl font-black tracking-tight text-[#07111f] sm:text-5xl">
              🎁 Student Offers
            </h1>

            <p className="mt-2 text-slate-500">
              Exclusive Benefits for SBC Students
            </p>
          </div>

        {/* FILTERS */}

        <div className="mb-10 grid gap-5 md:grid-cols-2">

          <input
            type="text"
            placeholder="🔍 Search Offers..."
            value={search}
            onChange={(e) =>
              setSearch(
                e.target.value
              )
            }
            className="w-full rounded-2xl border border-black/10 bg-white p-4 font-medium text-slate-800 shadow-[0_10px_35px_rgba(15,23,42,0.06)] outline-none transition focus:border-[#d4af37] focus:ring-2 focus:ring-[#d4af37]/15"
          />

          <select
            value={category}
            onChange={(e) =>
              setCategory(
                e.target.value
              )
            }
            className="w-full rounded-2xl border border-black/10 bg-white p-4 font-medium text-slate-800 shadow-[0_10px_35px_rgba(15,23,42,0.06)] outline-none transition focus:border-[#d4af37] focus:ring-2 focus:ring-[#d4af37]/15"
          >

            <option value="All">
              All Categories
            </option>

            {categories.map(
              (item) => (
                <option
                  key={item}
                  value={item}
                >
                  {item}
                </option>
              )
            )}

          </select>

        </div>

        {/* OFFERS */}
        {loading ? (
          <div className="rounded-[2rem] border border-black/5 bg-white p-12 text-center shadow-[0_20px_60px_rgba(15,23,42,0.08)]">
            <div className="mx-auto mb-4 h-10 w-10 animate-spin rounded-full border-4 border-slate-200 border-t-[#1557d6]" />
            <h2 className="text-2xl font-bold">Loading Offers...</h2>
          </div>
        ) : filteredOffers.length === 0 ? (
          <div className="rounded-[2rem] border border-black/5 bg-white p-12 text-center shadow-[0_20px_60px_rgba(15,23,42,0.08)]">
            <div className="text-6xl">🎁</div>
            <h2 className="mt-4 text-3xl font-bold text-[#1557d6]">
              No Offers Found
            </h2>
            <p className="mt-3 text-gray-500">
              No active offers match your search or category.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {filteredOffers.map((offer) => {
              const usedCount = getUsageCount(offer.businessId);
              const premiumStatus = offerPremiumStatuses[offer.id];
              const baseDiscount = Number(offer.baseDiscountPercent || 0);
              const extraDiscount = Number(offer.extraDiscountPercent || 0);
              const totalDiscount = Number(offer.totalDiscountPercent || baseDiscount + extraDiscount);
              const hasPremiumOffer = Boolean(offer.premiumEnabled && extraDiscount > 0);

              return (
                <article
                  key={offer.id}
                  className="group h-[270px] overflow-hidden rounded-[1.35rem] border border-slate-200/80 bg-white shadow-[0_10px_32px_rgba(15,23,42,0.06)] transition duration-300 hover:-translate-y-0.5 hover:border-blue-200 hover:shadow-[0_16px_42px_rgba(21,87,214,0.10)] sm:h-auto"
                >
                  <div className="grid h-full grid-cols-[42%_58%] items-stretch sm:h-auto sm:grid-cols-[34%_66%] lg:grid-cols-[38%_62%]">
                    {/* OFFER IMAGE */}
                    <div className="relative min-h-full overflow-hidden bg-slate-100">
                      {(getOfferDesktopImage(offer) || getOfferMobileImage(offer)) ? (
                        <picture>
                          <source
                            media="(max-width: 639px)"
                            srcSet={getOfferMobileImage(offer)}
                          />
                          <img
                            src={getOfferDesktopImage(offer)}
                            alt={offer.title || "SBC Offer"}
                            loading="lazy"
                            className="h-full w-full object-contain transition duration-500"
                          />
                        </picture>
                      ) : (
                        <div className="flex h-full min-h-[150px] items-center justify-center bg-gradient-to-br from-blue-50 to-slate-100 text-5xl">
                          🎁
                        </div>
                      )}

                    </div>

                    {/* OFFER INFO */}
                    <div className="flex min-h-0 min-w-0 flex-col overflow-hidden p-2.5 sm:p-4 lg:p-5">
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-[10px] font-black uppercase tracking-[0.08em] text-slate-700 sm:text-[11px]">
                              🏢 {offer.businessName || "SBC Partner Business"}
                            </p>

                            <h2 className="mt-1 line-clamp-1 text-xs font-bold leading-tight text-[#07111f] sm:text-base lg:text-lg">
                              {offer.title || "SBC Offer"}
                            </h2>
                          </div>

                          <span className="hidden shrink-0 rounded-full bg-emerald-50 px-2 py-1 text-[9px] font-black text-emerald-700 sm:inline-flex">
                            ✓ Verified
                          </span>
                        </div>

                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <span className="rounded-full bg-blue-50 px-2 py-1 text-[8px] font-black text-[#1557d6] sm:text-[9px]">
                            {offer.category || "Other"}
                          </span>

                        </div>

                        {!hasPremiumOffer && (
                          <div className="mt-1.5 flex min-h-[88px] w-full flex-col items-center justify-center rounded-xl border-2 border-emerald-300 bg-[#effcf0] px-2 py-2 text-center sm:mt-3 sm:min-h-[122px] sm:rounded-2xl sm:px-4 sm:py-3">
                            <span className="w-full whitespace-normal break-words text-[clamp(0.65rem,2.6vw,1.5rem)] font-black leading-tight text-emerald-900">
                              {offer.freeOfferText?.trim() ||
                                (baseDiscount > 0
                                  ? `${baseDiscount}% OFF`
                                  : offer.description?.trim() ||
                                    (offer.discount && !/^\\s*0+(?:\\.0+)?\\s*%/i.test(offer.discount)
                                      ? offer.discount
                                      : offer.title || "SPECIAL OFFER"))}
                            </span>
                          </div>
                        )}

                        {hasPremiumOffer && (
                          <div className="mt-1.5 grid h-[88px] grid-cols-2 gap-1.5 overflow-hidden sm:mt-3 sm:h-auto sm:gap-2">

                            {/* FREE BASIC DISCOUNT */}
                            <div className="flex min-h-0 flex-col items-center justify-center overflow-hidden rounded-xl border-2 border-emerald-200 bg-[#effcf0] p-1 text-center sm:min-h-[122px] sm:rounded-2xl sm:p-2">
                              <span className="text-xl font-black leading-none text-emerald-800 sm:text-3xl">
                                {baseDiscount}%
                              </span>
                              <span className="text-[10px] font-black leading-tight text-emerald-800 sm:text-base">
                                OFF · FREE
                              </span>
                              {offer.freeOfferText?.trim() && (
                                <span className="mt-0.5 line-clamp-1 text-[8px] font-bold leading-tight text-emerald-800 sm:mt-1 sm:text-xs">
                                  {offer.freeOfferText}
                                </span>
                              )}
                              <span className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-emerald-700 px-2 py-0.5 text-[7px] font-black leading-tight text-white sm:mt-2 sm:px-3 sm:py-1.5 sm:text-[10px]">
                                ✓ Basic Discount
                              </span>
                            </div>

                            {/* OPTIONAL EXTRA DISCOUNT */}
                            <div className="flex min-h-0 flex-col items-center justify-center overflow-hidden rounded-xl border-2 border-amber-300 bg-[#fff7df] p-1 text-center sm:min-h-[122px] sm:rounded-2xl sm:p-2">
                              <span className="text-xl font-black leading-none text-[#80530a] sm:text-3xl">
                                +{extraDiscount}%
                              </span>
                              <span className="text-[10px] font-black leading-tight text-[#80530a] sm:text-base">
                                EXTRA OFF
                              </span>
                              {offer.premiumOfferText?.trim() && (
                                <span className="mt-0.5 line-clamp-1 text-[8px] font-bold leading-tight text-[#80530a] sm:mt-1 sm:text-xs">
                                  {offer.premiumOfferText}
                                </span>
                              )}

                              {premiumStatus?.premiumActive ? (
                                <span className="mt-0.5 inline-flex items-center justify-center rounded-full bg-emerald-700 px-2 py-1 text-[8px] font-black leading-tight text-white sm:mt-2 sm:px-4 sm:py-2 sm:text-[10px]">
                                  ✓ UNLOCKED
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  disabled={unlockingOfferId === offer.id}
                                  onClick={() => unlockOfferPremium(offer.id)}
                                  className="mt-0.5 rounded-full bg-[#171717] px-2 py-1 text-[8px] font-black leading-tight text-[#f5d778] disabled:opacity-60 sm:mt-2 sm:px-4 sm:py-2 sm:text-[10px]"
                                >
                                  {unlockingOfferId === offer.id
                                    ? "Processing..."
                                    : `UNLOCK ₹${offer.premiumUnlockAmount || 39}`}
                                </button>
                              )}

                              <span className="mt-0.5 text-[7px] font-bold leading-tight text-[#80530a] sm:mt-1 sm:text-[10px]">
                                {offer.premiumValidityDays || 30} Days
                              </span>
                            </div>

                          </div>
                        )}

                        {hasPremiumOffer && (
                          <p className="mt-1 line-clamp-1 text-[8px] leading-3 text-slate-500 sm:mt-2 sm:line-clamp-2 sm:text-[10px] sm:leading-5">
                            {offer.description || "Exclusive benefits available for SBC students."}
                          </p>
                        )}

                        {offer.businessAddress && (
                          <p className="mt-1 line-clamp-1 text-[7px] font-semibold leading-3 text-slate-400 sm:mt-1.5 sm:text-[9px]">
                            📍 {offer.businessAddress}
                          </p>
                        )}
                      </div>

                      <div className="mt-auto flex items-end justify-between gap-2 pt-1">
                        <div className="min-w-0">
                          <p className="text-[7px] font-black leading-tight text-slate-400 sm:text-[9px]">
                            USED AT BUSINESS
                          </p>
                          <p className="mt-0.5 text-[8px] font-black leading-tight text-slate-700 sm:text-[10px]">
                            {usedCount}/{MAX_REDEMPTIONS} redemptions
                          </p>
                        </div>

                        <button
                          type="button"
                          onClick={() => openOfferDetails(offer)}
                          className="shrink-0 rounded-xl bg-[#1557d6] px-2.5 py-1.5 text-[8px] font-black text-white shadow-sm transition hover:bg-[#0e47b6] sm:px-4 sm:py-2.5 sm:text-[10px]"
                        >
                          View Offer →
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {/* TOTAL */}

        {!loading && (

          <div className="mt-12 overflow-hidden rounded-[2rem] bg-[#07111f] p-8 text-white shadow-[0_25px_70px_rgba(7,17,31,0.16)]">

            <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">

              <div>

                <h2 className="text-3xl font-black text-white">
                  🎉 Total Active Offers
                </h2>

                <p className="mt-2 text-white/55">
                  Discover amazing benefits from SBC Partner Businesses.
                </p>

              </div>

              <div className="rounded-3xl border border-[#d4af37]/30 bg-[#d4af37]/10 px-10 py-6">

                <span className="block text-center text-5xl font-black text-[#f1cf63]">
                  {filteredOffers.length}
                </span>

                <p className="text-center text-sm font-bold uppercase text-white">
                  Offers
                </p>

              </div>

            </div>

          </div>

        )}

      </div>

      </div>

      {/* ==========================================
          FULL OFFER DETAILS MODAL
      =========================================== */}

      {detailsOffer && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-[#020811]/80 p-4 backdrop-blur-sm"
          onClick={closeOfferDetails}
        >
          <div
            className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-[2rem] border border-white/10 bg-white shadow-[0_30px_100px_rgba(0,0,0,0.35)]"
            onClick={(e) => e.stopPropagation()}
          >

            {/* IMAGE */}

            <div className="relative h-56 overflow-hidden bg-[#07111f] sm:h-64">

              {(getOfferDesktopImage(detailsOffer) || getOfferMobileImage(detailsOffer)) ? (

                <picture>
                  <source
                    media="(max-width: 639px)"
                    srcSet={getOfferMobileImage(detailsOffer)}
                  />
                  <img
                    src={getOfferDesktopImage(detailsOffer)}
                    alt={detailsOffer.title || "Offer"}
                    className="h-full w-full object-contain"
                  />
                </picture>

              ) : (

                <div className="flex h-full items-center justify-center text-7xl text-[#f1cf63]">
                  🎁
                </div>

              )}

              <button
                type="button"
                onClick={closeOfferDetails}
                aria-label="Close full details"
                className="absolute right-4 top-4 flex h-10 w-10 items-center justify-center rounded-full bg-black/60 text-xl font-bold text-white backdrop-blur transition hover:bg-black/80"
              >
                ✕
              </button>

              <div className="absolute bottom-4 left-4 flex flex-wrap gap-2">

                <span className="rounded-full bg-[#07111f] px-3 py-1.5 text-[10px] font-black uppercase tracking-wider text-white">
                  {detailsOffer.category || "Other"}
                </span>

                <span className="rounded-full border border-[#d4af37]/50 bg-[#fff8df] px-3 py-1.5 text-[10px] font-black uppercase tracking-wider text-[#8a680c]">
                  🔥 SBC Exclusive
                </span>

              </div>

            </div>

{showLimitPopup && detailsOffer && (
  <div
    className="fixed inset-0 z-[60] flex items-center justify-center bg-[#020811]/80 p-4 backdrop-blur-sm"
    onClick={() => setShowLimitPopup(false)}
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="sbc-limit-title"
      className="relative w-full max-w-sm rounded-3xl border border-[#ead9a5] bg-white p-6 text-center shadow-2xl"
      onClick={(e) => e.stopPropagation()}
    >
      {/* CLOSE */}
      <button
        type="button"
        aria-label="Close popup"
        onClick={() => setShowLimitPopup(false)}
        className="absolute right-4 top-4 flex h-9 w-9 items-center justify-center rounded-full text-lg text-slate-500 hover:bg-slate-100"
      >
        ✕
      </button>

      {/* ICON */}
      <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-[#fff5dd] text-3xl">
        🎟️
      </div>

      {/* TITLE */}
      <h2
        id="sbc-limit-title"
        className="mt-5 text-2xl font-black leading-tight text-[#07111f]"
      >
        Redemption limit reached
      </h2>

      {/* MESSAGE */}
      <p className="mt-3 text-sm leading-6 text-slate-600">
        You've used all 6 redemptions available at
      </p>

      {/* DYNAMIC BUSINESS NAME */}
      <p className="mt-2 break-words text-lg font-extrabold text-[#9a741c]">
        {detailsOffer.businessName || "SBC Partner Business"}
      </p>

      <p className="mt-3 text-sm leading-6 text-slate-600">
        You have used all 6 available redemptions at this business.
        You can continue exploring offers from other SBC partner businesses.
      </p>

      {/* EXPLORE OTHER OFFERS */}
      <button
        type="button"
        onClick={closeOfferDetails}
        className="mt-6 w-full rounded-xl bg-[#bd912e] px-4 py-4 text-sm font-black text-white transition hover:bg-[#a87d22]"
      >
        Explore Other Offers
      </button>
    </div>
  </div>
)}


            {/* FULL DETAILS */}

            <div className="p-6 sm:p-7">

              <p className="text-[11px] font-black uppercase tracking-[0.12em] text-slate-500">
                🏢 Business
              </p>

              <h2 className="mt-1 text-lg font-black text-[#07111f]">
                {detailsOffer.businessName || "SBC Partner Business"}
              </h2>

              {/* ADDRESS */}

              <div className="mt-4 rounded-2xl border border-slate-200 bg-slate-50 p-4">

                <p className="text-xs font-black uppercase tracking-wider text-slate-500">
                  📍 Full Business Address
                </p>

                <p className="mt-2 whitespace-pre-line break-words text-sm font-semibold leading-6 text-slate-700">
                  {detailsOffer.businessAddress || "Address not available"}
                </p>

              </div>

              {/* OFFER */}

              <div className="mt-5">

                <p className="text-xs font-black uppercase tracking-wider text-slate-500">
                  🎁 Offer
                </p>

                <h3 className="mt-2 text-2xl font-black leading-tight text-[#b18a16]">
                  {detailsOffer.title || "SBC Offer"}
                </h3>

                {(() => {
                  const status = offerPremiumStatuses[detailsOffer.id];
                  const baseDiscount = Number(detailsOffer.baseDiscountPercent || 0);
                  const extraDiscount = Number(detailsOffer.extraDiscountPercent || 0);
                  const totalDiscount = Number(detailsOffer.totalDiscountPercent || baseDiscount + extraDiscount);

                  return (
                    <div className="mt-3 space-y-3">
                      {(baseDiscount > 0 || detailsOffer.discount) && (
                        <p className="text-3xl font-black text-[#b18a16]">
                          {baseDiscount > 0 ? `${baseDiscount}% OFF` : detailsOffer.discount}
                        </p>
                      )}
                      {detailsOffer.premiumEnabled && extraDiscount > 0 && (
                        <div className="rounded-2xl border border-[#d4af37]/30 bg-[#fffaf0] p-4">
                          {status?.premiumActive ? (
                            <p className="font-black text-emerald-700">
                              ✓ Premium Active · {totalDiscount}% OFF
                            </p>
                          ) : (
                            <>
                              <p className="font-black text-[#8a680c]">
                                Unlock to get extra {extraDiscount}% OFF
                              </p>
                              <p className="mt-1 text-xs text-slate-600">
                                Premium discount valid for {detailsOffer.premiumValidityDays || 30} days after payment.
                              </p>
                              <button
                                type="button"
                                disabled={unlockingOfferId === detailsOffer.id}
                                onClick={() => unlockOfferPremium(detailsOffer.id)}
                                className="mt-3 w-full rounded-xl bg-[#111827] px-4 py-3 font-black text-[#f5d778] disabled:opacity-60"
                              >
                                {unlockingOfferId === detailsOffer.id ? "Processing..." : `Unlock Premium · ₹${detailsOffer.premiumUnlockAmount || 39}`}
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

              </div>

              {/* DESCRIPTION */}

              <div className="mt-5 rounded-2xl border border-[#d4af37]/20 bg-[#fffdf5] p-4">

                <p className="text-xs font-black uppercase tracking-wider text-[#8a680c]">
                  📝 Offer Full Details
                </p>

                <p className="mt-2 whitespace-pre-line break-words text-sm leading-6 text-slate-700">
                  {detailsOffer.description || "No additional offer details available."}
                </p>

              </div>

              {/* USAGE */}

              <div className="mt-5 rounded-2xl border border-[#d4af37]/20 bg-[#fbfaf6] p-4">

                <div className="flex items-center justify-between gap-4">

                  <div>

                    <p className="text-xs font-black uppercase tracking-wider text-[#8a680c]">
                      🎟️ Your Usage at this Business
                    </p>

                    <p className="mt-1 text-lg font-black text-[#07111f]">
                      {getUsageCount(detailsOffer.businessId)} / {MAX_REDEMPTIONS} Redemptions Used
                    </p>

                  </div>

                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-blue-100 text-sm font-black text-[#8a680c]">
                    {getUsageCount(detailsOffer.businessId)}/{MAX_REDEMPTIONS}
                  </div>

                </div>

                <p className="mt-2 text-xs font-semibold text-[#8a680c]">
                  {getUsageCount(detailsOffer.businessId) >= MAX_REDEMPTIONS
                    ? "You have reached the maximum 4 redemptions for this business."
                    : `${MAX_REDEMPTIONS - getUsageCount(detailsOffer.businessId)} redemption${MAX_REDEMPTIONS - getUsageCount(detailsOffer.businessId) === 1 ? "" : "s"} remaining for this business.`}
                </p>

              </div>

              {/* CONTACT */}

              {detailsOffer.businessMobile && (

                <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4">

                  <p className="text-xs font-black uppercase tracking-wider text-slate-500">
                    📞 Business Contact
                  </p>

                  <p className="mt-1 text-sm font-bold text-[#07111f]">
                    {detailsOffer.businessMobile}
                  </p>

                </div>

              )}

              {/* ACTIONS */}

              <div className="mt-6 grid grid-cols-2 gap-3">

                <button
                  type="button"
                  onClick={() =>
                    callBusiness(detailsOffer)
                  }
                  className="rounded-xl bg-[#07111f] py-3.5 text-sm font-black text-white transition hover:bg-[#101d2e]"
                >
                  📞 Call Us
                </button>

                <button
                  type="button"
                  onClick={() => {
                    closeOfferDetails();
                    openRedeemVerification(detailsOffer);
                  }}
                  disabled={
                    getUsageCount(detailsOffer.businessId) >=
                    MAX_REDEMPTIONS
                  }
                  className={`rounded-xl py-3.5 text-sm font-black transition ${
                    getUsageCount(detailsOffer.businessId) >=
                    MAX_REDEMPTIONS
                      ? "cursor-not-allowed bg-slate-300 text-slate-500"
                      : "bg-[#d4af37] text-[#07111f] hover:bg-[#f1cf63]"
                  }`}
                >
                  {getUsageCount(detailsOffer.businessId) >=
                  MAX_REDEMPTIONS
                    ? "🚫 Limit Reached"
                    : "🎁 Redeem Offer"}
                </button>

              </div>

              <button
                type="button"
                onClick={closeOfferDetails}
                className="mt-3 w-full rounded-xl border border-slate-200 bg-slate-50 py-3 text-sm font-bold text-slate-600 transition hover:bg-slate-100"
              >
                Close
              </button>

            </div>

          </div>
        </div>
      )}

      {/* ==========================================
          BUSINESS VERIFICATION MODAL
      =========================================== */}

      {showVerificationModal &&
        selectedOffer && (

          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#020811]/80 p-4 backdrop-blur-sm">

            <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-[2rem] border border-white/10 bg-white shadow-[0_30px_100px_rgba(0,0,0,0.35)]">

              <div className="border-b p-6">

                <div className="flex items-center justify-between">

                  <div>

                    <h2 className="text-2xl font-extrabold text-green-700">
                      🎁 Redeem Benefit
                    </h2>

                    <p className="mt-1 text-sm text-gray-500">
                      Verify the business first
                    </p>

                  </div>

                  <button
                    onClick={() => {
                      setShowVerificationModal(
                        false
                      );

                      setSelectedOffer(
                        null
                      );

                      setVerifiedBusiness(
                        null
                      );

                      setScannerOpen(
                        false
                      );
                    }}
                    className="flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 text-xl font-bold text-slate-700 transition hover:bg-slate-200"
                  >
                    ✕
                  </button>

                </div>

              </div>

              <div className="space-y-5 p-6">

                {/* SELECTED OFFER */}

                <div className="rounded-2xl bg-slate-100 p-5">

                  <p className="text-xs font-bold uppercase text-gray-500">
                    Selected Offer
                  </p>

                  <h3 className="mt-2 text-xl font-extrabold text-green-700">
                    {selectedOffer.title}
                  </h3>

                  <p className="mt-1 font-bold text-yellow-500">
                    {selectedOffer.discount}
                  </p>

                  <p className="mt-2 text-sm text-gray-600">
                    🏢{" "}
                    {selectedOffer.businessName}
                  </p>

                </div>

                {verifiedBusiness ? (

                  <div className="rounded-2xl border-2 border-emerald-200 bg-emerald-50 p-5">

                    <p className="text-sm font-bold text-green-700">
                      ✅ Business Verified
                    </p>

                    <h3 className="mt-2 text-2xl font-extrabold text-green-800">
                      {verifiedBusiness.businessName}
                    </h3>

                    <p className="mt-1 text-sm text-green-700">
                      Business ID:{" "}
                      {verifiedBusiness.businessId}
                    </p>

                  </div>

                ) : (

                  <>

                    {/* QR */}

                    <div className="rounded-2xl border border-gray-200 bg-white p-5">

                      <h3 className="text-lg font-extrabold text-gray-800">
                        📷 Scan Business QR
                      </h3>

                      <p className="mt-2 text-sm text-gray-500">
                        Scan the SBC Business QR displayed at the business counter.
                      </p>

                      {!scannerOpen && (

                        <button
                          onClick={
                            startScanner
                          }
                          className="mt-4 w-full rounded-xl bg-blue-600 py-4 font-bold text-white hover:bg-blue-700"
                        >
                          📷 Open QR Scanner
                        </button>

                      )}

                      {scannerOpen && (

                        <div className="mt-4">

                          <div
                            id="sbc-business-qr-reader"
                            className="overflow-hidden rounded-2xl border-2 border-blue-300"
                          />

                          <button
                            onClick={
                              closeScanner
                            }
                            className="mt-3 w-full rounded-xl bg-slate-800 py-3 font-black text-white transition hover:bg-slate-700"
                          >
                            ✕ Close Scanner
                          </button>

                        </div>

                      )}

                      {scannerError && (

                        <p className="mt-3 rounded-xl bg-red-50 p-3 text-sm font-bold text-red-600">
                          {scannerError}
                        </p>

                      )}

                    </div>

                    {/* OR */}

                    <div className="flex items-center gap-3">

                      <div className="h-px flex-1 bg-gray-200" />

                      <span className="text-sm font-bold text-gray-400">
                        OR
                      </span>

                      <div className="h-px flex-1 bg-gray-200" />

                    </div>

                    {/* BUSINESS ID */}

                    <div className="rounded-2xl border border-gray-200 bg-white p-5">

                      <h3 className="text-lg font-extrabold text-gray-800">
                        🔢 Enter Business ID
                      </h3>

                      <p className="mt-2 text-sm text-gray-500">
                        Use the Business ID printed below the QR.
                      </p>

                      <input
                        type="text"
                        value={
                          businessIdInput
                        }
                        onChange={(e) =>
                          setBusinessIdInput(
                            e.target.value
                          )
                        }
                        onKeyDown={(e) => {

                          if (
                            e.key ===
                            "Enter"
                          ) {

                            verifyBusinessId(
                              businessIdInput
                            );

                          }

                        }}
                        placeholder="Example: SBC-BIZ-10482"
                        className="mt-4 w-full rounded-xl border border-gray-300 p-4 font-bold uppercase outline-none focus:border-green-600"
                      />

                      <button
                        onClick={() =>
                          verifyBusinessId(
                            businessIdInput
                          )
                        }
                        disabled={
                          verificationLoading
                        }
                        className="mt-3 w-full rounded-xl bg-[#07111f] py-4 font-black text-white transition hover:bg-[#101d2e] disabled:cursor-not-allowed disabled:bg-gray-400"
                      >
                        {verificationLoading
                          ? "⏳ Verifying..."
                          : "✓ Verify Business"}
                      </button>

                    </div>

                  </>

                )}

                {/* ERROR */}

                {verificationError && (

                  <div className="rounded-2xl bg-red-50 p-4 text-sm font-bold text-red-600">
                    {verificationError}
                  </div>

                )}

                {/* REDEEM */}

                {verifiedBusiness && (

                  <div className="rounded-2xl border border-[#d4af37]/30 bg-[#fffaf0] p-5">

                    <p className="text-sm font-bold text-yellow-700">
                      ⚠️ Ready to Redeem
                    </p>

                    <p className="mt-2 text-sm text-gray-700">
                      Your request will be sent to the business for approval.
                    </p>

                    <button
                      onClick={
                        redeemMyBenefit
                      }
                      disabled={
                        redeemLoading
                      }
                      className="mt-4 w-full rounded-2xl bg-[#d4af37] py-5 text-lg font-black text-[#07111f] shadow-lg transition hover:bg-[#f1cf63] disabled:cursor-not-allowed disabled:bg-gray-400"
                    >
                      {redeemLoading
                        ? "⏳ Sending Request..."
                        : "🎁 REDEEM MY BENEFIT"}
                    </button>

                  </div>

                )}

              </div>

            </div>

          </div>

        )}

      {/* ==========================================
          WAITING MODAL
      =========================================== */}

      {pendingOffer && (

        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#020811]/80 p-4 backdrop-blur-sm">

          <div className="w-full max-w-md rounded-[2rem] border border-black/5 bg-white p-8 text-center shadow-[0_30px_100px_rgba(0,0,0,0.35)]">

            <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-yellow-100 text-4xl">
              ⏳
            </div>

            <h2 className="mt-6 text-3xl font-extrabold text-green-700">
              Waiting for Approval
            </h2>

            <p className="mt-3 text-lg font-bold text-gray-700">
              {pendingOffer.businessName}
            </p>

            <p className="mt-4 text-gray-600">
              Your redemption request has been sent to the business.
            </p>

            <p className="mt-3 font-bold text-yellow-600">
              🎁 Your rewards are also waiting!
            </p>

            <div className="mt-6 rounded-2xl bg-slate-100 p-4">

              <p className="text-sm text-gray-500">
                Offer
              </p>

              <p className="mt-1 text-lg font-extrabold text-green-700">
                {pendingOffer.title}
              </p>

            </div>

            <p className="mt-6 text-sm text-gray-500">
              Please wait while the business confirms your redemption.
            </p>

          </div>

        </div>

      )}

      {/* ==========================================
          APPROVED MODAL
      =========================================== */}

     
      
      {/* MOBILE-FIRST REDEMPTION SUCCESS MODAL */}
      {approvedOffer && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-[#020811]/80 p-3 backdrop-blur-md">
          <div className="relative max-h-[92dvh] w-full max-w-sm overflow-y-auto rounded-[2rem] border border-emerald-100 bg-white shadow-[0_30px_100px_rgba(0,0,0,0.4)]">
            <button
              type="button"
              onClick={closeApproved}
              aria-label="Close"
              className="absolute right-3 top-3 z-20 flex h-9 w-9 items-center justify-center rounded-full bg-slate-100 text-xl font-bold text-slate-500"
            >
              ×
            </button>

            <div className="relative overflow-hidden bg-gradient-to-b from-emerald-50 to-white px-5 pb-4 pt-7 text-center">
              <div className="pointer-events-none absolute inset-x-0 top-2 flex justify-around text-lg" aria-hidden="true">
                <span>🎉</span>
                <span>✨</span>
                <span>🎊</span>
                <span>✨</span>
                <span>🎉</span>
              </div>

              <div className="relative mx-auto flex h-[76px] w-[76px] items-center justify-center rounded-full border-4 border-white bg-emerald-100 text-5xl text-emerald-600 shadow-lg">
                ✓
              </div>

              <h2 className="mt-4 text-[26px] font-black tracking-tight text-emerald-700">
                Redeem Successful!
              </h2>

              <p className="mt-2 text-sm leading-5 text-slate-600">
                Your redemption has been approved successfully.
              </p>

              <p className="mt-3 break-words text-base font-extrabold text-slate-900">
                {approvedOffer.businessName || "SBC Partner Business"}
              </p>
            </div>

            <div className="space-y-3 px-4 pb-5 sm:px-5">
              <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
                <div className="flex items-center justify-center gap-2">
                  <span className="text-2xl">🎟️</span>
                  <h3 className="text-base font-black text-amber-900">
                    Show Your Coupon
                  </h3>
                </div>

                <p className="mt-2 text-center text-sm leading-6 text-amber-950">
                  Open the Coupon section on your SBC dashboard and show your coupon to the respective business to avail the offer.
                </p>

                <div className="mt-3 rounded-xl border border-dashed border-amber-300 bg-white/80 p-3 text-center">
                  <p className="text-[10px] font-black uppercase tracking-widest text-slate-500">
                    Your Redeemed Offer
                  </p>
                  <p className="mt-1 break-words text-sm font-extrabold text-emerald-700">
                    {approvedOffer.title || "SBC Offer"}
                  </p>
                  {approvedOffer.discount && (
                    <p className="mt-1 text-sm font-black text-amber-700">
                      {approvedOffer.discount}
                    </p>
                  )}
                </div>
              </div>

              {approvedOffer.googleReviewLink ? (
                <button
                  type="button"
                  onClick={() => shareGoogleReview(approvedOffer)}
                  className="w-full rounded-xl border border-blue-200 bg-blue-50 py-3 text-sm font-extrabold text-blue-700 transition active:scale-[0.98]"
                >
                  ⭐ Share Your Experience on Google
                </button>
              ) : null}

              <button
                type="button"
                onClick={() => {
                  closeApproved();
                  router.push("/student/dashboard?open=coupon");
                }}
                className="w-full rounded-xl bg-emerald-600 px-4 py-3.5 text-sm font-black text-white shadow-lg shadow-emerald-600/20 transition hover:bg-emerald-700 active:scale-[0.98]"
              >
                🎟️ View My Coupon
              </button>

              <button
                type="button"
                onClick={closeApproved}
                className="w-full rounded-xl border border-slate-200 bg-white py-3 text-sm font-bold text-slate-600 transition hover:bg-slate-50"
              >
                Close
              </button>

              <p className="text-center text-[11px] leading-4 text-slate-400">
                Keep your coupon handy when visiting the business.
              </p>
            </div>
          </div>
        </div>
      )}


      {/* ==========================================
          REJECTED MODAL
      =========================================== */}

      {rejectedOffer && (

        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4">

          <div className="w-full max-w-md rounded-[2rem] border border-black/5 bg-white p-8 text-center shadow-[0_30px_100px_rgba(0,0,0,0.35)]">

            <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-red-100 text-4xl">
              ✕
            </div>

            <h2 className="mt-6 text-3xl font-extrabold text-red-600">
              Request Rejected
            </h2>

            <p className="mt-3 text-lg font-bold text-gray-800">
              {rejectedOffer.businessName}
            </p>

            <div className="mt-5 rounded-2xl bg-red-50 p-5">

              <p className="text-sm text-gray-500">
                Offer
              </p>

              <p className="mt-2 text-xl font-extrabold text-red-700">
                {rejectedOffer.title}
              </p>

            </div>

            <p className="mt-5 text-sm text-gray-600">
              The business did not approve this redemption request.
            </p>

            <button
              onClick={
                closeRejected
              }
              className="mt-6 w-full rounded-2xl bg-gray-700 py-4 font-bold text-white hover:bg-gray-800"
            >
              Close
            </button>

          </div>

        </div>

      )}


        {/* MOBILE BOTTOM NAV — SAME DESIGN AS STUDENT DASHBOARD */}
        <nav className="fixed inset-x-0 bottom-0 z-50 px-3 pb-[calc(env(safe-area-inset-bottom)+6px)] md:hidden">
          <div className="mx-auto max-w-lg rounded-[1.35rem] border border-[#24364d] bg-[#020d19]/95 p-1.5 shadow-[0_-8px_30px_rgba(0,0,0,0.38)] backdrop-blur-2xl">
            <div className="grid grid-cols-4 items-center gap-1">

              {/* HOME — NORMAL */}
              <button
                type="button"
                onClick={() => router.push("/student/dashboard")}
                className="flex min-h-[58px] flex-col items-center justify-center gap-0.5 rounded-[1.05rem] px-1 py-1.5 text-white transition active:scale-[0.97]"
              >
                <span className="flex h-7 w-7 items-center justify-center text-white">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <path d="M3 10.5L12 3L21 10.5V20C21 20.5523 20.5523 21 20 21H4C3.44772 21 3 20.5523 3 20V10.5Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M9 21V14H15V21" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </span>
                <span className="text-[10px] font-bold leading-4">Home</span>
              </button>

              {/* OFFERS — SELECTED */}
              <button
                type="button"
                onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
                className="relative flex min-h-[58px] flex-col items-center justify-center gap-0.5 rounded-[1.05rem] border border-[#d4af37] bg-[#d4af37]/10 px-1 py-1.5 text-[#f1cf63] transition active:scale-[0.97]"
              >
                <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#d4af37] text-[#07111f]">
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <path d="M20.59 13.41L13.41 20.59C12.63 21.37 11.37 21.37 10.59 20.59L3.41 13.41C2.63 12.63 2.63 11.37 3.41 10.59L10.59 3.41C11.37 2.63 12.63 2.63 13.41 3.41L20.59 10.59C21.37 11.37 21.37 12.63 20.59 13.41Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    <circle cx="8.5" cy="8.5" r="1.3" fill="currentColor" />
                  </svg>
                </span>
                <span className="text-[10px] font-black leading-4">Offers</span>
                <span className="absolute bottom-0 h-1 w-16 max-w-[72%] rounded-full bg-[#f1cf63]" />
              </button>

              {/* SCAN & REDEEM — NORMAL */}
              <button
                type="button"
                onClick={() => router.push("/student/dashboard?open=scan")}
                className="flex min-h-[58px] flex-col items-center justify-center gap-0.5 rounded-[1.05rem] px-1 py-1.5 text-white transition active:scale-[0.97]"
              >
                <span className="flex h-7 w-7 items-center justify-center text-white">
                  <svg width="25" height="25" viewBox="0 0 42 42" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <path d="M7 15V9C7 7.89543 7.89543 7 9 7H15" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M27 7H33C34.1046 7 35 7.89543 35 9V15" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M7 27V33C7 34.1046 7.89543 35 9 35H15" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M27 35H33C34.1046 35 35 34.1046 35 33V27" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M11 21H31" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                  </svg>
                </span>
                <span className="text-[10px] font-black leading-4 text-center">Scan & Redeem</span>
              </button>

              {/* REFER A FRIEND — DIRECT SHARE */}
              <button
                type="button"
                onClick={shareReferralLink}
                className="flex min-h-[58px] flex-col items-center justify-center gap-0.5 rounded-[1.05rem] px-1 py-1.5 text-white transition active:scale-[0.97]"
              >
                <span className="flex h-7 w-7 items-center justify-center text-white">
                  <svg
                    width="25"
                    height="25"
                    viewBox="0 0 24 24"
                    fill="none"
                    xmlns="http://www.w3.org/2000/svg"
                    aria-hidden="true"
                  >
                    <circle cx="9" cy="8" r="3" stroke="currentColor" strokeWidth="2" />
                    <path
                      d="M3.5 19C4.2 15.8 6 14 9 14C12 14 13.8 15.8 14.5 19"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                    />
                    <path
                      d="M16 8V14M13 11H19"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                    />
                  </svg>
                </span>
                <span className="text-[10px] font-bold leading-4 text-center">
                  Refer a Friend
                </span>
              </button>

            </div>
          </div>
        </nav>

    </main>
  );
}