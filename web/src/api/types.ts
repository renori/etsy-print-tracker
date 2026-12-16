export interface Part {
  id: string;
  name: string;
  description?: string | null;
  printMinutes: number;
  filamentGrams: number;
  filamentPricePerKg: number;
  filamentCost: number;
  electricityCost: number;
  depreciation: number;
  shippingBoxCost: number;
  bagCost: number;
  wrappingCost: number;
  hardwareCost: number;
  laborCost: number;
  touchTimeMinutes: number;
  cost: number;
  listPrice?: number | null;
  margin?: number | null;
  packageType?: string | null;
  /** One finished unit as shipped, in ounces. */
  shipWeightOz?: number | null;
  onHand: number;
  active: boolean;
  /** Include in What to Print suggestions. */
  printAhead?: boolean;
}

export interface StockRow {
  part: Part;
  onHand: number;
  needed: number;
  printingNow: number;
  stillToPrint: number;
}

export interface Printer {
  id: string;
  name: string;
  active: boolean;
  notes?: string | null;
  purchasePrice?: number | null;
  resaleValue?: number | null;
  lifeYears?: number | null;
  /** Print hours a year; blank = measured from the print queue log. */
  hoursPerYear?: number | null;
  wearPerHour?: number | null;
}

export interface PrinterRate {
  id: string;
  name: string;
  active: boolean;
  rate: number | null;
  hoursPerYear: number;
  hoursSource: "typed" | "measured" | "assumed";
  loggedHours: number;
  loggedDays: number;
  lossPerYear: number | null;
  wearPerHour: number;
  missing: string[];
}

export interface DepreciationReport {
  printers: PrinterRate[];
  shopRate: number | null;
  auto: boolean;
  updated?: number;
}

export interface PlateRecipePart {
  partId: string;
  maxCount: number;
  part?: Part;
}

export interface PlateRecipe {
  id: string;
  name?: string | null;
  printerId?: string | null;
  printer?: Printer | null;
  plateMinutes?: number | null;
  notes?: string | null;
  parts: PlateRecipePart[];
}

export interface BlackoutWindow {
  id: string;
  daysPattern: string;
  fromTime?: string | null;
  toTime?: string | null;
  note?: string | null;
}

export interface ScheduleSettings {
  morningStart: string;
  morningWindowMinutes: number;
  homeTime: string;
  lastStart: string;
  changeoverMinutes: number;
  homeOnWeekends: boolean;
  weekendStart: string;
  postOfficeDays: string;
  postOfficeTime: string;
  shipWithinDays: number;
}

export interface QueuePart {
  partId: string;
  quantity: number;
  part?: Part;
}

export interface QueueEntry {
  id: string;
  printerId?: string | null;
  printer?: Printer | null;
  label: string;
  plannedStart: string;
  plannedFinish: string;
  printMinutes: number;
  forOrders?: string | null;
  started: boolean;
  startedAt?: string | null;
  done: boolean;
  doneAt?: string | null;
  manualEntry: boolean;
  parts: QueuePart[];
}

export type OrderStatus = "NEEDS_PRINTING" | "PRINTING" | "READY_FROM_STOCK" | "READY_LABEL_BOUGHT" | "PACKED" | "SHIPPED";

export interface OrderPart {
  partId: string;
  quantity: number;
  part?: Part;
}

export interface Order {
  id: string;
  etsyOrderId: string;
  buyerName: string;
  orderedAt: string;
  shipTarget?: string | null;
  etsyShipBy?: string | null;
  itemsRaw: string;
  status: OrderStatus;
  readyBy?: string | null;
  packed: boolean;
  labelBought: boolean;
  labelBoughtAt?: string | null;
  packageType?: string | null;
  /** All items are digital downloads: no label, nothing to pack. */
  digital?: boolean;
  shippedAt?: string | null;
  carrier?: string | null;
  trackingNumber?: string | null;
  orderTotal?: number | null;
  etsyGross?: number | null;
  salesTax?: number | null;
  etsyFees?: number | null;
  etsyEarnings?: number | null;
  /** Refunded to the buyer on Etsy after the sale. */
  refunded?: number | null;
  labelCost?: number | null;
  /** "etsy" | "batch" | "estimate" | "quote" | "manual" | "digital" | null (imported) */
  labelCostSource?: string | null;
  /** How an estimate was worked out. */
  labelCostNote?: string | null;
  /** Destination country (ISO code); "" = unknown. */
  shipCountry?: string | null;
  /** Shipping the buyer paid on Etsy. */
  shippingPaid?: number | null;
  /** Packed weight typed in on the order (oz). */
  shipWeightOz?: number | null;
  /** Packed weight the server worked out (or the typed one). */
  weight?: { oz: number; basis: "typed" | "box" | "parts" | "estimated"; box: string | null } | null;
  /** Not ready yet: which parts are short and why (none on the shelf, or held by older orders). */
  shortage?: { partId: string; name: string; need: number; onHand: number; heldByOlder: number }[];
  /** Ships in the same package as this other order (its Etsy order #): no box or label of its own. */
  shipWith?: string | null;
  /** Canceled after completion: no label or production cost. */
  canceled?: boolean;
  canceledRestocked?: boolean;
  /** Etsy says the buyer hasn't paid yet. */
  awaitingPayment?: boolean;
  /** Set to Ready by hand: stays Ready regardless of the stock count. */
  readyByHand?: boolean;
  /** While open: what it should earn (sale − tax − estimated Etsy fees − label − production). */
  saleEstimate?: { total: number; tax: number; fees: number; label: number | null; labelFrom: string; production: number | null; net: number | null; gaps: string[] } | null;
  /** Pirate Ship Simple Export Rate for orders going abroad. */
  exportQuote?: { price: number; zone: "canada" | "world"; tierOz: number } | null;
  productionCost?: number | null;
  laborMinutes?: number | null;
  netProfit?: number | null;
  margin?: number | null;
  parts: OrderPart[];
  /** Parts picked by hand on the order (Listing Map changes leave them alone). */
  partsManual?: boolean;
  /** The replacement this Etsy order ships, if linked. */
  replacementId?: string | null;
  replacement?: { id: string; code: string; buyerName: string; shipped: boolean } | null;
  /** Resolved by the server: the order's package, else the biggest one its parts need. */
  boxName?: string | null;
}

