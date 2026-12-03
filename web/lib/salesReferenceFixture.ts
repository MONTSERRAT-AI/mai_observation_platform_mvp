import { resolvePeriod } from "./pipelinePeriod";
import { servicesTotal, type ServiceSalesRow, type ServiceProSalesRow } from "./salesView";
import type { SalesView } from "./salesData";

/** Local visual QA only. The page invokes this AFTER its real permission check and local QA gate.
 * These are explicitly identified examples from Resultados-Final.html, never production fallbacks. */
export function makeSalesReferenceFixture(state: NonNullable<SalesView["state"]>, canMoney: boolean): SalesView {
  const source = [
    ["Corte", 112, 87, 15, 3250000, 51, 63725],
    ["Corte con barba", 6, 6, 0, 400000, 4, 100000],
    ["Barba Ritual Signature", 5, 4, 1, 300000, 3, 100000],
    ["Corte y barba Signature", 3, 3, 0, 150000, 1, 150000],
    ["Corte Signature", 2, 2, 0, 100000, 1, 100000],
    ["Barba", 3, 1, 2, 60000, 1, 60000],
    ["Rayitos / Iluminaciones", 1, 1, 0, 0, 0, null],
    ["Corte y barba Ritual de Toallas", 1, 1, 0, 0, 0, null],
  ] as const;
  let services: ServiceSalesRow[] = source.map(([service, bookings, attended, noShows, cobrado, paid, ticket], i) => ({
    serviceId: `example-service-${i}`, service, bookings, attended, noShows, unclosed: bookings - attended - noShows, upcoming: 0, paid,
    ...(canMoney ? { money: { cobrado, ticket } } : {}),
  }));
  const byProfessional: ServiceProSalesRow[] = [
    ["martin", "Martín", "Corte", 68, 55, 9, 2050000],
    ["martin", "Martín", "Corte con barba", 4, 4, 0, 260000],
    ["martin", "Martín", "Barba Ritual Signature", 3, 2, 1, 180000],
    ["martin", "Martín", "Otros", 5, 3, 0, 110000],
    ["lucas", "Lucas", "Corte", 44, 32, 6, 1200000],
    ["lucas", "Lucas", "Corte con barba", 2, 2, 0, 140000],
    ["lucas", "Lucas", "Corte y barba Signature", 3, 3, 0, 150000],
    ["lucas", "Lucas", "Otros", 4, 4, 2, 170000],
  ].map(([staffId, professional, service, bookings, attended, noShows, cobrado], i) => ({
    staffId: String(staffId), professional: String(professional), serviceId: `example-pro-service-${i}`, service: String(service),
    bookings: Number(bookings), attended: Number(attended), noShows: Number(noShows), unclosed: Number(bookings) - Number(attended) - Number(noShows), upcoming: 0, paid: 1,
    ...(canMoney ? { money: { cobrado: Number(cobrado), ticket: Number(cobrado) } } : {}),
  }));
  let products = [
    { key: "cera", product: "Cera", quantity: 2, sales: null, ...(canMoney ? { money: { cobrado: 140000 } } : {}) },
    { key: "muss", product: "Muss", quantity: 1, sales: null, ...(canMoney ? { money: { cobrado: 80000 } } : {}) },
  ];
  if (state === "empty" || state === "loading") { services = []; products = []; }
  const now = new Date("2026-11-17T13:40:00Z");
  return {
    clientId: "reference", canMoney, isStaff: false,
    professionals: [{ id: "martin", name: "Martín" }, { id: "lucas", name: "Lucas" }], selectedPro: null,
    period: resolvePeriod({ period: "2026-10" }, now, "America/Bogota"),
    periodMonths: [{ key: "2026-10", label: "Oct 2026", group: "month" }], defaultPeriodKey: "this_month",
    periodDescription: "Citas del 1 al 31 oct 2026", updatedLabel: "Actualizado hoy, 08:40 (ejemplo)",
    services, servicesTotal: servicesTotal(services, canMoney), compare: null,
    byProfessional: services.length ? byProfessional : [], products: [], productSummary: products,
    productPaymentCount: null, asOf: now.toISOString(), timezone: "America/Bogota", state, referenceExample: true,
  };
}
