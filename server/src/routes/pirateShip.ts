import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../lib/db.js";
import { etsyGet } from "../etsy/client.js";
import { boxForOrder } from "../lib/boxes.js";

/**
 * A Pirate Ship "Upload a spreadsheet" file for the selected orders. Addresses
 * are read from Etsy at export time and only written into the file (never
 * stored here). Package size and weight come from your Pirate Ship Saved
 * Packages: the Package column carries the tracker's box name to pick them by.
 */

interface Receipt {
  name?: string;
  first_line?: string | null;
  second_line?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  country_iso?: string | null;
  buyer_email?: string | null;
}

const HEADERS = ["Name", "Company", "Address 1", "Address 2", "City", "State", "Zip", "Country", "Email", "Order ID", "Package", "Rubber Stamp 1", "Rubber Stamp 2", "Description", "Value"];
const cell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export default async function pirateShipRoutes(app: FastifyInstance) {
  app.post("/orders/pirate-ship.csv", async (req, reply) => {
    const { ids } = z.object({ ids: z.array(z.string()).min(1).max(200) }).parse(req.body);
    const shopId = process.env.ETSY_SHOP_ID;
    if (!shopId) return reply.code(400).send({ error: "Etsy isn't set up (ETSY_SHOP_ID), so there are no addresses to export." });

    const picked = await db.order.findMany({ where: { id: { in: ids } }, select: { etsyOrderId: true, shipWith: true } });
    // Orders sharing a package go on one row, under the main order.
    const mains = [...new Set(picked.map((o) => o.shipWith ?? o.etsyOrderId))];
    const all = await db.order.findMany({
      where: { OR: [{ etsyOrderId: { in: mains } }, { shipWith: { in: mains } }] },
      include: { parts: { include: { part: true } }, replacement: true },
      orderBy: { orderedAt: "asc" },
    });
    const rows: string[][] = [];
    const skipped: string[] = [];

    for (const main of all.filter((o) => !o.shipWith || !mains.includes(o.shipWith))) {
      const members = [main, ...all.filter((o) => o.shipWith === main.etsyOrderId)];
      // The Etsy receipt has the address; a replacement ships to its original order's buyer.
      const receiptId = /^\d+$/.test(main.etsyOrderId) ? main.etsyOrderId : main.replacement?.originalOrderId?.trim();
      if (!receiptId || !/^\d+$/.test(receiptId)) {
        skipped.push(`${main.etsyOrderId}: no Etsy order to take the address from`);
        continue;
      }
      let r: Receipt;
      try {
        r = await etsyGet<Receipt>(`/shops/${shopId}/receipts/${receiptId}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        skipped.push(`${main.etsyOrderId}: ${/failed: 404/.test(msg) ? "not found on Etsy (canceled or never paid?)" : msg || "couldn't read it from Etsy"}`);
        continue;
      }
      const items = members.flatMap((o) => (o.parts.length ? o.parts.map((p) => `${p.quantity}x ${p.part.name}`) : [o.itemsRaw.split("\n")[0]]));
      const value = members.reduce((s, o) => s + Math.max(0, (o.orderTotal ?? 0) - (o.salesTax ?? 0) - (o.shippingPaid ?? 0)), 0);
      const ids = members.map((o) => o.etsyOrderId);
      rows.push([
        r.name ?? main.buyerName,
        "",
        r.first_line ?? "",
        r.second_line ?? "",
        r.city ?? "",
        r.state ?? "",
        r.zip ?? "",
        r.country_iso ?? "US",
        r.buyer_email ?? "",
        ids.join(" + "),
        boxForOrder(main) ?? "",
        `#${ids.join(" #")}`.slice(0, 60),
        items.join(", ").slice(0, 60),
        items.join(", ").slice(0, 200),
        value ? value.toFixed(2) : "",
      ]);
    }

    const csv = "﻿" + [HEADERS, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    return reply
      .header("Content-Type", "text/csv; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="pirate-ship-${stamp}.csv"`)
      .header("X-Rows", String(rows.length))
      .header("X-Skipped", encodeURIComponent(skipped.join("; ")))
      .send(csv);
  });
}
