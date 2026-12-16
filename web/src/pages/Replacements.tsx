import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ordersApi, replacementsApi, useLabelBoughtOn, useShipReplacement } from "../api/resources";
import { api } from "../api/client";
import type { Order, Replacement } from "../api/types";
import { SuggestInput, type SuggestOption } from "../components/SuggestInput";
import { fmtDate, fmtMoney } from "../lib/format";
import { Modal } from "../components/Modal";
import { PartsPicker, type PartQtyRow } from "../components/PartsPicker";
import { Button, EtsyOrderLink, btn, inputClass } from "../components/ui";
import { useConfirm } from "../components/ConfirmDialog";

/** Delete a replacement completely, after saying exactly what goes with it. */
function DeleteReplacement({ r }: { r: Replacement }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const del = useMutation({
    mutationFn: () => api.del(`/replacements/${r.id}`),
    onSuccess: () => {
      for (const k of ["replacements", "orders", "queue", "parts", "boxes", "expenses", "summary"]) qc.invalidateQueries({ queryKey: [k] });
    },
  });
  return (
    <>
      <button
        type="button"
        disabled={del.isPending}
        className="min-h-8 text-xs text-neutral-500 underline hover:text-red-700"
        onClick={async () => {
          const p = await api.get<{ order: { etsyOrderId: string; etsy: boolean; packed: boolean; shipped: boolean } | null; expenses: number; expenseTotal: number }>(
            `/replacements/${r.id}/delete-preview`,
          );
          const also = [
            p.order && !p.order.etsy && `its order ${p.order.etsyOrderId}${p.order.shipped ? " (shipped)" : p.order.packed ? " (packed parts and box go back on the shelf)" : ""}`,
            p.expenses > 0 && `the ${p.expenses} expense${p.expenses > 1 ? "s" : ""} it logged (${fmtMoney(p.expenseTotal)}: parts cost and label)`,
          ].filter(Boolean);
          const msg =
            `Delete replacement ${r.code} for ${r.buyerName} completely? This can't be undone.` +
            (also.length ? ` Also deleted: ${also.join(", and ")}.` : "") +
            (p.order?.etsy ? ` Etsy order ${p.order.etsyOrderId} stays; it's just unlinked.` : "") +
            (r.shipped ? " If it really was sent, Cancel isn't available, so only delete it if it was entered by mistake." : "");
          if (await confirm({ message: msg, confirmLabel: "Delete", cancelLabel: "Keep it", danger: true })) del.mutate();
        }}
      >
        Delete
      </button>
      {del.error && <span className="text-xs text-red-700">{(del.error as Error).message}</span>}
    </>
  );
}

/** Cancel an unshipped replacement (and its tracker-made order), or undo a cancel. */
function CancelReplacement({ r }: { r: Replacement }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [note, setNote] = useState<string | null>(null);
  const refresh = () => {
    for (const k of ["replacements", "orders", "queue", "parts", "boxes"]) qc.invalidateQueries({ queryKey: [k] });
  };
  const cancel = useMutation({
    mutationFn: () => api.post<{ order: "removed" | "unlinked" | null; orderId?: string }>(`/replacements/${r.id}/cancel`, {}),
    onSuccess: (res) => {
      refresh();
      if (res.order === "unlinked") setNote(`Etsy order ${res.orderId} is still open: cancel it on Etsy.`);
    },
  });
  const undo = useMutation({ mutationFn: () => api.post(`/replacements/${r.id}/uncancel`, {}), onSuccess: refresh });

  if (r.canceled)
    return (
      <div className="flex flex-col items-end gap-1">
        <span className="rounded bg-neutral-200 px-2 py-1 text-xs font-medium text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">Canceled {fmtDate(r.canceledAt)}</span>
        {note && <span className="max-w-60 text-right text-xs text-amber-700 dark:text-amber-400">{note}</span>}
        <button type="button" className="min-h-8 text-xs text-neutral-500 underline" disabled={undo.isPending} onClick={() => undo.mutate()}>
          Undo cancel
        </button>
      </div>
    );
  if (r.shipped) return null;
  const etsy = r.order && /^\d+$/.test(r.order.etsyOrderId);
  return (
    <>
      <button
        type="button"
        disabled={cancel.isPending}
        className="min-h-8 text-xs text-neutral-500 underline hover:text-red-700"
        onClick={async () => {
          const what = !r.order
            ? "It won't be printed or shipped."
            : etsy
              ? `It's unlinked from Etsy order ${r.order.etsyOrderId}, which stays open: cancel that one on Etsy.`
              : `Its order on Active Orders is removed too${r.order.status !== "SHIPPED" ? "; if it was packed, the parts and box go back on the shelf" : ""}.`;
          if (await confirm({ message: `Cancel replacement ${r.code} for ${r.buyerName}? ${what}`, confirmLabel: "Cancel replacement", cancelLabel: "Keep it", danger: true })) cancel.mutate();
        }}
      >
        Cancel replacement
      </button>
      {cancel.error && <span className="text-xs text-red-700">{(cancel.error as Error).message}</span>}
    </>
  );
}

