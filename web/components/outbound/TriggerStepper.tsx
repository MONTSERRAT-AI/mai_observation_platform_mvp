"use client";

/**
 * hooks-2 — «Nueva automatización»: a stepper (¿Cuándo? · ¿Para cuáles? · ¿A dónde? · ¿Qué datos? ·
 * [Mensaje de WhatsApp, hooks-3, appointment triggers only] · Probar y activar), also used to EDIT a
 * trigger (same steps, values loaded, every step reachable, the event fixed). hooks-3: step 1 offers
 * scheduled triggers, and `presetKey` starts from a «Plantilla lista». All state lives in the pure reducer web/lib/outbound/stepper.ts;
 * this file only wires it to the data context and the API client. No next/navigation here: the page
 * wrapper (TriggerStepperPage) passes `onDone` / `onCancel`.
 */
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Button } from "@/components/ui/controls";
import { Notice } from "@/components/ui/module/FormKit";
import { EmptyState, LoadError, SkeletonRows } from "@/components/ui/module/States";
import { PageShell } from "@/components/ui/PageShell";
import { COPY } from "@/lib/outbound/labels";
import {
  STEP_HINT,
  STEP_LABEL,
  WA_STEP,
  activeTemplate,
  canAdvance,
  firstBlockingStep,
  initialState,
  stepForServerError,
  stepperReducer,
  stepsFor,
  testKey,
  testPassed,
  DIRECT_REMINDER,
  offersWhatsapp,
  toCreateInput,
  toUnsaved,
  toUpdateInput,
  type StepId,
} from "@/lib/outbound/stepper";
import type { OutboundPreset, TriggerView } from "@/lib/outbound/types";
import { useOutbound } from "./OutboundData";
import { StepNav } from "./stepper/StepNav";
import { EventStep } from "./stepper/EventStep";
import { FiltersStep } from "./stepper/FiltersStep";
import { DestinationStep } from "./stepper/DestinationStep";
import { FieldsStep } from "./stepper/FieldsStep";
import { ActivateStep } from "./stepper/ActivateStep";
import { WhatsappStep } from "./stepper/WhatsappStep";

export const STEPPER_COPY = {
  createTitle: COPY.newTrigger,
  editTitle: "Editar automatización",
  back: "Atrás",
  next: "Siguiente",
  cancel: "Cancelar",
  saving: "Guardando…",
  activating: "Activando…",
  notFoundTitle: "No encontramos esta automatización",
  notFoundBody: "Puede que se haya eliminado.",
  backToList: "Volver a la lista",
  unknownEvent: "Esta automatización usa un evento que ya no está disponible para editar.",
  goToStep: (label: string) => `Ir a «${label}»`,
} as const;

type Mode = { mode: "create"; presetKey?: string | null } | { mode: "edit"; triggerId: string };
export type TriggerStepperProps = Mode & { onDone: (t: TriggerView) => void; onCancel: () => void };

type TriggerLoad = { state: "loading" } | { state: "error"; status: number; error: string } | { state: "ready"; trigger: TriggerView | null };

