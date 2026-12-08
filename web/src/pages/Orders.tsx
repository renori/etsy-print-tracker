import { createContext, useContext, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { boxesApi, ordersApi, usePackOrders, useShipOrders } from "../api/resources";
import type { Box, Order, OrderStatus } from "../api/types";
import { fmtDate, fmtMoney } from "../lib/format";
import { Button, EtsyOrderLink, Icon, PageHeader, inputClass } from "../components/ui";
import { ExportQuote } from "../components/ExportQuote";
import { OrderPartsEditor } from "../components/OrderPartsEditor";
import { SaleEstimate } from "../components/SaleEstimate";
import { useConfirm } from "../components/ConfirmDialog";
import { ProcessingSuggestion, type ProcessingReport } from "./ProcessingTime";

const STATUS_LABEL: Record<OrderStatus, string> = {
  NEEDS_PRINTING: "Needs printing",
  PRINTING: "Printing",
  READY_FROM_STOCK: "Ready (from stock)",
  READY_LABEL_BOUGHT: "Ready · label bought",
  PACKED: "Packed",
  SHIPPED: "Shipped",
};

const STATUS_OPTIONS = Object.keys(STATUS_LABEL) as OrderStatus[];

const normBox = (s: string) => s.toLowerCase().replace(/×/g, "x").replace(/\s+/g, "");

interface BoxLine {
  name: string;
  needed: number;
  onHand: number | null; // null = this size isn't on the Shipping Boxes page
}

function summarize(selected: Order[], boxes: Box[]): { lines: BoxLine[]; noBox: number } {
  const counts = new Map<string, { name: string; needed: number }>();
  let noBox = 0;
  for (const o of selected) {
    if (o.packed) continue; // its box is already off the shelf
    if (o.shipWith) continue; // goes in another order's box
    if (!o.boxName) {
      noBox++;
      continue;
    }
    const key = normBox(o.boxName);
    const cur = counts.get(key) ?? { name: o.boxName, needed: 0 };
    cur.needed++;
    counts.set(key, cur);
  }
  const lines = [...counts.entries()]
    .map(([key, { name, needed }]) => {
      const box = boxes.find((b) => normBox(b.name) === key);
      return { name: box?.name ?? name, needed, onHand: box ? box.onHand : null };
    })
    .sort((a, b) => b.needed - a.needed);
  return { lines, noBox };
}

/** "13x10x3" → 390 (for picking the biggest box). */
const boxVolume = (name: string) => {
  const d = name.match(/\d+(\.\d+)?/g);
  return d && d.length >= 3 ? d.slice(0, 3).reduce((a, x) => a * parseFloat(x), 1) : 0;
};

/** "Ships with #123 · Split" on a ride-along order; "Package for 3 orders" on its main order. */
/** Every open order, for working out who shares a package. */
const AllOrders = createContext<Order[]>([]);

function PackageTag({ order }: { order: Order }) {
  const all = useContext(AllOrders);
  const qc = useQueryClient();
  const split = useMutation({ mutationFn: () => api.post(`/orders/${order.id}/split`, {}), onSuccess: () => qc.invalidateQueries({ queryKey: ["orders"] }) });
  const riders = all.filter((o) => o.shipWith === order.etsyOrderId).length;
  if (!order.shipWith && riders === 0) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-xs">
      <span className="rounded-full bg-violet-100 px-2 py-0.5 font-medium text-violet-800 dark:bg-violet-950 dark:text-violet-300">
        {order.shipWith ? `Ships with #${order.shipWith}` : `Package for ${riders + 1} orders${order.boxName ? ` · ${order.boxName}` : ""}`}
      </span>
      <button type="button" onClick={(e) => (e.preventDefault(), split.mutate())} disabled={split.isPending} className="min-h-8 text-violet-700 underline dark:text-violet-400">
        Split
      </button>
    </span>
  );
}

type GroupBy = "status" | "shipment" | "box" | "destination" | "packing";
const GROUP_LABELS: Record<GroupBy, string> = { status: "Status", shipment: "Shipment", box: "Box size", destination: "Destination", packing: "Packing" };

interface ShipmentPlan {
  settings: { days: number[]; time: string; cap: number };
  shipments: { date: string; label: string; items: number; cap: number; ready: number; packed: number; late: number; orders: { id: string; late: boolean; items: number }[] }[];
  later: { id: string; items: number }[];
}
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const GROUP_KEY = "orders.groupBy";
const READY_KEY = "orders.readyOnly";
const readPref = <T,>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
};
const writePref = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* private mode: don't remember */
  }
};

/** Ready to pack: not packed yet, and its parts are on the shelf (or set Ready by hand). */
const isReady = (o: Order) => !o.packed && !o.awaitingPayment && (o.status === "READY_FROM_STOCK" || o.status === "READY_LABEL_BOUGHT");
const destination = (o: Order) => {
  if (o.digital) return { key: "3", label: "Digital (nothing to ship)" };
  const c = (o.shipCountry || "US").toUpperCase();
  if (c === "US") return { key: "0", label: "Domestic" };
  if (c === "CA") return { key: "1", label: "Canada" };
  return { key: "2", label: "International" };
};
const boxOf = (o: Order) => o.boxName || "No box set";