export function Replacements() {
  const { data, isLoading } = replacementsApi.useList();
  const qc = useQueryClient();
  const create = useMutation({
    mutationFn: (data: Record<string, unknown>) => api.post<Replacement>("/replacements", data),
    onSuccess: () => {
      for (const k of ["replacements", "orders", "queue"]) qc.invalidateQueries({ queryKey: [k] });
      setCreating(false);
    },
  });
  const { mutate: ship } = useShipReplacement();
  const boughtOn = useLabelBoughtOn();
  const addOrder = useMutation({
    mutationFn: (id: string) => api.post<Replacement>(`/replacements/${id}/order`, {}),
    onSuccess: () => {
      for (const k of ["replacements", "orders", "queue"]) qc.invalidateQueries({ queryKey: [k] });
    },
  });
  const [labelCostDraft, setLabelCostDraft] = useState<Record<string, string>>({});
  const [creating, setCreating] = useState(false);

  return (
    <div>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Replacements</h1>
        <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
          New Replacement
        </Button>
      </div>
      <p className="mb-4 text-sm text-neutral-500">Shipping logs a COGS expense automatically, plus a shipping line if you give it a label cost. Labels bought on Etsy are already in Etsy's records, so the tax export doesn't count them twice.</p>
      {addOrder.error && <p className="mb-3 text-sm text-red-700">{(addOrder.error as Error).message}</p>}
      {isLoading ? (
        <p className="text-neutral-400">Loading…</p>
      ) : (
        <div className="space-y-3">
          {data?.map((r) => (
            <div key={r.id} className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="font-medium">
                    {r.code} — {r.buyerName}
                  </div>
                  <div className="text-sm text-neutral-500">
                    Needs: {r.parts.map((p) => `${p.quantity}× ${p.part?.name ?? p.partId}`).join(", ")}
                  </div>
                  {r.order && (
                    <div className="mt-0.5 text-sm">
                      {/^\d+$/.test(r.order.etsyOrderId) ? "Ships as Etsy order " : "On Active Orders as "}
                      <EtsyOrderLink id={r.order.etsyOrderId} />
                      {r.order.status !== "SHIPPED" && <span className="text-neutral-500"> · marked shipped when that order ships</span>}
                    </div>
                  )}
                  <div className="text-xs text-neutral-400">
                    Requested {fmtDate(r.requestedAt)} · COGS logged {fmtDate(r.cogsLoggedAt)} · Label logged {fmtDate(r.labelLoggedAt)}
                  </div>
                  {!(r.order && /^\d+$/.test(r.order.etsyOrderId)) && (
                    <label className="mt-1.5 flex items-center gap-2 text-sm">
                      <span className="text-neutral-600 dark:text-neutral-400">Label bought on</span>
                      <select
                        className={`${inputClass} !w-auto !min-h-9 !py-1`}
                        value={r.labelBoughtOn ?? "Etsy"}
                        onChange={(e) => boughtOn.mutate({ id: r.id, where: e.target.value })}
                      >
                        {["Etsy", "Pirate Ship", "Other"].map((w) => (
                          <option key={w}>{w}</option>
                        ))}
                      </select>
                    </label>
                  )}
                  <div className="mt-1">
                    <DeleteReplacement r={r} />
                  </div>
                </div>
                {r.canceled ? (
                  <CancelReplacement r={r} />
                ) : r.shipped ? (
                  <span className="rounded bg-emerald-100 px-2 py-1 text-xs font-medium text-emerald-700 dark:bg-emerald-900 dark:text-emerald-300">
                    Shipped · label {fmtMoney(r.labelCost)}
                    {r.order && /^\d+$/.test(r.order.etsyOrderId) && " (on the Etsy order)"}
                  </span>
                ) : r.order ? (
                  <div className="flex flex-col items-end gap-1">
                    <span className="rounded bg-sky-100 px-2 py-1 text-xs font-medium text-sky-800 dark:bg-sky-950 dark:text-sky-300">{/^\d+$/.test(r.order.etsyOrderId) ? "Linked to Etsy order" : "On Active Orders"}</span>
                    <CancelReplacement r={r} />
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button icon="plus" onClick={() => addOrder.mutate(r.id)} disabled={addOrder.isPending}>
                      Add to Active Orders
                    </Button>
                    <input
                      type="number"
                      placeholder="Label cost"
                      className={`${inputClass} !w-28`}
                      value={labelCostDraft[r.id] ?? ""}
                      onChange={(e) => setLabelCostDraft((prev) => ({ ...prev, [r.id]: e.target.value }))}
                    />
                    <button
                      onClick={() => ship({ id: r.id, labelCost: labelCostDraft[r.id] ? Number(labelCostDraft[r.id]) : undefined, labelBoughtOn: r.labelBoughtOn })}
                      className={btn("success")}
                    >
                      Ship
                    </button>
                    <CancelReplacement r={r} />
                  </div>
                )}
              </div>
            </div>
          ))}
          {(data ?? []).length === 0 && <p className="text-neutral-400">No replacements logged.</p>}
        </div>
      )}

      {creating && (
        <NewReplacementModal
          onClose={() => {
            create.reset();
            setCreating(false);
          }}
          onSave={(data) => create.mutate(data)}
          saving={create.isPending}
          error={create.error as Error | null}
        />
      )}
    </div>
  );
}

