import { useMemo, useState } from "react";
import { ResourceTablePage } from "../components/ResourceTablePage";
import { partsApi } from "../api/resources";
import type { Part } from "../api/types";
import type { Derive, FieldConfig } from "../components/FieldForm";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import type { Column } from "../components/DataTable";
import { fmtMoney } from "../lib/format";

interface Pricing {
  filamentPricePerKg: number | null;
  electricityPerHour: number | null;
  laborPerMinute: number | null;
  depreciationPerHour: number | null;
  depreciationFromPrinters: boolean;
  margin: number | null;
  packages: Record<string, { shippingBoxCost: number; bagCost: number; wrappingCost: number; parts: number }>;
  basedOn: number;
}

const COSTS = ["filamentCost", "electricityCost", "depreciation", "shippingBoxCost", "bagCost", "wrappingCost", "hardwareCost", "laborCost"];
const r3 = (n: number) => String(Number(n.toFixed(3)));
const usd = (n: number, d = 2) => `$${n.toFixed(d)}`;

/** The catalog's usual rates applied to this part: filled in until you type your own, which then shows the suggestion instead. */
function partDerive(p: Pricing | undefined): Derive | undefined {
  if (!p) return undefined;
  return (v) => {
    const n = (k: string) => (v[k] === "" || v[k] == null ? null : Number(v[k]));
    const out: ReturnType<Derive> = {};
    const mins = n("printMinutes");
    const hours = mins != null ? mins / 60 : null;
    if (p.filamentPricePerKg != null) out.filamentPricePerKg = { value: String(p.filamentPricePerKg), hint: "what most parts use" };
    const g = n("filamentGrams");
    const kg = n("filamentPricePerKg");
    if (g != null && kg != null) out.filamentCost = { value: r3((g / 1000) * kg), hint: `${g} g × ${usd(kg)}/kg` };
    if (hours != null && p.electricityPerHour != null)
      out.electricityCost = { value: r3(hours * p.electricityPerHour), hint: `${hours.toFixed(2)} print h × ${usd(p.electricityPerHour, 3)}/h, the usual rate` };
    if (hours != null && p.depreciationPerHour != null)
      out.depreciation = {
        value: r3(hours * p.depreciationPerHour),
        hint: `${hours.toFixed(2)} print h × ${usd(p.depreciationPerHour, 3)}/h${p.depreciationFromPrinters ? " from printer rates" : ", the usual rate"}`,
      };
    const touch = n("touchTimeMinutes");
    if (touch != null && p.laborPerMinute != null)
      out.laborCost = { value: r3(touch * p.laborPerMinute), hint: `${touch} min × ${usd(p.laborPerMinute, 3)}/min (${usd(p.laborPerMinute * 60)}/h)` };
    const pkg = typeof v.packageType === "string" ? p.packages[v.packageType] : undefined;
    if (pkg) {
      const why = pkg.parts ? `usual for ${v.packageType}` : "box cost on Shipping Supplies";
      out.shippingBoxCost = { value: r3(pkg.shippingBoxCost), hint: why };
      out.bagCost = { value: r3(pkg.bagCost), hint: why };
      out.wrappingCost = { value: r3(pkg.wrappingCost), hint: why };
    }
    const total = COSTS.reduce((s, k) => s + (n(k) ?? 0), 0);
    out.cost = { value: r3(total), hint: "sum of the costs above" };
    const list = n("listPrice");
    if (list && list > 0) out.margin = { value: String(Number(((list - total) / list).toFixed(3))), hint: `(list − cost) ÷ list = ${Math.round(((list - total) / list) * 100)}%` };
    else if (p.margin != null && total > 0 && p.margin < 1) {
      // Offered only, never filled: the price is your call.
      out.listPrice = { value: (Math.ceil(total / (1 - p.margin)) - 0.01).toFixed(2), hint: `about your usual ${Math.round(p.margin * 100)}% margin`, auto: false };
    }
    return out;
  };
}

