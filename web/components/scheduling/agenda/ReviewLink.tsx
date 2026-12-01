"use client";

import { useState } from "react";
import type { ReviewLinkResult } from "@/lib/schedulingActions";

/**
 * "Enlace de reseña" — the review link of a COMPLETED appointment, shared by the desktop
 * panel and the phone sheet. Nothing is sent from here: the operator copies the link or
 * opens a WhatsApp chat with the text pre-filled (wa.me never sends by itself).
 *
 * Two clicks on purpose: "Crear enlace" asks the server (gateAppointment + idempotent
 * request), then "Copiar" writes to the clipboard inside its OWN click — Safari refuses
 * a clipboard write that follows an await.
 */

export type ReviewLinkLoader = () => Promise<ReviewLinkResult>;

type State =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "error"; error: string }
  | { state: "ready"; url: string; answered: boolean; copied: boolean };

export function reviewShareText(siteName: string, url: string): string {
  return `¡Gracias por tu visita a ${siteName}! ¿Nos cuentas cómo te fue? Tu opinión nos ayuda: ${url}`;
}

export function useReviewLink(load: ReviewLinkLoader) {
  const [s, setS] = useState<State>({ state: "idle" });
  const create = async () => {
    setS({ state: "loading" });
    const r = await load();
    if (!r.ok) return setS({ state: "error", error: r.error });
    setS({ state: "ready", url: `${window.location.origin}${r.path}`, answered: r.answered, copied: false });
  };
  const copy = async () => {
    if (s.state !== "ready") return;
    try {
      await navigator.clipboard.writeText(s.url);
      setS({ ...s, copied: true });
    } catch {
      setS({ state: "error", error: "No se pudo copiar. Selecciona el enlace y cópialo a mano." });
    }
  };
  return { s, create, copy };
}

/** wa.me/{digits}?text=… — opens the chat with the message drafted; the operator sends it. */
export function whatsappHref(phone: string | null, text: string): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 7 ? `https://wa.me/${digits}?text=${encodeURIComponent(text)}` : null;
}