function NewReplacementModal({ onClose, onSave, saving, error }: { onClose: () => void; onSave: (data: Record<string, unknown>) => void; saving: boolean; error: Error | null }) {
  const { data: orders } = ordersApi.useList();
  const { data: next } = useQuery({ queryKey: ["replacements", "next-code"], queryFn: () => api.get<{ code: string }>("/replacements/next-code") });
  const [code, setCode] = useState<string | null>(null);
  const [buyerName, setBuyerName] = useState("");
  const [originalOrderId, setOriginalOrderId] = useState("");
  const [parts, setParts] = useState<PartQtyRow[]>([{ partId: "", quantity: 1 }]);
  const [createOrder, setCreateOrder] = useState(true);
  const [shipBy, setShipBy] = useState("");

  // Real Etsy orders, newest first: suggestions for the buyer and the original order #.
  const etsyOrders = useMemo(
    () => (orders ?? []).filter((o) => /^\d+$/.test(o.etsyOrderId)).sort((a, b) => +new Date(b.orderedAt) - +new Date(a.orderedAt)),
    [orders],
  );
  const firstItem = (o: Order) => o.itemsRaw.split("\n")[0].replace(/^\d+\s*[x×]\s*/i, "").slice(0, 60);
  const orderOptions: SuggestOption[] = useMemo(
    () => etsyOrders.map((o) => ({ value: o.etsyOrderId, detail: `${o.buyerName} · ${fmtDate(o.orderedAt)} · ${firstItem(o)}`, search: o.buyerName })),
    [etsyOrders],
  );
  const buyerOptions: SuggestOption[] = useMemo(() => {
    const latest = new Map<string, Order>();
    for (const o of etsyOrders) if (!latest.has(o.buyerName.toLowerCase())) latest.set(o.buyerName.toLowerCase(), o);
    return [...latest.values()].map((o) => ({ value: o.buyerName, detail: `Last order #${o.etsyOrderId} · ${fmtDate(o.orderedAt)} · ${firstItem(o)}` }));
  }, [etsyOrders]);
  const buyersOrders = buyerName ? etsyOrders.filter((o) => o.buyerName.toLowerCase() === buyerName.trim().toLowerCase()).slice(0, 4) : [];
  const pickOrder = (id: string) => {
    const o = etsyOrders.find((x) => x.etsyOrderId === id);
    setOriginalOrderId(id);
    if (o) setBuyerName(o.buyerName);
  };

  return (
    <Modal title="New Replacement" onClose={onClose}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({
            code: (code ?? next?.code ?? "").trim() || undefined,
            buyerName: buyerName.trim() || undefined,
            originalOrderId: originalOrderId.trim() || null,
            requestedAt: new Date().toISOString(),
            shipByTarget: shipBy ? new Date(`${shipBy}T12:00:00`).toISOString() : null,
            createOrder,
            parts: parts.filter((p) => p.partId),
          });
        }}
      >
        <div>
          <label htmlFor="repl-order" className="mb-1 block text-sm font-medium">
            Original order # <span className="font-normal text-neutral-500">(start typing the number or the buyer)</span>
          </label>
          <SuggestInput id="repl-order" inputMode="numeric" value={originalOrderId} onChange={setOriginalOrderId} onPick={(o) => pickOrder(o.value)} options={orderOptions} placeholder="e.g. 4214178069" />
        </div>
        <div>
          <label htmlFor="repl-buyer" className="mb-1 block text-sm font-medium">
            Buyer
          </label>
          <SuggestInput
            id="repl-buyer"
            required
            value={buyerName}
            onChange={setBuyerName}
            onPick={(o) => {
              setBuyerName(o.value);
              if (!originalOrderId) {
                const latest = etsyOrders.find((x) => x.buyerName === o.value);
                if (latest) setOriginalOrderId(latest.etsyOrderId);
              }
            }}
            options={buyerOptions}
          />
          {buyersOrders.length > 1 && (
            <div className="mt-1.5 flex flex-wrap gap-1.5" aria-label="This buyer's orders">
              {buyersOrders.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  onClick={() => setOriginalOrderId(o.etsyOrderId)}
                  className={`min-h-9 rounded-full border px-3 text-xs ${o.etsyOrderId === originalOrderId ? "border-indigo-400 bg-indigo-50 dark:bg-indigo-950/50" : "border-neutral-300 dark:border-neutral-700"}`}
                >
                  #{o.etsyOrderId} · {fmtDate(o.orderedAt)}
                </button>
              ))}
            </div>
          )}
        </div>
        <div>
          <label htmlFor="repl-code" className="mb-1 block text-sm font-medium">
            Code <span className="font-normal text-neutral-500">(next in your R-MMDD-N pattern; change it if you like)</span>
          </label>
          <input id="repl-code" className={inputClass} value={code ?? next?.code ?? ""} onChange={(e) => setCode(e.target.value)} placeholder="R-1204-1" />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">Parts</label>
          <PartsPicker rows={parts} onChange={setParts} />
        </div>
        <label className="flex items-start gap-3 rounded-lg border border-neutral-200 p-3 text-sm dark:border-neutral-700">
          <input type="checkbox" checked={createOrder} onChange={(e) => setCreateOrder(e.target.checked)} className="mt-0.5" />
          <span>
            <span className="font-medium">Also add it to Active Orders</span>
            <span className="block text-neutral-500">Print, pack and ship it like any other order; shipping it there marks this replacement shipped.</span>
          </span>
        </label>
        {createOrder && (
          <div>
            <label htmlFor="repl-shipby" className="mb-1 block text-sm font-medium">
              Ship by <span className="font-normal text-neutral-500">(optional)</span>
            </label>
            <input id="repl-shipby" type="date" className={inputClass} value={shipBy} onChange={(e) => setShipBy(e.target.value)} />
          </div>
        )}
        {error && <p className="text-sm text-red-700">{error.message}</p>}
        <Button type="submit" variant="primary" size="lg" className="w-full" disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </form>
    </Modal>
  );
}