export interface Box {
  id: string;
  name: string;
  onHand: number;
  reorderAt?: number | null;
  costEach?: number | null;
  /** Empty box weight (oz). */
  weightOz?: number | null;
  /** Every order in this box is quoted at this weight (oz). */
  quoteWeightOz?: number | null;
  /** How many come in one purchase. */
  packSize?: number | null;
  /** Days from ordering to in hand (blank = 3). */
  leadDays?: number | null;
  notes?: string | null;
}

/** A packing consumable that isn't a box (labels, tape, pouches, paper). */
export interface Supply {
  id: string;
  name: string;
  unit?: string | null;
  onHand: number;
  /** Packages one unit covers (1 for a label, ~40 for a roll of tape). */
  packagesPerUnit: number;
  /** Comma-separated box names; blank = every package. */
  onlyFor?: string | null;
  packSize?: number | null;
  leadDays?: number | null;
  notes?: string | null;
}

export interface BurnRow {
  kind: "box" | "supply";
  id: string;
  name: string;
  unit: string;
  onHand: number;
  committed: number;
  perWeek: number;
  perWeek90: number;
  daysLeft: number | null;
  runsOutOn: string | null;
  orderBy: string | null;
  leadDays: number;
  packSize: number | null;
  packLastsDays: number | null;
  usedFor: string;
}

export interface BurnReport {
  windowDays: number;
  packagesPerWeek: number;
  packagesPerWeek90: number;
  unknownBox: number;
  rows: BurnRow[];
}

export interface ListingMappingPart {
  partId: string;
  quantity: number;
  part?: Part;
}

export interface ListingMapping {
  id: string;
  etsyListingId: string;
  listingTitle: string;
  variationContains?: string | null;
  notes?: string | null;
  autoGuessed: boolean;
  parts: ListingMappingPart[];
}

export interface Replacement {
  id: string;
  code: string;
  originalOrderId?: string | null;
  buyerName: string;
  requestedAt: string;
  shipByTarget?: string | null;
  notes?: string | null;
  shipped: boolean;
  shippedAt?: string | null;
  canceled?: boolean;
  canceledAt?: string | null;
  labelCost?: number | null;
  /** Where the label was bought: "Etsy" (already in Etsy's records), "Pirate Ship" or "Other". */
  labelBoughtOn?: string;
  cogsLoggedAt?: string | null;
  labelLoggedAt?: string | null;
  parts: ListingMappingPart[];
  /** The Etsy order shipping this replacement, if linked. */
  order?: { id: string; etsyOrderId: string; status: string; netProfit?: number | null; labelCost?: number | null } | null;
}

export interface Expense {
  id: string;
  date: string;
  item: string;
  vendor?: string | null;
  category?: string | null;
  cost: number;
  taxYear: number;
  scheduleCLine?: string | null;
  deductible: boolean;
  paidWith?: string | null;
  invoiceRef?: string | null;
  notes?: string | null;
}

export interface MileageEntry {
  id: string;
  date: string;
  destination: string;
  purpose?: string | null;
  miles: number;
  ratePerMile: number;
}

export interface EtsyLedgerEntry {
  id: string;
  etsyEntryId: string;
  createdAt: string;
  ledgerType: string;
  referenceType?: string | null;
  referenceId?: string | null;
  description?: string | null;
  amount: number;
  currency: string;
  balance?: number | null;
}