const baseFields: FieldConfig[] = [
  { key: "name", label: "Name", type: "text", required: true },
  { key: "description", label: "Description", type: "text" },
  { key: "printMinutes", label: "Print minutes", type: "number", required: true },
  { key: "filamentGrams", label: "Filament (g)", type: "number", required: true },
  { key: "filamentPricePerKg", label: "Filament price/kg", type: "number", required: true },
  { key: "filamentCost", label: "Filament cost", type: "number", required: true },
  { key: "electricityCost", label: "Electricity cost", type: "number" },
  { key: "depreciation", label: "Depreciation (set automatically from printer rates when those are filled in on Printers)", type: "number" },
  { key: "shippingBoxCost", label: "Shipping box cost", type: "number" },
  { key: "bagCost", label: "Bag cost", type: "number" },
  { key: "wrappingCost", label: "Wrapping cost", type: "number" },
  { key: "hardwareCost", label: "Hardware cost", type: "number" },
  { key: "laborCost", label: "Labor cost", type: "number" },
  { key: "touchTimeMinutes", label: "Touch time (min)", type: "number" },
  { key: "cost", label: "Total cost", type: "number", required: true },
  { key: "listPrice", label: "List price", type: "number" },
  { key: "margin", label: "Margin (0-1)", type: "number" },
  { key: "packageType", label: "Package type", type: "text" },
  { key: "shipWeightOz", label: "Ship weight (oz, one unit bagged/wrapped; blank = filament weight)", type: "number" },
  { key: "onHand", label: "On hand", type: "number" },
  { key: "active", label: "Active", type: "boolean", defaultValue: true },
  { key: "printAhead", label: "Suggest printing ahead (What to Print)", type: "boolean", defaultValue: true },
];

export function Parts() {
  const [showInactive, setShowInactive] = useState(false);
  const { data: all } = partsApi.useList();
  const { mutate: update, isPending } = partsApi.useUpdate();
  const inactiveCount = (all ?? []).filter((p) => !p.active).length;
  const { data: pricing } = useQuery({ queryKey: ["parts", "pricing"], queryFn: () => api.get<Pricing>("/parts/pricing") });
  const derive = useMemo(() => partDerive(pricing), [pricing]);
  const fields = useMemo(
    () =>
      baseFields.map((f) =>
        f.key === "packageType" && pricing
          ? {
              ...f,
              suggestions: Object.entries(pricing.packages)
                .sort((a, b) => b[1].parts - a[1].parts)
                .map(([name, x]) => ({ value: name, hint: usd(x.shippingBoxCost + x.bagCost + x.wrappingCost) })),
            }
          : f,
      ),
    [pricing],
  );

  const hooks = useMemo(
    () => ({
      ...partsApi,
      useList: () => {
        const q = partsApi.useList();
        return { ...q, data: q.data?.filter((p) => showInactive || p.active) };
      },
    }),
    [showInactive]
  );

  const columns: Column<Part>[] = [
    {
      key: "name",
      label: "Part",
      render: (p) => (p.active ? p.name : <span className="text-neutral-500">{p.name} (inactive)</span>),
    },
    { key: "printMinutes", label: "Print min" },
    { key: "cost", label: "Cost", render: (p) => fmtMoney(p.cost) },
    { key: "listPrice", label: "List price", render: (p) => fmtMoney(p.listPrice) },
    { key: "margin", label: "Margin", render: (p) => (p.margin != null ? `${Math.round(p.margin * 100)}%` : "—") },
    { key: "onHand", label: "On hand" },
    {
      key: "active",
      label: "Active",
      render: (p) => (
        <button
          type="button"
          role="switch"
          aria-checked={p.active}
          aria-label={`${p.active ? "Deactivate" : "Activate"} ${p.name}`}
          disabled={isPending}
          onClick={() => update({ id: p.id, data: { active: !p.active } })}
          className={`min-h-11 md:min-h-9 rounded-full px-3 text-xs font-medium ${
            p.active ? "bg-emerald-100 text-emerald-800 hover:bg-emerald-200" : "bg-neutral-200 text-neutral-700 hover:bg-neutral-300"
          }`}
        >
          {p.active ? "Active" : "Inactive"}
        </button>
      ),
    },
  ];

  return (
    <div>
      <ResourceTablePage
        title="Parts Catalog"
        description="Inactive parts are hidden from stock, part pickers and new plates — unless an open order still needs them."
        hooks={hooks}
        columns={columns}
        fields={fields}
        derive={derive}
      />
      {inactiveCount > 0 && (
        <label className="mt-3 flex min-h-10 items-center gap-2 text-sm text-neutral-600 dark:text-neutral-400">
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
          Show {inactiveCount} inactive part{inactiveCount === 1 ? "" : "s"}
        </label>
      )}
    </div>
  );
}
