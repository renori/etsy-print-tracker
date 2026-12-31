import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import type { ListingMapping } from "../api/types";
import { Modal } from "../components/Modal";
import { PartsPicker, type PartQtyRow } from "../components/PartsPicker";
import { Button, Card, Field, Icon, IconButton, PageHeader, inputClass } from "../components/ui";
import { useConfirm } from "../components/ConfirmDialog";
import { partsApi } from "../api/resources";
import { fmtDateTime } from "../lib/format";

interface UnmappedGroup {
  listingId: string;
  title: string;
  variations: { name: string; value: string }[];
  orders: { id: string; etsyOrderId: string; buyerName: string; packed: boolean; linked: boolean }[];
}

type Draft = Partial<ListingMapping> & { etsyListingId: string; listingTitle: string };

type Combo = { name: string; value: string }[];
interface CoverageOption {
  combo: Combo;
  mappingId: string | null;
  status: "mapped" | "digital" | "unmapped";
  parts: { partId: string; quantity: number }[];
  sales: number;
  guess: { partId: string; name: string } | null;
}
interface EtsyListingRow {
  listingId: string;
  title: string;
  state: string;
  url: string | null;
  digitalListing: boolean;
  options: { name: string; values: string[] }[];
  combos: CoverageOption[];
  sales: number;
}
interface Coverage {
  syncedAt: string | null;
  salesDays: number;
  totals: { listings: number; options: number; unmapped: number };
  listings: EtsyListingRow[];
  stale: { mappingId: string; reason: "notOnEtsy" | "matchesNoOption" | "noOptions" }[];
  hidden?: { listingId: string; title: string; state: string }[];
}

const comboText = (c: Combo) => c.map((v) => v.value).join(" / ");
/** Same rule as the server: the buyer's "Name: Value" text contains the row's text. */
const comboMatches = (c: Combo, contains: string) =>
  c
    .map((v) => `${v.name}: ${v.value}`)
    .join(" ")
    .toLowerCase()
    .includes(contains.toLowerCase());
const STALE_TEXT: Record<Coverage["stale"][number]["reason"], string> = {
  notOnEtsy: "This listing isn't in your shop on Etsy any more (deleted, or a new listing replaced it).",
  matchesNoOption: "Matches none of this listing's current options on Etsy; the option may have been renamed.",
  noOptions: "This listing has no options on Etsy now, so a variation rule never matches.",
};

/** Everything a mapping change can move: the map, which orders are linked, stock "needed", the queue. */
const AFFECTED = ["listing-mappings", "orders", "parts", "queue", "summary"];

