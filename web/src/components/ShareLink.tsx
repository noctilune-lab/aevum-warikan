"use client";

import QRCode from "qrcode";
import { useEffect, useState } from "react";

/** The share link for a session, as a QR code plus a copy button. */
export function ShareLink({ url, label = "Share this collection" }: { url: string; label?: string }) {
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    QRCode.toDataURL(url, { width: 320, margin: 1, color: { dark: "#0e0f12", light: "#ffffff" } })
      .then((data) => live && setQr(data))
      .catch(() => live && setQr(null));
    return () => {
      live = false;
    };
  }, [url]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="share">
      <div className="qr-box">{qr ? <img src={qr} alt={`QR code for ${url}`} width={160} height={160} /> : <span className="fine">QR…</span>}</div>
      <div className="share-body">
        <p className="share-label">{label}</p>
        <p className="share-url mono">{url}</p>
        <button type="button" className="btn secondary small" onClick={copy}>
          {copied ? "Copied" : "Copy link"}
        </button>
        <p className="fine">Anyone with the link can pay their share. Paying needs a wallet with tUSD8 — no tQDAY in gasless mode.</p>
      </div>
    </div>
  );
}
