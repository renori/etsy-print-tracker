import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client";
import { makeResourceHooks } from "./hooks";
import type {
  BlackoutWindow,
  Box,
  BurnReport,
  DepreciationReport,
  Supply,
  Expense,
  EtsyLedgerEntry,
  ListingMapping,
  MileageEntry,
  Order,
  Part,
  PlateRecipe,
  Printer,
  QueueEntry,
  Replacement,
  ScheduleSettings,
  StockRow,
} from "./types";

export const partsApi = makeResourceHooks<Part>("parts", "/parts");
export const printersApi = makeResourceHooks<Printer>("printers", "/printers", ["parts"]);

export function useDepreciation() {
  return useQuery({ queryKey: ["printers", "depreciation"], queryFn: () => api.get<DepreciationReport>("/printers/depreciation") });
}

export function useSetDepreciationAuto() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (auto: boolean) => api.post<DepreciationReport>("/printers/depreciation", { auto }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["printers"] });
      qc.invalidateQueries({ queryKey: ["parts"] });
    },
  });
}
export const plateRecipesApi = makeResourceHooks<PlateRecipe>("plate-recipes", "/plate-recipes");
export const blackoutApi = makeResourceHooks<BlackoutWindow>("blackout-windows", "/blackout-windows");
export const listingMappingsApi = makeResourceHooks<ListingMapping>("listing-mappings", "/listing-mappings");
export const ordersApi = makeResourceHooks<Order>("orders", "/orders");
export const replacementsApi = makeResourceHooks<Replacement>("replacements", "/replacements");
export const expensesApi = makeResourceHooks<Expense>("expenses", "/expenses");
export const mileageApi = makeResourceHooks<MileageEntry>("mileage", "/mileage");
export const boxesApi = makeResourceHooks<Box>("boxes", "/boxes", ["supplies", "summary"]);
export const suppliesApi = makeResourceHooks<Supply>("supplies", "/supplies", ["summary"]);

export function useSupplyBurn(days: number) {
  return useQuery({ queryKey: ["supplies", "burn", days], queryFn: () => api.get<BurnReport>(`/supplies/burn?days=${days}`) });
}

export function useRestock() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: { kind: "box" | "supply"; id: string; amount: number }) => api.post<BurnReport>("/supplies/restock", b),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["supplies"] });
      qc.invalidateQueries({ queryKey: ["boxes"] });
      qc.invalidateQueries({ queryKey: ["summary"] });
    },
  });
}
export const ledgerApi =makeResourceHooks<EtsyLedgerEntry>("ledger", "/ledger");

export function useOrdersOpenCount() {
  const { data } = ordersApi.useList();
  return (data ?? []).filter((o) => o.status !== "SHIPPED").length;
}

export function useStock() {
  return useQuery({ queryKey: ["parts", "stock"], queryFn: () => api.get<StockRow[]>("/parts/stock") });
}

export function useQueue() {
  return useQuery({ queryKey: ["queue"], queryFn: () => api.get<QueueEntry[]>("/queue"), refetchInterval: 30_000 });
}

export function useRebuildQueue() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<QueueEntry[]>("/queue/rebuild"),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["queue"] });
      qc.invalidateQueries({ queryKey: ["parts", "stock"] });
    },
  });
}

export function useStartPlate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (arg: string | { id: string; parts?: { partId: string; quantity: number }[]; printMinutes?: number }) =>
      typeof arg === "string" ? api.post<QueueEntry[]>(`/queue/${arg}/start`) : api.post<QueueEntry[]>(`/queue/${arg.id}/start`, { parts: arg.parts, printMinutes: arg.printMinutes }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["queue"] });
      qc.invalidateQueries({ queryKey: ["parts", "stock"] });
    },
  });
}

export function useFinishPlate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<QueueEntry[]>(`/queue/${id}/done`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["queue"] });
      qc.invalidateQueries({ queryKey: ["parts", "stock"] });
      qc.invalidateQueries({ queryKey: ["parts"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
    },
  });
}