export function TriggerStepper(props: TriggerStepperProps) {
  const { registry, reloadRegistry, api } = useOutbound();
  const editId = props.mode === "edit" ? props.triggerId : null;
  const [nonce, setNonce] = useState(0);
  const reqKey = editId ? `${editId}|${nonce}` : null;
  // The fetched trigger, tagged with the request it answers; anything else reads as «loading».
  const [fetched, setFetched] = useState<{ reqKey: string; value: TriggerLoad } | null>(null);

  useEffect(() => {
    if (!editId || !reqKey) return;
    let live = true;
    void api.getTrigger(editId).then((r) => {
      if (!live) return;
      setFetched({ reqKey, value: r.ok ? { state: "ready", trigger: r.data } : { state: "error", status: r.status, error: r.error } });
    });
    return () => {
      live = false;
    };
  }, [api, editId, reqKey]);

  const load: TriggerLoad = !editId
    ? { state: "ready", trigger: null }
    : fetched && fetched.reqKey === reqKey
      ? fetched.value
      : { state: "loading" };

  const title = editId ? STEPPER_COPY.editTitle : STEPPER_COPY.createTitle;

  let body;
  if (registry.state === "loading" || load.state === "loading") body = <SkeletonRows rows={5} />;
  else if (registry.state === "error")
    body = (
      <LoadError body={registry.error}>
        <Button onClick={() => void reloadRegistry()}>{COPY.retry}</Button>
      </LoadError>
    );
  else if (load.state === "error")
    body =
      load.status === 404 ? (
        <EmptyState title={STEPPER_COPY.notFoundTitle} body={STEPPER_COPY.notFoundBody}>
          <Button onClick={props.onCancel}>{STEPPER_COPY.backToList}</Button>
        </EmptyState>
      ) : (
        <LoadError body={load.error}>
          <Button onClick={() => setNonce((n) => n + 1)}>{COPY.retry}</Button>
        </LoadError>
      );
  else body = <StepperBody key={editId ?? "new"} trigger={load.trigger} presetKey={props.mode === "create" ? (props.presetKey ?? null) : null} onDone={props.onDone} />;

  return (
    <PageShell className="overflow-y-auto" ariaLabel={title}>
      <div className="mx-auto flex w-full max-w-[64rem] flex-1 flex-col">
        <header className="flex items-center justify-between gap-3 px-4 pb-2 pt-4 sm:px-6 sm:pt-5">
          <h1 className="u-page-title text-[17px] font-semibold tracking-[-0.02em] text-foreground">{title}</h1>
          <Button variant="tertiary" size="sm" onClick={props.onCancel}>
            {STEPPER_COPY.cancel}
          </Button>
        </header>
        {body}
      </div>
    </PageShell>
  );
}

