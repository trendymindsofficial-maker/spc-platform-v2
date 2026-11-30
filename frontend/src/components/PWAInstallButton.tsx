"use client";

import { useEffect, useState } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{
    outcome: "accepted" | "dismissed";
    platform: string;
  }>;
}

export default function PWAInstallButton() {
  const [installPrompt, setInstallPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);
  const [showHelp, setShowHelp] = useState(false);

  useEffect(() => {
    const standalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true;

    setInstalled(standalone);

    const ios =
      /iphone|ipad|ipod/i.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

    setIsIOS(ios);

    const handleInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as BeforeInstallPromptEvent);
    };

    const handleInstalled = () => {
      setInstalled(true);
      setInstallPrompt(null);
      setShowHelp(false);
    };

    window.addEventListener("beforeinstallprompt", handleInstallPrompt);
    window.addEventListener("appinstalled", handleInstalled);

    return () => {
      window.removeEventListener("beforeinstallprompt", handleInstallPrompt);
      window.removeEventListener("appinstalled", handleInstalled);
    };
  }, []);

  const handleInstall = async () => {
    if (!installPrompt) {
      setShowHelp(true);
      return;
    }

    try {
      await installPrompt.prompt();
      await installPrompt.userChoice;
      setInstallPrompt(null);
    } catch (error) {
      console.error("SBC installation error:", error);
      setShowHelp(true);
    }
  };

  if (installed) return null;

  return (
    <>
      <section className="bg-[#07111f] px-4 py-6 sm:px-6">
        <div className="mx-auto flex max-w-[1200px] flex-col items-center justify-between gap-4 rounded-2xl border border-[#d4af37]/30 bg-gradient-to-r from-[#101e31] to-[#07111f] p-5 text-center shadow-xl sm:flex-row sm:px-8 sm:text-left">
          <div className="flex items-center gap-4">
            <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-[#d4af37] text-lg font-black text-[#07111f] shadow-lg">
              SBC
            </div>
            <div>
              <h2 className="text-lg font-black text-white sm:text-xl">
                Get the SBC App
              </h2>
              <p className="mt-1 text-xs text-white/65 sm:text-sm">
                Quick access to student offers and exclusive benefits.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleInstall}
            className="w-full rounded-xl bg-[#d4af37] px-7 py-3 text-sm font-black text-[#07111f] shadow-lg transition hover:bg-[#edcb59] sm:w-auto"
          >
            Install SBC App
          </button>
        </div>
      </section>

      {showHelp && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/65 p-4"
          onClick={() => setShowHelp(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="sbc-install-title"
            className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between">
              <h3
                id="sbc-install-title"
                className="text-lg font-black text-[#07111f]"
              >
                Install SBC App
              </h3>
              <button
                type="button"
                onClick={() => setShowHelp(false)}
                aria-label="Close"
                className="rounded-lg px-3 py-1 text-xl text-slate-500 hover:bg-slate-100"
              >
                ×
              </button>
            </div>

            {isIOS ? (
              <div className="space-y-3 text-sm leading-6 text-slate-700">
                <p>1. Open this website in Safari.</p>
                <p>2. Tap the Share button.</p>
                <p>3. Select "Add to Home Screen".</p>
                <p>4. Tap "Add" to install SBC.</p>
                <p className="rounded-xl bg-amber-50 p-3 text-xs text-amber-900">
                  If you are using Chrome on iPhone, open this website in
                  Safari to add SBC to your Home Screen.
                </p>
              </div>
            ) : (
              <div className="space-y-3 text-sm leading-6 text-slate-700">
                <p>1. Open SBC in Google Chrome.</p>
                <p>2. Tap the three-dot menu.</p>
                <p>3. Select "Install app" or "Add to Home screen".</p>
                <p>4. Confirm installation.</p>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowHelp(false)}
              className="mt-5 w-full rounded-xl bg-[#07111f] px-5 py-3 text-sm font-bold text-white"
            >
              Got it
            </button>
          </div>
        </div>
      )}
    </>
  );
}