export function useCancelPlate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, kept }: { id: string; kept: { partId: string; quantity: number }[] }) => api.post<QueueEntry[]>(`/queue/${id}/cancel`, { kept }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["queue"] });
      qc.invalidateQueries({ queryKey: ["parts"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["summary"] });
    },
  });
}

export function useLogPrint() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { printerId?: string | null; printMinutes?: number; forOrders?: string; parts: { partId: string; quantity: number }[] }) =>
      api.post<QueueEntry[]>("/queue/log-print", data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["queue"] });
      qc.invalidateQueries({ queryKey: ["parts", "stock"] });
    },
  });
}

export function useScheduleSettings() {
  return useQuery({ queryKey: ["schedule-settings"], queryFn: () => api.get<ScheduleSettings>("/schedule-settings") });
}

export function useUpdateScheduleSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: ScheduleSettings) => api.put<ScheduleSettings>("/schedule-settings", data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["schedule-settings"] });
      qc.invalidateQueries({ queryKey: ["queue"] });
    },
  });
}

export function useShipReplacement() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, labelCost, labelBoughtOn }: { id: string; labelCost?: number; labelBoughtOn?: string }) =>
      api.post<Replacement>(`/replacements/${id}/ship`, { labelCost, labelBoughtOn }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["replacements"] });
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["queue"] });
    },
  });
}

export function useLabelBoughtOn() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, where }: { id: string; where: string }) => api.post<Replacement>(`/replacements/${id}/label-bought-on`, { where }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["replacements"] });
      qc.invalidateQueries({ queryKey: ["expenses"] });
    },
  });
}

/**
 * What a replacement cost: a linked Etsy order's own loss (it already nets the label,
 * production and anything the buyer paid), otherwise its label plus the parts' cost.
 */
export function replacementCost(r: Replacement): number {
  if (r.order && /^\d+$/.test(r.order.etsyOrderId) && r.order.netProfit != null) return Math.max(0, -r.order.netProfit);
  const parts = r.parts.reduce((n, p) => n + (p.part?.cost ?? 0) * p.quantity, 0);
  return (r.labelCost ?? r.order?.labelCost ?? 0) + parts;
}

export function useEtsyStatus() {
  return useQuery({ queryKey: ["etsy-status"], queryFn: () => api.get<EtsyStatus>("/etsy/status"), refetchInterval: 5 * 60_000 });
}

export interface EtsyStatus {
  connected: boolean;
  /** Permissions the current connection doesn't have yet (e.g. listings_w for Etsy Stock). */
  missingPermissions?: string[];
  /** Host Etsy redirects back to after approving, e.g. "localhost:9999". */
  redirectHost?: string | null;
  /** Most recent sync (the every-15-minutes one or "Sync now") and when one last worked. */
  lastSync: {
    at: string;
    trigger: "manual" | "scheduled";
    ok: boolean;
    error?: string;
    lastOkAt: string | null;
    /** What Etsy last reported about this app's daily request allowance. */
    usage?: { remainingToday: number | null; limitPerDay: number | null; at: string | null; rateLimitedAt: string | null };
  } | null;
}

export interface SyncResult {
  receipts: { fetched: number };
  openOrders: { checked: number; labelsFound: number; autoCompleted: number; canceled: number; relinked: number };
  shippedOnEtsy: { added: number };
  digital?: number;
  ledger: { fetched: number };
  financials: { filled: number; labelsEstimated: number; shipInfoFilled?: number };
}