function StepperBody({ trigger, presetKey, onDone }: { trigger: TriggerView | null; presetKey: string | null; onDone: (t: TriggerView) => void }) {
  const { registry, catalog, api, eventDef, destinationById, upsertTrigger } = useOutbound();
  const anchors = useMemo(() => (registry.state === "ready" ? (registry.data.anchors ?? []) : []), [registry]);
  const [state, dispatch] = useReducer(stepperReducer, null, () =>
    initialState(
      trigger ? "edit" : "create",
      trigger,
      trigger ? (destinationById(trigger.destination_id)?.name ?? null) : null,
      trigger?.schedule ? (anchors.find((a) => a.key === trigger.schedule!.anchor) ?? null) : null,
    ),
  );
  const [testPhone, setTestPhone] = useState("");
  const [presetError, setPresetError] = useState<string | null>(null);
  const presetApplied = useRef(false);

  // «Plantillas listas»: prefill once from the preset (the destination and template text stay the owner's).
  useEffect(() => {
    if (!presetKey || presetApplied.current || trigger || anchors.length === 0) return;
    presetApplied.current = true;
    void api.presets().then((r) => {
      if (!mounted.current) return;
      const preset: OutboundPreset | undefined = r.ok ? r.data.presets.find((p) => p.key === presetKey) : undefined;
      const anchor = preset ? anchors.find((a) => a.key === preset.schedule.anchor) : undefined;
      if (preset && anchor) dispatch({ type: "applyPreset", preset, anchor });
      else setPresetError(r.ok ? "Esa plantilla ya no está disponible." : r.error);
    });
  }, [presetKey, trigger, anchors, api]);
  const [stepError, setStepError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ message: string; step: StepId | null } | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const firstRender = useRef(true);
  const mounted = useRef(true);
  useEffect(() => () => void (mounted.current = false), []);

  const edit = state.mode === "edit";
  const reg = registry.state === "ready" ? registry.data : null;
  const event = eventDef(state.eventType);
  const destination = destinationById(state.destinationId);
  const direct = state.destinationId === DIRECT_REMINDER ||
    !!(reg?.directReminders && state.kind === "scheduled" && state.whatsapp && offersWhatsapp(state.eventType));

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    headingRef.current?.focus();
  }, [state.step]);

  function go(step: StepId) {
    setSaveError(null);
    setStepError(null);
    dispatch({ type: "goTo", step });
  }

  function next() {
    const c = canAdvance(state.step, state);
    if (!c.ok) return setStepError(c.reason);
    setStepError(null);
    dispatch({ type: "next" });
  }

  async function sendTest() {
    if (!state.destinationId || direct || !state.eventType || testing) return;
    setTesting(true);
    setTestError(null);
    // Key the result to what is SENT: the owner may change destination / fields while it runs.
    const key = testKey(state);
    const template = activeTemplate(state);
    if (template && !testPhone.trim()) {
      setTesting(false);
      setTestError("Escribe tu número de WhatsApp para recibir la prueba.");
      return;
    }
    const unsaved = toUnsaved(state);
    const r = await api.testDestination(
      state.destinationId,
      state.kind === "event" && !template ? { event_type: state.eventType, fields: state.fields } : { ...unsaved, ...(template ? { whatsapp_to: testPhone.trim() } : {}) },
    );
    if (!mounted.current) return;
    setTesting(false);
    if (r.ok) dispatch({ type: "testDone", delivery: r.data, key });
    else setTestError(r.error);
  }

  async function save() {
    if (saving) return;
    setSaveError(null);
    const block = firstBlockingStep(state);
    if (block) {
      if (block.step !== state.step) dispatch({ type: "goTo", step: block.step });
      setStepError(block.reason);
      return;
    }
    setSaving(true);
    const r = edit && state.triggerId ? await api.updateTrigger(state.triggerId, toUpdateInput(state)) : await api.createTrigger(toCreateInput(state));
    if (!mounted.current) return;
    setSaving(false);
    if (!r.ok) {
      const step = stepForServerError(r.error);
      setSaveError({ message: r.error, step: step && step !== 5 ? step : null });
      return;
    }
    upsertTrigger(r.data);
    onDone(r.data);
  }

  const passed = testPassed(state);
  const finalLabel = edit ? COPY.saveChanges : passed || direct ? COPY.activate : COPY.activateUntested;
  const footerError = stepError ?? saveError?.message ?? null;

  let content;
  if (!reg) content = null;
  else if (state.step === 1)
    content = (
      <EventStep
        events={reg.events}
        anchors={reg.anchors ?? []}
        value={state.eventType}
        kind={state.kind}
        schedule={state.schedule}
        readOnly={edit}
        onSelect={(e) => {
          setStepError(null);
          dispatch({ type: "selectEvent", event: e });
        }}
        onAnchor={(anchor) => {
          setStepError(null);
          dispatch({ type: "selectAnchor", anchor });
        }}
        onAmount={(amount) => {
          setStepError(null);
          dispatch({ type: "setAmount", amount });
        }}
        onUnit={(unit) => dispatch({ type: "setUnit", unit })}
        onSkip={(value) => dispatch({ type: "setSkipIfCreatedAfterFire", value })}
        onQuiet={(value) => {
          setStepError(null);
          dispatch({ type: "setQuietHours", value });
        }}
      />
    );
  else if (!event) content = <Notice tone="warn">{STEPPER_COPY.unknownEvent}</Notice>;
  else if (state.step === 2)
    content = (
      <FiltersStep
        event={event}
        registry={reg}
        catalog={catalog}
        filters={state.filters}
        onToggle={(key, value) => dispatch({ type: "toggleFilter", key, value })}
        onClear={(key) => dispatch({ type: "clearFilter", key })}
      />
    );
  else if (state.step === 3)
    content = (
      <DestinationStep
        value={state.destinationId}
        onDirect={reg.directReminders && state.kind === "scheduled" && offersWhatsapp(state.eventType) && !trigger?.destination_id ? () => {
          setStepError(null);
          dispatch({ type: "selectDestination", id: DIRECT_REMINDER, name: "WhatsApp de MAI" });
          dispatch({ type: "enableWhatsapp", mode: "meta", language: reg.whatsapp?.default_language ?? "es_CO" });
        } : undefined}
        onSelect={(d) => {
          setStepError(null);
          dispatch({ type: "selectDestination", id: d.id, name: d.name });
        }}
        onCreateNew={() => dispatch({ type: "clearDestination" })}
      />
    );
  else if (state.step === WA_STEP)
    content = (
      <WhatsappStep
        state={state}
        event={event}
        config={reg.whatsapp ?? null}
        review={trigger?.review_reason ?? null}
        h={{
          onEnable: (mode) => dispatch({ type: "enableWhatsapp", mode, language: reg.whatsapp?.default_language ?? "es_CO" }),
          onUseManual: () => {
            setStepError(null);
            dispatch({ type: "waUseManual" });
          },
          onUseMeta: () => {
            setStepError(null);
            dispatch({ type: "waUseMeta" });
          },
          onPick: (view) => {
            setStepError(null);
            dispatch({ type: "waPickTemplate", view });
          },
          onCatalog: (view) => dispatch({ type: "waRefreshPick", view }),
          onHeaderParam: (patch) => {
            setStepError(null);
            dispatch({ type: "setWaHeaderParam", patch });
          },
          onButtonAction: (index, action) => {
            setStepError(null);
            dispatch({ type: "setWaButtonAction", index, action });
          },
          onDisable: () => {
            setStepError(null);
            dispatch({ type: "disableWhatsapp" });
          },
          onPatch: (patch) => {
            setStepError(null);
            dispatch({ type: "setWhatsapp", patch });
          },
          onParam: (index, patch) => {
            setStepError(null);
            dispatch({ type: "setWaParam", index, patch });
          },
        }}
      />
    );
  else if (state.step === 4)
    content = (
      <FieldsStep
        event={event}
        fields={state.fields}
        onToggle={(key) => {
          setStepError(null);
          dispatch({ type: "toggleField", key });
        }}
        onReset={() => dispatch({ type: "setFields", fields: event.default_fields })}
      />
    );
  else
    content = (
      <ActivateStep
        state={state}
        catalog={catalog}
        destination={destination}
        direct={direct}
        testing={testing}
        testError={testError}
        anchorLabel={anchors.find((a) => a.key === state.schedule?.anchor)?.label ?? null}
        testPhone={testPhone}
        onTestPhone={(v) => {
          setTestError(null);
          setTestPhone(v);
        }}
        onName={(v) => {
          setStepError(null);
          dispatch({ type: "setName", name: v });
        }}
        onTest={() => void sendTest()}
        onGo={go}
      />
    );

  return (
    <div className="flex flex-1 flex-col">
      <div className="flex flex-col gap-4 px-4 pb-2 sm:px-6">
        {edit ? <Notice>{COPY.editNote}</Notice> : null}
        {presetError ? <Notice tone="warn">{presetError}</Notice> : null}
        <StepNav step={state.step} reach={state.reach} steps={stepsFor(state)} onGo={go} />
      </div>

      <div className="flex flex-1 flex-col gap-4 px-4 py-5 sm:px-6">
        <div>
          <h2 ref={headingRef} tabIndex={-1} className="text-base font-semibold text-foreground outline-none">
            {STEP_LABEL[state.step]}
          </h2>
          <p className="mt-0.5 text-[0.8125rem] text-muted">{STEP_HINT[state.step]}</p>
        </div>
        {content}
      </div>

      <footer className="sticky bottom-0 flex flex-col gap-2 border-t border-line bg-surface px-4 py-3 sm:px-6">
        {footerError ? (
          <div role="alert" className="flex flex-wrap items-center justify-end gap-2 text-[0.8125rem] text-danger">
            <span>{footerError}</span>
            {!stepError && saveError?.step ? (
              <button type="button" onClick={() => go(saveError.step!)} className="u-focus rounded-sm font-medium underline underline-offset-2">
                {STEPPER_COPY.goToStep(STEP_LABEL[saveError.step])}
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="flex items-center justify-end gap-2">
          {state.step > 1 ? (
            <Button
              variant="secondary"
              onClick={() => {
                setStepError(null);
                setSaveError(null);
                dispatch({ type: "back" });
              }}
              disabled={saving}
            >
              {STEPPER_COPY.back}
            </Button>
          ) : null}
          {state.step !== 5 ? (
            <Button variant="primary" onClick={next}>
              {STEPPER_COPY.next}
            </Button>
          ) : (
            <Button
              variant={edit || passed || direct ? "primary" : "secondary"}
              onClick={() => void save()}
              loading={saving}
              loadingLabel={edit ? STEPPER_COPY.saving : STEPPER_COPY.activating}
              disabled={testing}
            >
              {finalLabel}
            </Button>
          )}
        </div>
      </footer>
    </div>
  );
}
