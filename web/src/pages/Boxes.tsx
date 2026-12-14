import { ResourceTablePage } from "../components/ResourceTablePage";
import { boxesApi, suppliesApi } from "../api/resources";
import type { Box, Supply } from "../api/types";
import { SupplyBurn } from "../components/SupplyBurn";
import type { Column } from "../components/DataTable";
import type { FieldConfig } from "../components/FieldForm";
import { fmtMoney } from "../lib/format";
import { ExportRatesCard } from "../components/ExportRatesCard";

const isLow = (b: Box) => b.reorderAt != null && b.onHand <= b.reorderAt;

const columns: Column<Box>[] = [
  { key: "name", label: "Box / mailer" },
  {
    key: "onHand",
    label: "On hand",
    render: (b) => <span className={isLow(b) ? "font-semibold text-red-700" : "font-semibold"}>{b.onHand}</span>,
  },
  { key: "reorderAt", label: "Reorder at", render: (b) => (b.reorderAt ?? "—") as React.ReactNode },
  { key: "status", label: "", render: (b) => (isLow(b) ? <span className="rounded bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700">Reorder</span> : null) },
  { key: "costEach", label: "Cost each", render: (b) => fmtMoney(b.costEach) },
  { key: "quoteWeightOz", label: "Quote as", render: (b) => (b.quoteWeightOz != null ? (b.quoteWeightOz % 16 === 0 ? `${b.quoteWeightOz / 16} lb` : `${b.quoteWeightOz} oz`) : "—") },
  { key: "packSize", label: "Pack", render: (b) => (b.packSize ?? "—") as React.ReactNode },
  { key: "notes", label: "Notes" },
];

const supplyColumns: Column<Supply>[] = [
  { key: "name", label: "Supply" },
  { key: "onHand", label: "On hand", render: (s) => `${Math.round(s.onHand * 10) / 10} ${s.unit ?? ""}` },
  { key: "packagesPerUnit", label: "Packages each", render: (s) => (s.packagesPerUnit === 1 ? "1" : `~${s.packagesPerUnit}`) },
  { key: "onlyFor", label: "Used with", render: (s) => s.onlyFor || "every package" },
  { key: "packSize", label: "Pack", render: (s) => (s.packSize ?? "—") as React.ReactNode },
  { key: "notes", label: "Notes" },
];

const supplyFields: FieldConfig[] = [
  { key: "name", label: "Name (e.g. 4x6 thermal labels, packing tape)", type: "text", required: true },
  { key: "unit", label: "Unit (e.g. labels, rolls, pouches)", type: "text" },
  { key: "onHand", label: "On hand", type: "number", defaultValue: 0 },
  { key: "packagesPerUnit", label: "Packages one unit covers: 1 for a label or pouch, ~40 for a roll of tape", type: "number", defaultValue: 1 },
  { key: "onlyFor", label: "Only used with these box sizes (comma-separated, e.g. 9x6x2, 8x4x1 mailer). Blank = every package", type: "text" },
  { key: "packSize", label: "Pack size: how many come in one purchase", type: "number" },
  { key: "leadDays", label: "Delivery days: from ordering to in hand (blank = 3)", type: "number" },
  { key: "notes", label: "Notes (supplier, link…)", type: "text" },
];

const fields: FieldConfig[] = [
  { key: "name", label: 'Name (match the sheet\'s "Package", e.g. 13x10x3)', type: "text", required: true },
  { key: "onHand", label: "On hand", type: "number", defaultValue: 0 },
  { key: "reorderAt", label: "Reorder when at or below", type: "number" },
  { key: "costEach", label: "Cost each", type: "number" },
  { key: "quoteWeightOz", label: "Quote as (oz): every order in this box is quoted at this weight (16 = 1 lb)", type: "number" },
  { key: "packSize", label: "Pack size: how many come in one purchase (e.g. 50)", type: "number" },
  { key: "leadDays", label: "Delivery days: from ordering to in hand (blank = 3)", type: "number" },
  { key: "weightOz", label: "Empty weight (oz), only used when Quote as is blank", type: "number" },
  { key: "notes", label: "Notes (supplier, link…)", type: "text" },
];

export function Boxes() {
  return (
    <>
    <SupplyBurn />
    <ResourceTablePage
      title="Shipping Boxes"
      description="Ticking Packed on an order takes one of its box off this count (unticking puts it back)."
      hooks={boxesApi}
      columns={columns}
      fields={fields}
      itemLabel="box"
    />
    <div className="mt-8">
      <ResourceTablePage
        title="Packing Supplies"
        description="Labels, tape, pouches, paper. Packing an order uses its share (e.g. 1 label, 1/40 of a roll of tape); fix the count any time by editing On hand."
        hooks={suppliesApi}
        columns={supplyColumns}
        fields={supplyFields}
        itemLabel="supply"
      />
    </div>
    <ExportRatesCard />
    </>
  );
}
