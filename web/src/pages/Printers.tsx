import { ResourceTablePage } from "../components/ResourceTablePage";
import { printersApi, useDepreciation, useSetDepreciationAuto } from "../api/resources";
import type { Printer } from "../api/types";
import type { Column } from "../components/DataTable";
import type { FieldConfig } from "../components/FieldForm";
import { Card } from "../components/ui";
import { fmtMoney } from "../lib/format";

const rate = (n: number | null | undefined) => (n == null ? "—" : `$${n.toFixed(2)}/hr`);

/** Hourly machine cost per printer and the shop rate that sets each part's Depreciation. */
function DepreciationCard() {
  const { data } = useDepreciation();
  const setAuto = useSetDepreciationAuto();
  if (!data) return null;
  const priced = data.printers.some((p) => p.rate != null);

  return (
    <Card className="mb-6 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Depreciation per print hour</h2>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            For margins and pricing, not taxes (those deduct the purchase in full). (purchase − resale) ÷ (years × print hours a year) + wear parts.
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="h-5 w-5" checked={data.auto} disabled={setAuto.isPending} onChange={(e) => setAuto.mutate(e.target.checked)} />
          Set part depreciation from these rates
        </label>
      </div>

      <ul className="divide-y divide-neutral-100 text-sm dark:divide-neutral-800">
        {data.printers.map((p) => (
          <li key={p.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2">
            <div className="min-w-0">
              <span className="font-medium">{p.name}</span>
              {!p.active && <span className="text-xs text-neutral-500"> (inactive, left out)</span>}
              <div className="text-xs text-neutral-500">
                {p.hoursPerYear.toLocaleString()} print hrs/yr{" "}
                {p.hoursSource === "measured"
                  ? `(measured: ${p.loggedHours} hrs over ${p.loggedDays} days)`
                  : p.hoursSource === "typed"
                    ? "(typed in)"
                    : "(assumed 8 hrs/day until there's 2 weeks of print log)"}
                {p.lossPerYear != null && ` · loses ${fmtMoney(p.lossPerYear)}/yr`}
                {p.wearPerHour > 0 && ` · wear $${p.wearPerHour.toFixed(2)}/hr`}
              </div>
              {p.missing.length > 0 && <div className="text-xs text-amber-700 dark:text-amber-400">Add {p.missing.join(" and ")} (Edit) to get its rate.</div>}
            </div>
            <span className="font-semibold tabular-nums">{rate(p.rate)}</span>
          </li>
        ))}
      </ul>

      <p className="rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-200">
        {data.shopRate == null
          ? "Add a purchase price to a printer to work out its rate. Until then, parts keep the Depreciation you typed in."
          : data.auto
            ? `Shop rate ${rate(data.shopRate)} (printers weighted by how much each prints). Every part's Depreciation is its print hours × this, and its Total cost moves with it.`
            : `Shop rate ${rate(data.shopRate)}. Parts keep the Depreciation you typed in; tick the box to use this instead.`}
        {priced && data.printers.some((p) => p.hoursSource === "measured") && " Measured hours only count plates started in the Print Queue, so log prints you start by hand."}
      </p>
    </Card>
  );
}

const columns: Column<Printer>[] = [
  { key: "name", label: "Printer" },
  { key: "active", label: "Active", render: (p) => (p.active ? "Yes" : "No") },
  { key: "purchasePrice", label: "Bought for", render: (p) => fmtMoney(p.purchasePrice) },
  { key: "resaleValue", label: "Resale", render: (p) => fmtMoney(p.resaleValue) },
  { key: "lifeYears", label: "Life", render: (p) => (p.lifeYears != null ? `${p.lifeYears} yrs` : "—") },
  { key: "notes", label: "Notes" },
];

const fields: FieldConfig[] = [
  { key: "name", label: "Name", type: "text", required: true },
  { key: "active", label: "Active", type: "boolean", defaultValue: true },
  { key: "purchasePrice", label: "Purchase price (incl. tax and add-ons like an AMS)", type: "number" },
  { key: "resaleValue", label: "Expected resale value at the end (blank = 0)", type: "number" },
  { key: "lifeYears", label: "Years you expect to run it", type: "number" },
  { key: "hoursPerYear", label: "Print hours a year (blank = measured from the print queue)", type: "number" },
  { key: "wearPerHour", label: "Wear parts per print hour, $ (hotends, plates, nozzles; e.g. 0.03)", type: "number" },
  { key: "notes", label: "Notes", type: "text" },
];

export function Printers() {
  return (
    <>
      <DepreciationCard />
      <ResourceTablePage title="Printers" description="Untick Active to take a printer out of the schedule." hooks={printersApi} columns={columns} fields={fields} itemLabel="printer" />
    </>
  );
}