/** One line for the user: what the sync changed. */
export function describeSync(r: SyncResult, newOrders: number): string {
  const parts = [
    newOrders && `${newOrders} new order${newOrders === 1 ? "" : "s"}`,
    r.openOrders.labelsFound && `${r.openOrders.labelsFound} label${r.openOrders.labelsFound === 1 ? "" : "s"} bought`,
    r.openOrders.autoCompleted + r.shippedOnEtsy.added &&
      `${r.openOrders.autoCompleted + r.shippedOnEtsy.added} completed on Etsy`,
    r.openOrders.canceled && `${r.openOrders.canceled} canceled`,
    r.digital && `${r.digital} digital download${r.digital === 1 ? "" : "s"} (no label)`,
    r.financials.filled && `profit filled for ${r.financials.filled}`,
    r.financials.labelsEstimated && `${r.financials.labelsEstimated} label estimate${r.financials.labelsEstimated === 1 ? "" : "s"} updated`,
  ].filter(Boolean);
  return parts.length ? `Synced · ${parts.join(" · ")}` : "Synced · nothing new";
}

export function useEtsySyncNow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const before = (await api.get<{ id: string }[]>("/orders")).length;
      const result = await api.post<SyncResult>("/etsy/sync-now");
      const after = (await api.get<{ id: string }[]>("/orders")).length;
      // Orders added by the sync, minus ones it removed as canceled, minus ones it added already shipped.
      const newOrders = Math.max(0, after - before + result.openOrders.canceled - result.shippedOnEtsy.added);
      return { result, message: describeSync(result, newOrders) };
    },
    onSuccess: () => {
      for (const k of ["orders", "ledger", "queue", "parts", "boxes", "summary", "listing-mappings"]) qc.invalidateQueries({ queryKey: [k] });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["etsy-status"] }),
  });
}

export interface Summary {
  generatedAt: string;
  printers: {
    printing: { id: string; label: string; printer: string | null; finishAt: string; minutesLeft: number }[];
    upNext: { id: string; label: string; printer: string | null; startAt: string; minutes: number }[];
    queuedMinutes: number;
  };
  orders: {
    open: number;
    needsPrinting: number;
    readyToPack: number;
    packed: number;
    handled: number;
    replacementsOpen: number;
    unlinked: number;
    shipSoon: { id: string; etsyOrderId: string; buyerName: string; dueAt: string; urgency: "overdue" | "today" | "tomorrow" | "soon"; ready: boolean }[];
  };
  stock: {
    toPrint: { name: string; count: number }[];
    boxAlerts: { name: string; onHand: number; need: number; reorderAt: number | null; short: boolean; low: boolean }[];
    /** Boxes/supplies to reorder within 2 days at the current burn rate. */
    etsyStock?: { sellingOut: number; surges: number; suggestions: number; sellingOutNames: string[] } | null;
    supplyAlerts?: { name: string; unit: string; kind: "box" | "supply"; onHand: number; runsOutOn: string | null; orderBy: string | null }[];
  };
  money: Record<"thisMonth" | "lastMonth", { count: number; gross: number; net: number; expenses: number }> & {
    yearToDate: {
      count: number;
      gross: number;
      net: number;
      expenses: number;
      miles: number;
      mileageDeduction: number;
      /** Whole-business view: earnings − labels − deductible expenses − mileage; capital purchases (line 13) shown apart. */
      business: { earnings: number; refunds: number; labels: number; expenses: number; capital: number; mileage: number; beforeCapital: number; profit: number };
    };
  };
  recentShipped: { id: string; etsyOrderId: string; buyerName: string; shippedAt: string; net: number | null; items: string }[];
  etsy: { connected: boolean; lastLedgerAt: string | null };
}

export function useSummary() {
  return useQuery({ queryKey: ["summary"], queryFn: () => api.get<Summary>("/summary"), refetchInterval: 60_000 });
}

export function usePackOrders() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ ids, packed }: { ids: string[]; packed: boolean }) => api.post<{ changed: number; skipped: number }>("/orders/pack", { ids, packed }),
    onSuccess: () => {
      for (const key of ["orders", "boxes", "parts", "queue"]) qc.invalidateQueries({ queryKey: [key] });
    },
  });
}

export function useShipOrders() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => api.post<{ shipped: number }>("/orders/ship", { ids }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["queue"] });
      qc.invalidateQueries({ queryKey: ["replacements"] }); // a linked replacement ships with its order
    },
  });
}