export function ListingMap() {
  const confirm = useConfirm();
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ["listing-mappings"], queryFn: () => api.get<ListingMapping[]>("/listing-mappings") });
  const { data: unmapped } = useQuery({
    queryKey: ["listing-mappings", "unmapped"],
    queryFn: () => api.get<UnmappedGroup[]>("/listing-mappings/unmapped"),
    refetchInterval: 60_000,
  });
  const { data: coverage } = useQuery({ queryKey: ["listing-mappings", "etsy-listings"], queryFn: () => api.get<Coverage>("/listing-mappings/etsy-listings") });
  const refresh = useMutation({
    mutationFn: () => api.post<Coverage>("/listing-mappings/etsy-listings/refresh", {}),
    onSuccess: (d) => qc.setQueryData(["listing-mappings", "etsy-listings"], d),
  });
  const { data: partList } = partsApi.useList();
  const partName = (id: string) => partList?.find((p) => p.id === id)?.name ?? "part";
  const [onlyGaps, setOnlyGaps] = useState(true);
  const hideListing = useMutation({
    mutationFn: ({ id, hidden }: { id: string; hidden: boolean }) => api.put<Coverage>(`/listing-mappings/etsy-listings/${id}`, { hidden }),
    onSuccess: (d) => {
      qc.setQueryData(["listing-mappings", "etsy-listings"], d);
      qc.invalidateQueries({ queryKey: ["etsy-stock"] });
    },
  });
  const staleById = new Map((coverage?.stale ?? []).map((x) => [x.mappingId, x.reason]));
  const [editing, setEditing] = useState<Draft | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: ({ id, ...body }: Draft) =>
      id ? api.put<ListingMapping & { relinked: number }>(`/listing-mappings/${id}`, body) : api.post<ListingMapping & { relinked: number }>("/listing-mappings", body),
    onSuccess: (row) => {
      for (const k of AFFECTED) qc.invalidateQueries({ queryKey: [k] });
      setEditing(null);
      setNotice(row.relinked ? `Saved — re-linked ${row.relinked} open order${row.relinked === 1 ? "" : "s"} to stock.` : "Saved.");
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/listing-mappings/${id}`),
    onSuccess: () => {
      for (const k of AFFECTED) qc.invalidateQueries({ queryKey: [k] });
    },
  });

  const rows = [...(data ?? [])].sort(
    (a, b) => a.listingTitle.localeCompare(b.listingTitle) || (a.variationContains ?? "").localeCompare(b.variationContains ?? "")
  );

  return (
    <div className="space-y-5">
      <PageHeader
        title="Listing Map"
        subtitle="Which parts each Etsy listing (and variation) uses. Changes re-link open, unpacked orders right away."
        actions={
          <Button variant="primary" icon="plus" onClick={() => setEditing({ etsyListingId: "", listingTitle: "", parts: [] })}>
            Add mapping
          </Button>
        }
      />

      {notice && (
        <div role="status" className="flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
          <span className="flex items-center gap-2">
            <Icon name="check" className="h-4 w-4" />
            {notice}
          </span>
          <IconButton icon="x" label="Dismiss" onClick={() => setNotice(null)} className="!h-9 !w-9" />
        </div>
      )}

      {(unmapped ?? []).length > 0 && (
        <section aria-label="Unlinked sales" className="space-y-2.5">
          <h2 className="flex items-center gap-2 text-base font-semibold text-amber-800 dark:text-amber-300">
            <Icon name="alert" className="h-5 w-5" />
            Sales not linked to stock
          </h2>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            These open orders match nothing below — usually a listing or variation renamed on Etsy. Map them and the orders link up immediately.
          </p>
          {unmapped!.map((g) => {
            const variation = g.variations.map((v) => `${v.name}: ${v.value}`).join(", ");
            return (
              <Card key={g.listingId + variation} className="border-amber-200 bg-amber-50/60 dark:border-amber-900 dark:bg-amber-950/20">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-[14rem] flex-1">
                    <div className="font-semibold">{g.title}</div>
                    <div className="text-sm">
                      {variation ? (
                        <>
                          Variation <span className="font-medium">{variation}</span>
                        </>
                      ) : (
                        "No variation"
                      )}{" "}
                      <span className="text-neutral-500">· #{g.listingId}</span>
                    </div>
                    <div className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
                      {g.orders.length} order{g.orders.length === 1 ? "" : "s"}: {g.orders.map((o) => o.buyerName + (o.packed ? " (packed)" : !o.linked ? " (no parts)" : "")).join(", ")}
                    </div>
                  </div>
                  <Button
                    variant="primary"
                    icon="plus"
                    onClick={() =>
                      setEditing({
                        etsyListingId: g.listingId,
                        listingTitle: g.title,
                        // The first chosen value (e.g. "Low Profile") is usually the one that decides the parts.
                        variationContains: g.variations[0]?.value ?? null,
                        parts: [],
                      })
                    }
                  >
                    Map it
                  </Button>
                </div>
              </Card>
            );
          })}
        </section>
      )}

      <EtsyListings
        coverage={coverage}
        refreshing={refresh.isPending}
        refreshError={refresh.error ? (refresh.error as Error).message : null}
        onRefresh={() => refresh.mutate()}
        onlyGaps={onlyGaps}
        setOnlyGaps={setOnlyGaps}
        partName={partName}
        onMap={setEditing}
        onHide={(id, hidden) => hideListing.mutate({ id, hidden })}
      />

      {isLoading ? (
        <p className="py-10 text-center text-neutral-500">Loading…</p>
      ) : (
        <section aria-label="Mappings" className="space-y-2.5">
          {rows.map((m) => (
            <Card key={m.id} className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-[14rem] flex-1">
                <div className="font-medium">
                  {m.listingTitle} <span className="text-sm font-normal text-neutral-500">#{m.etsyListingId}</span>
                </div>
                <div className="text-sm text-neutral-600 dark:text-neutral-400">
                  {m.variationContains ? (
                    <>
                      When variation contains <span className="font-medium text-neutral-900 dark:text-neutral-100">“{m.variationContains}”</span>
                    </>
                  ) : (
                    "Any variation"
                  )}{" "}
                  →{" "}
                  {m.parts.map((p) => `${p.quantity}× ${p.part?.name ?? p.partId}${p.part && !p.part.active ? " [inactive]" : ""}`).join(", ") ||
                    "(digital / nothing to print)"}
                </div>
                {m.autoGuessed && <div className="text-xs text-amber-700 dark:text-amber-400">Auto-guessed — please check</div>}
                {staleById.has(m.id) && (
                  <div className="mt-0.5 flex items-start gap-1 text-xs text-amber-700 dark:text-amber-400">
                    <Icon name="alert" className="mt-px h-3.5 w-3.5 shrink-0" />
                    {STALE_TEXT[staleById.get(m.id)!]}
                  </div>
                )}
              </div>
              <div className="flex gap-2">
                <Button icon="edit" onClick={() => setEditing({ ...m })}>
                  Edit
                </Button>
                <IconButton icon="trash" label="Delete mapping" variant="danger" onClick={async () => (await confirm({ message: "Delete this mapping?", confirmLabel: "Delete", danger: true })) && remove.mutate(m.id)} />
              </div>
            </Card>
          ))}
          {rows.length === 0 && <p className="rounded-xl border border-dashed border-neutral-300 py-10 text-center text-neutral-500">No listings mapped yet.</p>}
        </section>
      )}

      {editing && (
        <MappingModal
          initial={editing}
          listings={coverage?.listings ?? []}
          saving={save.isPending}
          error={save.error ? (save.error as Error).message : null}
          onClose={() => setEditing(null)}
          onSave={(d) => save.mutate(d)}
        />
      )}
    </div>
  );
}

function MappingModal({
  initial,
  listings,
  saving,
  error,
  onClose,
  onSave,
}: {
  initial: Draft;
  listings: EtsyListingRow[];
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (d: Draft) => void;
}) {
  const [etsyListingId, setEtsyListingId] = useState(initial.etsyListingId);
  const [listingTitle, setListingTitle] = useState(initial.listingTitle);
  const [variationContains, setVariationContains] = useState(initial.variationContains ?? "");
  const listing = listings.find((l) => l.listingId === etsyListingId.trim());
  const realCombos = listing?.combos.filter((c) => c.combo.length) ?? [];
  const matching = variationContains.trim() ? realCombos.filter((c) => comboMatches(c.combo, variationContains.trim())) : realCombos;
  const [parts, setParts] = useState<PartQtyRow[]>(
    initial.parts?.length ? initial.parts.map((p) => ({ partId: p.partId, quantity: p.quantity })) : [{ partId: "", quantity: 1 }]
  );

  return (
    <Modal title={initial.id ? "Edit mapping" : "Add mapping"} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({
            id: initial.id,
            etsyListingId,
            listingTitle,
            variationContains: variationContains.trim() || null,
            autoGuessed: false,
            parts: parts.filter((p) => p.partId).map((p) => ({ partId: p.partId, quantity: p.quantity })),
          });
        }}
      >
        <Field label="Etsy listing ID">
          <input
            required
            inputMode="numeric"
            list="etsy-listing-ids"
            className={inputClass}
            value={etsyListingId}
            onChange={(e) => {
              setEtsyListingId(e.target.value);
              const l = listings.find((x) => x.listingId === e.target.value.trim());
              if (l) setListingTitle(l.title);
            }}
          />
          <datalist id="etsy-listing-ids">
            {listings.map((l) => (
              <option key={l.listingId} value={l.listingId}>
                {l.title}
              </option>
            ))}
          </datalist>
        </Field>
        <Field label="Listing title">
          <input required className={inputClass} value={listingTitle} onChange={(e) => setListingTitle(e.target.value)} />
        </Field>
        <Field label="Variation contains" hint='Matches when the buyer’s chosen option includes this text, e.g. "Low Profile". Leave blank to match any variation.'>
          <input className={inputClass} list="etsy-option-values" value={variationContains} onChange={(e) => setVariationContains(e.target.value)} />
          <datalist id="etsy-option-values">
            {(listing?.options ?? []).flatMap((o) => o.values.map((v) => <option key={`${o.name}:${v}`} value={v}>{o.name}</option>))}
          </datalist>
        </Field>
        {realCombos.length > 0 && (
          <div className="rounded-lg bg-neutral-50 p-2.5 text-sm dark:bg-neutral-800/60" aria-live="polite">
            {matching.length ? (
              <>
                <span className="text-neutral-600 dark:text-neutral-400">
                  {variationContains.trim() ? `Matches ${matching.length} of ${realCombos.length} options on Etsy:` : `Every option (${realCombos.length}) unless a more specific row matches:`}
                </span>{" "}
                {matching.map((c) => comboText(c.combo)).join(", ")}
              </>
            ) : (
              <span className="text-amber-700 dark:text-amber-400">Matches none of this listing's options on Etsy: {realCombos.map((c) => comboText(c.combo)).join(", ")}.</span>
            )}
          </div>
        )}
        <div>
          <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">Parts each sale uses</span>
          <PartsPicker rows={parts} onChange={setParts} />
          <p className="mt-1 text-xs text-neutral-500">No parts = digital / nothing to print.</p>
        </div>
        {error && <p className="rounded-lg border border-red-200 bg-red-50 p-2 text-sm text-red-700">{error}</p>}
        <Button type="submit" variant="primary" size="lg" disabled={saving} className="w-full">
          {saving ? "Saving…" : "Save"}
        </Button>
      </form>
    </Modal>
  );
}

/** The shop's listings from Etsy, each option and what the map does with it. */
function EtsyListings({
  coverage,
  refreshing,
  refreshError,
  onRefresh,
  onlyGaps,
  setOnlyGaps,
  partName,
  onMap,
  onHide,
}: {
  coverage: Coverage | undefined;
  refreshing: boolean;
  refreshError: string | null;
  onRefresh: () => void;
  onlyGaps: boolean;
  setOnlyGaps: (v: boolean) => void;
  partName: (id: string) => string;
  onMap: (d: Draft) => void;
  onHide: (listingId: string, hidden: boolean) => void;
}) {
  const [showHidden, setShowHidden] = useState(false);
  if (!coverage) return null;
  const hidden = coverage.hidden ?? [];
  const { totals } = coverage;
  const shown = coverage.listings.filter((l) => l.state !== "removed" && (!onlyGaps || l.combos.some((c) => c.status === "unmapped")));
  const draftFor = (l: EtsyListingRow, c: CoverageOption | null): Draft => ({
    etsyListingId: l.listingId,
    listingTitle: l.title,
    // One option: its value. Several properties: the first one's value; edit it to the one that decides the parts.
    variationContains: c?.combo[0]?.value ?? null,
    parts: c?.guess ? [{ partId: c.guess.partId, quantity: 1 }] : [],
  });

  return (
    <section aria-label="Etsy listings" className="space-y-2.5 rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="font-semibold">Your Etsy listings</h2>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            {coverage.syncedAt ? (
              <>
                {totals.options - totals.unmapped} of {totals.options} options across {totals.listings} listings are mapped
                {totals.unmapped > 0 && <span className="font-medium text-amber-700 dark:text-amber-400"> · {totals.unmapped} not yet</span>}. Pulled from Etsy{" "}
                {fmtDateTime(coverage.syncedAt)}; sync refreshes this hourly.
              </>
            ) : (
              "Not pulled from Etsy yet. It happens on the next sync, or refresh now."
            )}
          </p>
        </div>
        <Button size="sm" icon="refresh" onClick={onRefresh} disabled={refreshing}>
          {refreshing ? "Refreshing…" : "Refresh from Etsy"}
        </Button>
      </div>
      {refreshError && <p className="rounded-lg border border-red-200 bg-red-50 p-2 text-sm text-red-700">{refreshError}</p>}
      {coverage.syncedAt && (
        <label className="flex min-h-9 items-center gap-2 text-sm">
          <input type="checkbox" checked={onlyGaps} onChange={(e) => setOnlyGaps(e.target.checked)} className="h-4 w-4" />
          Only listings with unmapped options
        </label>
      )}
      {coverage.syncedAt && shown.length === 0 && <p className="text-sm text-neutral-500">{onlyGaps ? "Every option on Etsy is mapped." : "No listings."}</p>}
      <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
        {shown.map((l) => {
          const multi = l.combos.length > 1 && l.combos.every((c) => c.status === "unmapped");
          return (
            <li key={l.listingId} className="py-2.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <span className="font-medium">{l.title}</span>{" "}
                  <span className="text-xs text-neutral-500">
                    {l.url ? (
                      <a href={l.url} target="_blank" rel="noreferrer" className="underline">
                        #{l.listingId}
                      </a>
                    ) : (
                      `#${l.listingId}`
                    )}
                    {l.state !== "active" && ` · ${l.state.replace("_", " ")}`}
                    {l.digitalListing && " · digital download"}
                    {` · ${l.sales} sold in ${coverage.salesDays} days`}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {multi && (
                    <Button size="sm" onClick={() => onMap(draftFor(l, null))}>
                      Map all options the same
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => onHide(l.listingId, true)} aria-label={`Hide ${l.title}`}>
                    Hide
                  </Button>
                </div>
              </div>
              <ul className="mt-1 space-y-1">
                {l.combos.map((c) => (
                  <li key={comboText(c.combo) || "-"} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <span className="min-w-0 flex-1">
                      <span className={c.combo.length ? "" : "text-neutral-500"}>{comboText(c.combo) || "No options"}</span>
                      {c.sales > 0 && <span className="text-xs text-neutral-500"> · {c.sales} sold</span>}
                      <span className="block text-xs text-neutral-500">
                        {c.status === "unmapped" ? (
                          <span className="text-amber-700 dark:text-amber-400">
                            Not mapped{c.guess ? ` · looks like ${c.guess.name}` : ""}
                          </span>
                        ) : c.status === "digital" ? (
                          "→ digital / nothing to print"
                        ) : (
                          `→ ${c.parts.map((p) => `${p.quantity}× ${partName(p.partId)}`).join(", ")}`
                        )}
                      </span>
                    </span>
                    {c.status === "unmapped" && (
                      <Button size="sm" variant="primary" onClick={() => onMap(draftFor(l, c))} aria-label={`Map ${l.title} ${comboText(c.combo)}`}>
                        Map
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
      {hidden.length > 0 && (
        <div className="border-t border-neutral-100 pt-2 text-sm dark:border-neutral-800">
          <button type="button" className="min-h-9 text-neutral-600 underline dark:text-neutral-400" onClick={() => setShowHidden(!showHidden)} aria-expanded={showHidden}>
            {hidden.length} hidden listing{hidden.length === 1 ? "" : "s"} (one-offs, custom orders)
          </button>
          {showHidden && (
            <ul className="mt-1 space-y-1">
              {hidden.map((h) => (
                <li key={h.listingId} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 flex-1">
                    {h.title} <span className="text-xs text-neutral-500">#{h.listingId}{h.state !== "active" ? ` · ${h.state.replace("_", " ")}` : ""}</span>
                  </span>
                  <Button size="sm" onClick={() => onHide(h.listingId, false)}>
                    Show again
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
