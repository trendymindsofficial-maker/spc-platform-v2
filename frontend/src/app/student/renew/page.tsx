"use client";

import { useRouter } from "next/navigation";

export default function StudentRenewMembership() {
  const router = useRouter();

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-950 px-6 py-10 text-white">
      <section className="w-full max-w-lg rounded-3xl border border-white/10 bg-white/[0.06] p-8 text-center shadow-2xl">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl border border-emerald-400/20 bg-emerald-400/10 text-3xl">
          🎓
        </div>

        <p className="mt-6 text-xs font-semibold uppercase tracking-[0.2em] text-white/45">
          Student Benefit Card
        </p>

        <h1 className="mt-3 text-3xl font-bold tracking-tight">
          Free Membership
        </h1>

        <p className="mt-4 text-sm leading-7 text-white/65">
          Student membership is currently available under our Free Launching
          Offer. No ₹199 registration or renewal payment is required.
        </p>

        <div className="mt-6 rounded-2xl border border-emerald-400/20 bg-emerald-400/[0.07] p-5">
          <p className="font-semibold text-emerald-200">
            Student Membership Fee: FREE
          </p>
          <p className="mt-2 text-sm leading-6 text-white/60">
            Please log in to check your membership status and access your
            Student Benefit Card.
          </p>
        </div>

        <button
          type="button"
          onClick={() => router.replace("/student/login")}
          className="mt-7 w-full rounded-2xl bg-white px-5 py-3 font-semibold text-slate-950 transition hover:bg-white/90"
        >
          Go to Login
        </button>

        <button
          type="button"
          onClick={() => router.replace("/student/dashboard")}
          className="mt-3 w-full rounded-2xl border border-white/15 px-5 py-3 font-semibold text-white transition hover:bg-white/10"
        >
          Go to Dashboard
        </button>
      </section>
    </main>
  );
}