/** Orders in the same package sit together: each main order, then the orders riding along with it. */
function packageOrder(orders: Order[]): Order[] {
  const byId = new Map(orders.map((o) => [o.etsyOrderId, o]));
  const anchor = (o: Order) => (o.shipWith && byId.get(o.shipWith)) || o;
  return [...orders].sort(
    (a, b) => +new Date(anchor(a).orderedAt) - +new Date(anchor(b).orderedAt) || anchor(a).etsyOrderId.localeCompare(anchor(b).etsyOrderId) || Number(!!a.shipWith) - Number(!!b.shipWith),
  );
}

function groupOrders(all: Order[], by: GroupBy, plan?: ShipmentPlan): { key: string; label: string; orders: Order[]; shipment?: ShipmentPlan["shipments"][number] }[] {
  const orders = packageOrder(all);
  if (by === "status") return [{ key: "all", label: "", orders }];
  if (by === "shipment") {
    if (!plan) return [{ key: "all", label: "", orders }];
    const where = new Map<string, number>();
    plan.shipments.forEach((s, i) => s.orders.forEach((o) => where.set(o.id, i)));
    const groups = plan.shipments.map((s, i) => ({ key: String(i).padStart(2, "0"), label: s.label, orders: [] as Order[], shipment: s }));
    const later: Order[] = [];
    const elsewhere: Order[] = [];
    for (const o of orders) {
      const i = where.get(o.id);
      if (i != null) groups[i].orders.push(o);
      else if (plan.later.some((l) => l.id === o.id)) later.push(o);
      else elsewhere.push(o); // digital or not planned
    }
    return [
      ...groups.filter((g) => g.orders.length),
      ...(later.length ? [{ key: "98", label: "Later (no room in the next drop-offs)", orders: later }] : []),
      ...(elsewhere.length ? [{ key: "99", label: "Not shipping (digital)", orders: elsewhere }] : []),
    ];
  }
  const byId = new Map(orders.map((o) => [o.etsyOrderId, o]));
  const map = new Map<string, { key: string; label: string; orders: Order[] }>();
  for (const o0 of orders) {
    const o = (o0.shipWith && byId.get(o0.shipWith)) || o0; // a ride-along is grouped with its package
    const d = destination(o);
    const b = boxOf(o);
    const [key, label] =
      by === "box" ? [`${b === "No box set" ? "~" : ""}${b}`, b] : by === "destination" ? [d.key, d.label] : [`${d.key}|${b === "No box set" ? "~" : ""}${b}`, o.digital ? d.label : `${d.label} · ${b}`];
    const g = map.get(key) ?? { key, label, orders: [] };
    g.orders.push(o0);
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
}

export function Orders() {
  const confirm = useConfirm();
  // New Etsy orders arrive via the server's 15-minute sync; re-check every minute so they show up without a reload.
  const { data, isLoading } = ordersApi.useList({ refetchInterval: 60_000 });
  const { mutate: pack, isPending: packing } = usePackOrders();
  const { mutate: ship, isPending: shipping } = useShipOrders();
  const { data: boxes } = boxesApi.useList();
  const { mutate: update } = ordersApi.useUpdate();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [groupBy, setGroupBy] = useState<GroupBy>(() => readPref<GroupBy>(GROUP_KEY, "status"));
  const [readyOnly, setReadyOnly] = useState<boolean>(() => readPref(READY_KEY, false));

  const open = (data ?? []).filter((o) => o.status !== "SHIPPED").sort((a, b) => new Date(a.orderedAt).getTime() - new Date(b.orderedAt).getTime());
  const unpacked = open.filter((o) => !o.packed);
  // Packed + label bought = nothing left to do but drop it off.
  const handled = open.filter((o) => o.packed && o.labelBought);
  const todo = open.filter((o) => !(o.packed && o.labelBought));
  const shown = readyOnly ? todo.filter(isReady) : todo;
  // Same buyer, same country, several open unpacked orders not combined yet: suggest one package.
  const combineSuggestions = useMemo(() => {
    const groups = new Map<string, Order[]>();
    for (const o of open) {
      if (o.packed || o.digital) continue;
      const k = `${o.buyerName.trim().toLowerCase()}|${(o.shipCountry || "US").toUpperCase()}`;
      groups.set(k, [...(groups.get(k) ?? []), o]);
    }
    return [...groups.values()]
      .filter((g) => g.length > 1)
      .map((g) => {
        const mainIds = new Set(g.map((o) => o.shipWith ?? o.etsyOrderId));
        return { orders: g, combined: mainIds.size === 1 };
      })
      .filter((g) => !g.combined)
      .map((g) => ({ ...g, box: g.orders.map((o) => o.boxName).filter((b): b is string => !!b).sort((a, b) => boxVolume(b) - boxVolume(a))[0] ?? null }));
  }, [open]);
  const combine = useMutation({
    mutationFn: (ids: string[]) => api.post<{ main: string; box: string | null }>("/orders/consolidate", { ids }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["orders"] }),
  });
  const { data: plan } = useQuery({ queryKey: ["orders", "shipments"], queryFn: () => api.get<ShipmentPlan>("/shipments"), refetchInterval: 60_000 });
  const groups = groupOrders(shown, groupBy, plan);
  const saveShipSettings = useMutation({
    mutationFn: (b: { days?: number[]; cap?: number }) => api.put<ShipmentPlan>("/shipments/settings", b),
    onSuccess: (d) => qc.setQueryData(["orders", "shipments"], d),
  });
  const next = plan?.shipments.find((s) => s.items > 0);
  const { data: processing } = useQuery({ queryKey: ["processing"], queryFn: () => api.get<ProcessingReport>("/processing"), refetchInterval: 5 * 60_000 });
  const markLabels = useMutation({
    mutationFn: (ids: string[]) => api.post<{ changed: number }>("/orders/label", { ids, labelBought: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["orders"] }),
  });
  const selectedOrders = open.filter((o) => selected.has(o.id));
  const estNet = open.reduce((a, o) => (o.saleEstimate?.net != null ? { sum: a.sum + o.saleEstimate.net, count: a.count + 1 } : a), { sum: 0, count: 0 });
  const summary = useMemo(() => summarize(selectedOrders, boxes ?? []), [selectedOrders, boxes]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <AllOrders.Provider value={open}>
    <div>
      <PageHeader
        title="Active Orders"
        subtitle={`${todo.length} to handle · ${unpacked.length} to pack${handled.length ? ` · ${handled.length} ready to drop off` : ""}${
          estNet.count ? ` · ≈ ${fmtMoney(estNet.sum)} est. net${estNet.count < open.length ? ` (${estNet.count} of ${open.length} orders)` : ""}` : ""
        }${next ? ` · next drop-off ${next.label}: ${next.items} item${next.items === 1 ? "" : "s"}` : ""}`}
        actions={
          <>
            {selected.size > 0 && (
              <Button variant="ghost" icon="x" onClick={() => setSelected(new Set())}>
                Clear
              </Button>
            )}
            <Button icon="check" onClick={() => setSelected(new Set(unpacked.filter((o) => !o.awaitingPayment).map((o) => o.id)))} disabled={unpacked.length === 0}>
              Select all unpacked
            </Button>
            {open.some((o) => o.packed) && (
              <Button icon="box" onClick={() => setSelected(new Set(open.filter((o) => o.packed).map((o) => o.id)))}>
                Select all packed
              </Button>
            )}
          </>
        }
      />

      {selected.size > 0 && (
        <BoxSummary
          count={selected.size}
          lines={summary.lines}
          noBox={summary.noBox}
          toPack={selectedOrders.filter((o) => !o.packed).length}
          toUnpack={selectedOrders.filter((o) => o.packed).length}
          toShip={selectedOrders.filter((o) => o.packed).length}
          toLabel={selectedOrders.filter((o) => !o.labelBought).length}
          selectedOrders={selectedOrders}
          onLabel={() => {
            const ids = selectedOrders.filter((o) => !o.labelBought).map((o) => o.id);
            markLabels.mutate(ids);
          }}
          busy={packing || shipping || markLabels.isPending}
          onShip={async () => {
            const ids = selectedOrders.filter((o) => o.packed).map((o) => o.id);
            const notPacked = selectedOrders.length - ids.length;
            const msg = `Mark ${ids.length} packed order${ids.length === 1 ? "" : "s"} as shipped? They'll move to Completed Orders.${
              notPacked ? `\n\n${notPacked} selected order${notPacked === 1 ? " isn't" : "s aren't"} packed yet and will stay here.` : ""
            }`;
            if (await confirm({ message: msg, confirmLabel: `Mark ${ids.length} shipped` })) ship(ids, { onSuccess: () => setSelected((prev) => new Set([...prev].filter((id) => !ids.includes(id)))) });
          }}
          onPack={(packed) =>
            pack(
              { ids: selectedOrders.filter((o) => o.packed !== packed).map((o) => o.id), packed },
              { onSuccess: () => setSelected(new Set()) }
            )
          }
        />
      )}

      {processing && <ProcessingSuggestion r={processing} compact />}
      {combineSuggestions.length > 0 && (
        <section aria-label="Ship together" className="mb-4 rounded-xl border border-violet-200 bg-violet-50 p-3.5 dark:border-violet-900 dark:bg-violet-950/40">
          <h2 className="text-sm font-semibold text-violet-900 dark:text-violet-200">Ship together?</h2>
          <ul className="mt-1.5 space-y-2">
            {combineSuggestions.map((g) => (
              <li key={g.orders[0].id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="text-violet-950 dark:text-violet-100">
                  <b>{g.orders[0].buyerName}</b> has {g.orders.length} open orders ({g.orders.map((o) => `#${o.etsyOrderId}`).join(", ")})
                </span>
                <Button size="sm" disabled={combine.isPending} onClick={() => combine.mutate(g.orders.map((o) => o.id))}>
                  Combine into one {g.box ?? "package"}
                </Button>
              </li>
            ))}
          </ul>
          {combine.error && <p className="mt-1 text-sm text-red-700">{(combine.error as Error).message}</p>}
        </section>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div role="radiogroup" aria-label="Group orders by" className="inline-flex max-w-full overflow-x-auto rounded-lg border border-neutral-200 bg-white p-0.5 dark:border-neutral-800 dark:bg-neutral-900">
          {(Object.keys(GROUP_LABELS) as GroupBy[]).map((g) => (
            <button
              key={g}
              type="button"
              role="radio"
              aria-checked={groupBy === g}
              onClick={() => {
                setGroupBy(g);
                writePref(GROUP_KEY, g);
              }}
              className={`min-h-9 shrink-0 rounded-md px-3 text-sm whitespace-nowrap ${groupBy === g ? "bg-indigo-600 font-medium text-white" : "text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"}`}
            >
              {GROUP_LABELS[g]}
            </button>
          ))}
        </div>
        <label className="inline-flex min-h-9 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={readyOnly}
            onChange={(e) => {
              setReadyOnly(e.target.checked);
              writePref(READY_KEY, e.target.checked);
            }}
          />
          Ready to pack only
          {readyOnly && todo.length > shown.length && <span className="text-neutral-500">({todo.length - shown.length} hidden)</span>}
        </label>
      </div>

      {groupBy === "shipment" && plan && (
        <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-neutral-200 bg-white p-3 text-sm dark:border-neutral-800 dark:bg-neutral-900">
          <span className="text-neutral-600 dark:text-neutral-400">Drop-off days</span>
          <div className="flex flex-wrap gap-1" role="group" aria-label="Drop-off days">
            {DAY_NAMES.map((d, i) => {
              const on = plan.settings.days.includes(i);
              return (
                <button
                  key={d}
                  type="button"
                  aria-pressed={on}
                  disabled={saveShipSettings.isPending || (on && plan.settings.days.length === 1)}
                  onClick={() => saveShipSettings.mutate({ days: on ? plan.settings.days.filter((x) => x !== i) : [...plan.settings.days, i] })}
                  className={`min-h-9 min-w-11 rounded-lg border px-2 ${on ? "border-indigo-600 bg-indigo-600 font-medium text-white" : "border-neutral-300 text-neutral-700 dark:border-neutral-700 dark:text-neutral-300"}`}
                >
                  {d}
                </button>
              );
            })}
          </div>
          <label className="inline-flex items-center gap-2">
            <span className="text-neutral-600 dark:text-neutral-400">Max items each</span>
            <input
              type="number"
              min="1"
              inputMode="numeric"
              defaultValue={plan.settings.cap}
              key={plan.settings.cap}
              onBlur={(e) => {
                const n = Math.round(Number(e.target.value));
                if (n >= 1 && n !== plan.settings.cap) saveShipSettings.mutate({ cap: n });
              }}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
              className={`${inputClass} !w-20`}
            />
          </label>
          <span className="text-xs text-neutral-500">Drop-off time {plan.settings.time} (Schedule &amp; Blackouts). Most urgent ship-by dates go first.</span>
        </div>
      )}

      {isLoading ? (
        <p className="py-10 text-center text-neutral-500">Loading…</p>
      ) : (
        <div className="space-y-3">
          {groups.map((g) => {
            const ready = g.orders.filter(isReady);
            const allSelected = ready.length > 0 && ready.every((o) => selected.has(o.id));
            return (
              <section key={g.key} aria-label={g.label || undefined} className={groupBy === "status" ? "space-y-3" : groupBy === "packing" || groupBy === "shipment" ? "space-y-1.5 pt-1" : "space-y-3 pt-1"}>
                {groupBy !== "status" && (
                  <div className="sticky top-12 z-10 -mx-1 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-neutral-50/95 px-1 py-1.5 backdrop-blur md:top-0 dark:bg-neutral-950/95">
                    <h2 className="text-base font-semibold">
                      {g.label}{" "}
                      {g.shipment ? (
                        <span className="font-normal text-neutral-500">
                          ·{" "}
                          <span className={g.shipment.items > g.shipment.cap ? "font-semibold text-red-700 dark:text-red-400" : ""}>
                            {g.shipment.items}/{g.shipment.cap} items
                          </span>
                          {` · ${g.orders.length} order${g.orders.length === 1 ? "" : "s"}, ${g.shipment.packed} packed`}
                          {g.shipment.late > 0 && <span className="font-semibold text-red-700 dark:text-red-400"> · {g.shipment.late} past ship-by</span>}
                        </span>
                      ) : (
                        <span className="font-normal text-neutral-500">· {g.orders.length} order{g.orders.length === 1 ? "" : "s"}{ready.length !== g.orders.length ? `, ${ready.length} ready` : ""}</span>
                      )}
                    </h2>
                    {ready.length > 0 && (
                      <Button
                        size="sm"
                        icon="check"
                        onClick={() =>
                          setSelected((prev) => {
                            const next = new Set(prev);
                            for (const o of ready) allSelected ? next.delete(o.id) : next.add(o.id);
                            return next;
                          })
                        }
                      >
                        {allSelected ? "Unselect" : `Select ready (${ready.length})`}
                      </Button>
                    )}
                  </div>
                )}
                {g.orders.map((order) => {
                  const Row = groupBy === "packing" || groupBy === "shipment" ? CompactOrder : OrderCard;
                  return (
                  <Row
                    key={order.id}
                    order={order}
                    boxes={boxes ?? []}
                    selected={selected.has(order.id)}
                    onToggleSelect={() => toggle(order.id)}
                    onUpdate={(patch) => update({ id: order.id, data: patch })}
                  />
                  );
                })}
              </section>
            );
          })}
          {readyOnly && todo.length > 0 && shown.length === 0 && (
            <p className="rounded-xl border border-dashed border-neutral-300 py-8 text-center text-neutral-500 dark:border-neutral-700">Nothing is ready to pack yet.</p>
          )}
          {todo.length === 0 && (
            <p className="rounded-xl border border-dashed border-neutral-300 py-10 text-center text-neutral-500 dark:border-neutral-700">
              {open.length ? "Everything is packed and labelled." : "No open orders."}
            </p>
          )}

          {handled.length > 0 && (
            <section aria-label="Handled orders" className="space-y-3 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="flex items-center gap-2 text-base font-semibold">
                    <Icon name="check" className="h-5 w-5 text-emerald-600" />
                    Handled · {handled.length}
                  </h2>
                  <p className="text-sm text-neutral-500">Packed and label bought — ready to drop off.</p>
                </div>
                <Button
                  variant="success"
                  icon="check"
                  disabled={shipping}
                  onClick={async () =>
                    (await confirm({
                      message: `Mark ${handled.length} handled order${handled.length === 1 ? "" : "s"} as shipped? They'll move to Completed Orders.`,
                      confirmLabel: `Mark ${handled.length} shipped`,
                    })) && ship(handled.map((o) => o.id))
                  }
                >
                  {shipping ? "Saving…" : `Dropped off · mark ${handled.length} shipped`}
                </Button>
              </div>
              {handled.map((order) => (
                <OrderCard
                  key={order.id}
                  order={order}
                  boxes={boxes ?? []}
                  selected={selected.has(order.id)}
                  onToggleSelect={() => toggle(order.id)}
                  onUpdate={(patch) => update({ id: order.id, data: patch })}
                />
              ))}
            </section>
          )}
        </div>
      )}
    </div>
    </AllOrders.Provider>
  );
}

function BoxSummary({
  count,
  lines,
  noBox,
  toPack,
  toUnpack,
  toShip,
  toLabel,
  selectedOrders,
  busy,
  onPack,
  onShip,
  onLabel,
}: {
  count: number;
  lines: BoxLine[];
  noBox: number;
  toPack: number;
  toUnpack: number;
  toShip: number;
  toLabel: number;
  selectedOrders: Order[];
  busy: boolean;
  onPack: (packed: boolean) => void;
  onShip: () => void;
  onLabel: () => void;
}) {
  return (
    <section
      aria-label="Boxes to pull"
      aria-live="polite"
      className="sticky top-14 z-20 mb-4 rounded-xl border border-indigo-200 bg-indigo-50/95 p-3.5 shadow-md backdrop-blur md:top-2 dark:border-indigo-800 dark:bg-indigo-950/90"
    >
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-indigo-900 dark:text-indigo-200">
        <Icon name="box" className="h-4.5 w-4.5" />
        Boxes to pull · {count} order{count === 1 ? "" : "s"}
      </h2>
      <ul className="flex flex-wrap gap-2">
        {lines.map((l) => {
          const short = l.onHand != null && l.onHand < l.needed;
          return (
            <li
              key={l.name}
              className={`flex items-baseline gap-1.5 rounded-lg border px-3 py-2 text-sm ${
                short ? "border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-200" : "border-indigo-200 bg-white text-neutral-800 dark:border-indigo-800 dark:bg-neutral-900 dark:text-neutral-200"
              }`}
            >
              <span className="text-lg font-bold tabular-nums">{l.needed}×</span>
              <span className="font-medium">{l.name}</span>
              <span className="text-xs">
                {l.onHand == null ? "· not tracked" : short ? `· only ${l.onHand} on hand` : `· ${l.onHand} on hand`}
              </span>
              {short && <Icon name="alert" className="h-4 w-4 self-center" aria-label="Not enough" />}
            </li>
          );
        })}
        {noBox > 0 && (
          <li className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            {noBox} order{noBox === 1 ? "" : "s"} with no box set
          </li>
        )}
        {lines.length === 0 && noBox === 0 && <li className="text-sm text-indigo-900 dark:text-indigo-200">All selected orders are already packed.</li>}
      </ul>
      <div className="mt-3 flex flex-wrap gap-2">
        {toPack > 0 && (
          <Button variant="primary" icon="check" disabled={busy} onClick={() => onPack(true)} className="flex-1 sm:flex-none">
            {busy ? "Packing…" : `Mark ${toPack} packed`}
          </Button>
        )}
        <CopyOrderNumbers orders={selectedOrders} />
        {toLabel > 0 && (
          <Button icon="receipt" disabled={busy} onClick={onLabel} className="flex-1 sm:flex-none">
            Mark {toLabel} label{toLabel === 1 ? "" : "s"} bought
          </Button>
        )}
        {toShip > 0 && (
          <Button variant="success" icon="check" disabled={busy} onClick={onShip} className="flex-1 sm:flex-none">
            Mark {toShip} shipped
          </Button>
        )}
        {toUnpack > 0 && (
          <Button icon="refresh" disabled={busy} onClick={() => onPack(false)} className="flex-1 sm:flex-none">
            Un-pack {toUnpack}
          </Button>
        )}
      </div>
    </section>
  );
}

const PILL: Record<OrderStatus, string> = {
  NEEDS_PRINTING: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  PRINTING: "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200",
  READY_FROM_STOCK: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  READY_LABEL_BOUGHT: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  PACKED: "bg-indigo-100 text-indigo-900 dark:bg-indigo-950 dark:text-indigo-200",
  SHIPPED: "bg-neutral-200 text-neutral-800",
};

type Sep = "comma" | "space" | "line";
const SEPS: Record<Sep, { label: string; join: string }> = { comma: { label: "commas", join: ", " }, space: { label: "spaces", join: " " }, line: { label: "one per line", join: "\n" } };

/** Copy text even on plain http (the NAS address), where navigator.clipboard isn't available. */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back below */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

/**
 * Etsy order numbers of the selected orders, ready to paste into Etsy's Orders
 * search to buy their labels together. Orders riding along in a combined
 * package are left out: the main order's label covers them.
 */
function CopyOrderNumbers({ orders }: { orders: Order[] }) {
  const [sep, setSep] = useState<Sep>(() => readPref<Sep>("orders.copySep", "comma"));
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  const etsy = orders.filter((o) => /^\d+$/.test(o.etsyOrderId));
  const riders = etsy.filter((o) => o.shipWith && orders.some((m) => m.etsyOrderId === o.shipWith));
  const ids = etsy.filter((o) => !riders.includes(o)).map((o) => o.etsyOrderId);
  const text = ids.join(SEPS[sep].join);
  if (!ids.length) return null;
  return (
    <div className="w-full sm:w-auto">
      <Button
        icon="receipt"
        onClick={async () => {
          setOpen(true);
          setCopied(await copyText(text));
        }}
        className="w-full sm:w-auto"
      >
        Copy {ids.length} order #{ids.length === 1 ? "" : "s"}
      </Button>
      {open && (
        <div className="mt-2 space-y-1.5 rounded-lg border border-indigo-200 bg-white p-2.5 text-sm dark:border-indigo-800 dark:bg-neutral-900">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-neutral-500">Separate with</span>
            {(Object.keys(SEPS) as Sep[]).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={sep === k}
                onClick={async () => {
                  setSep(k);
                  writePref("orders.copySep", k);
                  setCopied(await copyText(ids.join(SEPS[k].join)));
                }}
                className={`min-h-8 rounded-md border px-2 text-xs ${sep === k ? "border-indigo-600 bg-indigo-600 text-white" : "border-neutral-300 dark:border-neutral-700"}`}
              >
                {SEPS[k].label}
              </button>
            ))}
          </div>
          <textarea
            readOnly
            value={text}
            rows={sep === "line" ? Math.min(6, ids.length) : 2}
            onFocus={(e) => e.currentTarget.select()}
            aria-label="Order numbers"
            className="w-full rounded-md border border-neutral-300 bg-neutral-50 p-2 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-800"
          />
          <p className="text-xs text-neutral-500">
            {copied ? "Copied. " : "Tap the box and copy it. "}
            Paste into the search on Etsy's Orders page, select them all, and buy the labels together.
            {riders.length > 0 && ` ${riders.length} order${riders.length === 1 ? " rides" : "s ride"} along in a combined package and ${riders.length === 1 ? "is" : "are"} left out (the main order's label covers ${riders.length === 1 ? "it" : "them"}).`}
          </p>
        </div>
      )}
    </div>
  );
}

/** "Remove order" for orders that shouldn't be here (e.g. a checkout Etsy never completed). */
function RemoveOrder({ order }: { order: Order }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const remove = useMutation({
    mutationFn: () => api.del(`/orders/${order.id}`),
    onSuccess: () => {
      for (const k of ["orders", "queue", "parts", "boxes"]) qc.invalidateQueries({ queryKey: [k] });
    },
  });
  if (order.status === "SHIPPED") return null;
  return (
    <button
      type="button"
      disabled={remove.isPending}
      onClick={async (e) => {
        e.preventDefault();
        const msg = `Remove order #${order.etsyOrderId} from ${order.buyerName}?\n\nUse this for orders that don't exist on Etsy (e.g. a checkout that was never paid).${order.packed ? " Its packed parts and box go back on the shelf." : ""}`;
        if (await confirm({ message: msg, confirmLabel: "Remove", danger: true })) remove.mutate();
      }}
      className="mt-1 min-h-8 text-xs text-neutral-500 underline hover:text-red-700"
    >
      Remove order
    </button>
  );
}

/** One line per order for batch packing: tick, who/where, what, and pack. "Details" opens the full card. */
function CompactOrder({
  order,
  boxes,
  selected,
  onToggleSelect,
  onUpdate,
}: {
  order: Order;
  boxes: Box[];
  selected: boolean;
  onToggleSelect: () => void;
  onUpdate: (data: Partial<Order>) => void;
}) {
  const [open, setOpen] = useState(false);
  if (open)
    return (
      <div>
        <OrderCard order={order} boxes={boxes} selected={selected} onToggleSelect={onToggleSelect} onUpdate={onUpdate} />
        <button type="button" onClick={() => setOpen(false)} className="mt-1 min-h-9 text-sm text-indigo-700 underline dark:text-indigo-400">
          Back to compact
        </button>
      </div>
    );
  const items = order.parts.length ? order.parts.map((p) => `${p.quantity}× ${p.part?.name ?? "part"}`).join(", ") : order.itemsRaw.split("\n")[0];
  const ready = isReady(order);
  return (
    <div className={`flex items-center gap-3 rounded-lg border px-3 py-2 ${selected ? "border-indigo-400 bg-indigo-50/60 dark:bg-indigo-950/30" : "border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900"}`}>
      <input type="checkbox" checked={selected} onChange={onToggleSelect} aria-label={`Select order ${order.etsyOrderId}`} className="shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 text-sm font-semibold">
          {order.buyerName}
          {order.shipCountry && order.shipCountry.toUpperCase() !== "US" && (
            <span className="rounded bg-sky-100 px-1.5 py-0.5 text-[11px] font-medium text-sky-800 dark:bg-sky-950 dark:text-sky-300">{order.shipCountry.toUpperCase()}</span>
          )}
          {!ready && !order.packed && <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${PILL[order.status]}`}>{STATUS_LABEL[order.status]}</span>}
          {order.awaitingPayment && <span className="rounded-full bg-neutral-200 px-2 py-0.5 text-[11px] font-semibold text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">Awaiting payment</span>}
          {order.packed && !order.labelBought && <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-semibold text-indigo-900 dark:bg-indigo-950 dark:text-indigo-200">Needs label</span>}
        </div>
        <div className="truncate text-xs text-neutral-600 dark:text-neutral-400">{items}</div>
        <div>
          <PackageTag order={order} />
        </div>
        <button type="button" onClick={() => setOpen(true)} className="block min-h-7 text-xs text-indigo-700 underline dark:text-indigo-400">
          Details
        </button>
      </div>
      <Button size="sm" variant={order.packed ? "success" : "secondary"} icon={order.packed ? "check" : "box"} aria-pressed={order.packed} onClick={() => onUpdate({ packed: !order.packed })} className="shrink-0">
        {order.packed ? "Packed" : "Pack"}
      </Button>
    </div>
  );
}

function OrderCard({
  order,
  boxes,
  selected,
  onToggleSelect,
  onUpdate,
}: {
  order: Order;
  boxes: Box[];
  selected: boolean;
  onToggleSelect: () => void;
  onUpdate: (data: Partial<Order>) => void;
}) {
  // Keep the order's current box in the list even if it isn't tracked yet.
  const boxNames = [...new Set([...boxes.map((b) => b.name), ...(order.boxName ? [order.boxName] : [])])];
  const handled = order.packed && order.labelBought;
  const tracking = order.trackingNumber ? `${order.carrier ? order.carrier + " " : ""}···${order.trackingNumber.slice(-4)}` : null;

  return (
    <article
      className={`rounded-xl border shadow-sm transition-colors ${
        handled ? "border-neutral-200 bg-neutral-100 text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900/50" : "bg-white dark:bg-neutral-900"
      } ${selected ? "border-indigo-400 ring-2 ring-indigo-200 dark:ring-indigo-900" : handled ? "" : "border-neutral-200 dark:border-neutral-800"}`}
    >
      <label className="flex cursor-pointer gap-3 p-4 pb-3">
        <input type="checkbox" checked={selected} onChange={onToggleSelect} className="mt-0.5 shrink-0" aria-label={`Select order ${order.etsyOrderId}`} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className={`text-base font-semibold ${handled ? "text-neutral-600 dark:text-neutral-400" : ""}`}>
              {order.buyerName}
              {order.shipCountry && order.shipCountry.toUpperCase() !== "US" && (
                <span className="ml-1.5 rounded bg-sky-100 px-1.5 py-0.5 align-middle text-[11px] font-medium text-sky-800 dark:bg-sky-950 dark:text-sky-300" title={`Ships to ${order.shipCountry}`}>
                  {order.shipCountry.toUpperCase()}
                </span>
              )}
            </span>
            {handled ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-neutral-200 px-2.5 py-0.5 text-xs font-semibold text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
                <Icon name="check" className="h-3.5 w-3.5" />
                Handled
              </span>
            ) : (
              order.packed ? (
                <span className="rounded-full bg-indigo-100 px-2.5 py-0.5 text-xs font-semibold text-indigo-900 dark:bg-indigo-950 dark:text-indigo-200">Packed · needs label</span>
              ) : (
                <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${PILL[order.status]}`}>{STATUS_LABEL[order.status]}</span>
              )
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-neutral-500">
            <EtsyOrderLink id={order.etsyOrderId} />
            <PackageTag order={order} />
          </div>
          {handled ? (
            <div className="mt-1 text-sm">
              {order.itemsRaw.split("\n")[0]}
              {order.boxName && ` · ${order.boxName}`}
              {tracking && ` · ${tracking}`}
            </div>
          ) : (
            <>
              <div className="mt-1.5 text-sm whitespace-pre-line text-neutral-700 dark:text-neutral-300">{order.itemsRaw}</div>
              {order.parts.length > 0 ? (
                <>
                  <div className="mt-1 text-xs text-neutral-500">Needs {order.parts.map((p) => `${p.quantity}× ${p.part?.name ?? p.partId}`).join(", ")}</div>
                  {!order.packed && (order.shortage?.length ?? 0) > 0 && (
                    <div className="mt-1 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
                      {order.readyByHand ? "Marked ready by hand, but the stock count is short: " : "Waiting on: "}
                      {order.shortage!
                        .map((s) =>
                          s.onHand === 0
                            ? `${s.need}× ${s.name} (none on the shelf)`
                            : `${s.need}× ${s.name} (${s.onHand} on the shelf, ${s.heldByOlder === s.onHand ? "all" : s.heldByOlder} held by older orders)`,
                        )
                        .join("; ")}
                      {!order.readyByHand && ". Update the count in Printed Stock, or set the status to Ready if it's on the shelf."}
                    </div>
                  )}
                </>
              ) : (
                !order.packed &&
                (order.partsManual ? (
                  <div className="mt-1 text-xs text-neutral-500">No parts needed (custom order)</div>
                ) : (
                  <div className="mt-1.5 inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-amber-100 px-2.5 text-xs font-semibold text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                    <Icon name="alert" className="h-3.5 w-3.5" />
                    Not linked to stock: pick its parts below, or mark it as needing none
                  </div>
                ))
              )}
              <div className="mt-1.5 text-xs text-neutral-500">
                Ordered {fmtDate(order.orderedAt)} · ship by {fmtDate(order.etsyShipBy)}
                {order.labelBought && tracking && ` · ${tracking}`}
              </div>
              {order.awaitingPayment && (
                <div className="mt-1.5 rounded-md bg-neutral-100 px-2 py-1 text-xs text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
                  Awaiting payment on Etsy: not printed, packed or planned until the buyer pays. It's removed automatically if Etsy cancels it.
                </div>
              )}
              <RemoveOrder order={order} />
            </>
          )}
        </div>
      </label>
      {!handled && <OrderPartsEditor order={order} />}
      <SaleEstimate order={order} />
      {!order.labelBought && <ExportQuote order={order} onUpdate={onUpdate} />}
      <div
        className={`grid grid-cols-2 gap-2 border-t p-3 ${handled ? "border-neutral-200 sm:grid-cols-2 dark:border-neutral-800" : "border-neutral-100 sm:grid-cols-[1fr_1fr_auto_auto] dark:border-neutral-800"}`}
      >
        {!handled && (
          <>
            <select value={order.status} onChange={(e) => onUpdate({ status: e.target.value as OrderStatus })} aria-label="Status" className={`${inputClass} col-span-2 sm:col-span-1`}>
              {STATUS_OPTIONS.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </select>
            <select value={order.boxName ?? ""} onChange={(e) => onUpdate({ packageType: e.target.value || null })} aria-label="Box" className={`${inputClass} col-span-2 sm:col-span-1`}>
              <option value="">No box set</option>
              {boxNames.map((n) => (
                <option key={n} value={n}>
                  Box: {n}
                </option>
              ))}
            </select>
          </>
        )}
        <Button
          variant={order.labelBought ? (handled ? "ghost" : "success") : "secondary"}
          icon={order.labelBought ? "check" : "receipt"}
          aria-pressed={order.labelBought}
          title={order.labelBought ? "Label bought — tap to undo" : "Mark the shipping label as bought"}
          onClick={() => onUpdate({ labelBought: !order.labelBought })}
        >
          {order.labelBought ? "Label bought" : "Label bought?"}
        </Button>
        <Button
          variant={order.packed ? (handled ? "ghost" : "success") : "secondary"}
          icon={order.packed ? "check" : "box"}
          aria-pressed={order.packed}
          title={order.packed ? "Packed — tap to un-pack" : "Mark packed"}
          onClick={() => onUpdate({ packed: !order.packed })}
        >
          {order.packed ? "Packed" : "Mark packed"}
        </Button>
      </div>
    </article>
  );
}
