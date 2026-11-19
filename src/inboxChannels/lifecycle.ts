import type { ChannelOnboardingDTO, OnboardingSituation, OnboardingStep } from './types.js';

/** Browser progress may visit preparation/authorization, never assert provider verification. */
export function validateOnboardingProgress(
  current: Pick<ChannelOnboardingDTO, 'step' | 'status' | 'situation' | 'readinessConfirmed'>,
  patch: { step: number; situation?: OnboardingSituation; readinessConfirmed?: boolean },
): { ok: true; step: OnboardingStep; situation: OnboardingSituation | null; readinessConfirmed: boolean } | { ok: false; error: string } {
  if (!Number.isInteger(patch.step) || patch.step < 1 || patch.step > 3) return { ok: false, error: 'La comprobación y el resumen los confirma la conexión real con Meta.' };
  if (current.status === 'completed' || current.status === 'verification_pending') return { ok: false, error: 'La autorización ya se recibió. Revisa la comprobación de la cuenta.' };
  if (patch.step > current.step + 1) return { ok: false, error: 'Completa el paso anterior para continuar.' };
  const situation = patch.situation ?? current.situation;
  // Changing scenario invalidates preparation; it cannot preserve a prior confirmation.
  const changed = patch.situation !== undefined && patch.situation !== current.situation;
  const ready = patch.readinessConfirmed ?? (changed ? false : current.readinessConfirmed);
  if (patch.step >= 2 && !situation) return { ok: false, error: 'Elige cómo usas WhatsApp antes de continuar.' };
  if (patch.step === 3 && !ready) return { ok: false, error: 'Confirma que tienes los requisitos de preparación.' };
  return { ok: true, step: patch.step as OnboardingStep, situation, readinessConfirmed: ready };
}
