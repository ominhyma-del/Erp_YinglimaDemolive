/**
 * Product Price Directory (Supplier Pricing Catalog).
 *
 * Dedicated module allowing sales, procurement, and management to view, search,
 * and inline-edit purchase prices across all products and suppliers.
 * Implements Option 1: Best Price Main Row + Expandable Accordion Sub-table.
 */

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppShell } from "@/components/AppShell";
import { useAuth } from "@/lib/auth";
import { Pagination } from "@/components/Pagination";
import { SideDrawer, DetailFieldGrid } from "@/components/SideDrawer";
import { Banner, Modal } from "@/components/ui";
import { SearchableDropdown, SearchableFilterDropdown } from "@/components/SearchableDropdown";
import { SelectField } from "@/components/fields";
import { ProductTradeHistoryDrawer } from "@/components/ProductTradeHistoryDrawer";
import { DetailSkeleton, InlineListSkeleton, TableSkeletonRows } from "@/components/Skeleton";
import { apiDelete, apiGet, apiPatch, apiPost, apiPut, API_ORIGIN, downloadExport, toQueryString } from "@/lib/api";
import { useConfirm } from "@/lib/confirm";
import { useLookup } from "@/lib/lookups";
import type { Brand, Hsn, Product, ProductCategory, ProductSubCategory, Uom } from "@/types";

const PRODUCT_PRICE_COLUMNS = [
  "Sr. No.",
  "Product Name & Code",
  "Category & Brand",
  "Best Price (Quote)",
  "Supplier Brand",
  "Actions",
];

interface ProductPriceRow {
  product_id: string;
  product_code: string | null;
  product_name: string;
  product_name_tally: string;
  barcode: string | null;
  category_id: string | null;
  category_name: string | null;
  sub_category_id: string | null;
  sub_category_name: string | null;
  brand_id: string | null;
  brand_name: string | null;
  uom_id: string | null;
  uom_code: string | null;
  images: string[] | null;
  best_price: number | null;
  best_currency: string | null;
  primary_supplier_id: string | null;
  primary_supplier_name: string | null;
  primary_link_id: string | null;
  supplier_count: number;
  has_price: boolean;
  is_preferred?: boolean;
}

interface SupplierQuote {
  link_id: string;
  product_id: string;
  supplier_id: string;
  supplier_name: string;
  supplier_code: string | null;
  contact_calling_number: string | null;
  contact_whatsapp_number: string | null;
  contact_wechat_number: string | null;
  city_name: string | null;
  state_name: string | null;
  country_name: string | null;
  unit_price: number | null;
  currency: string;
  moq: number | null;
  notes: string | null;
  updated_at: string | null;
  created_at: string | null;
  is_preferred?: boolean;
}

interface SupplierLookupItem {
  id: string;
  company_name: string;
  supplier_type?: string;
  brand_description?: string;
}

function resolveImageUrl(url: string | null | undefined): string {
  if (!url) return "";
  let clean = url.trim();
  if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
    clean = clean.slice(1, -1).trim();
  }
  if (!clean) return "";
  if (clean.toLowerCase().startsWith("/static/uploads/")) {
    clean = "/static/uploads/" + clean.slice("/static/uploads/".length);
  } else if (clean.toLowerCase().startsWith("/uploads/")) {
    clean = "/uploads/" + clean.slice("/uploads/".length);
  }
  if (clean.startsWith("data:") || clean.startsWith("http://") || clean.startsWith("https://")) {
    return encodeURI(clean);
  }
  const fullUrl = `${API_ORIGIN}${clean.startsWith("/") ? "" : "/"}${clean}`;
  return encodeURI(fullUrl);
}

function formatCurrency(amount: number | null | undefined, currency = "CNY"): string {
  if (amount == null) return "—";
  const symbol = currency === "USD" ? "$" : currency === "EUR" ? "€" : currency === "INR" ? "₹" : "¥";
  return `${symbol} ${Number(amount).toFixed(2)}`;
}

interface ProductPriceCacheEntry {
  items: ProductPriceRow[];
  totalItems: number;
  totalPages: number;
  timestamp: number;
}
const productPriceListCache = new Map<string, ProductPriceCacheEntry>();
let productPriceListCacheUserId: string | null = null;

export function ProductPricesPage() {
  const { hasPermission, profile } = useAuth();
  const confirm = useConfirm();
  const currentUserId = profile?.id ?? null;
  if (productPriceListCacheUserId !== currentUserId) {
    productPriceListCache.clear();
    productPriceListCacheUserId = currentUserId;
  }
  const fetchPricesSeqRef = useRef(0);
  // Query Filters & Pagination State
  const initialCache = productPriceListCache.get("default");
  const [items, setItems] = useState<ProductPriceRow[]>(() => initialCache?.items || []);
  const [loading, setLoading] = useState<boolean>(() => !initialCache);
  const [error, setError] = useState<unknown>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [page, setPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(50);
  const [totalItems, setTotalItems] = useState<number>(() => initialCache?.totalItems || 0);
  const [totalPages, setTotalPages] = useState<number>(() => initialCache?.totalPages || 1);

  const [searchTerm, setSearchTerm] = useState<string>("");
  const [debouncedSearch, setDebouncedSearch] = useState<string>("");
  const [categoryFilter, setCategoryFilter] = useState<string>("");
  const [subCategoryFilter, setSubCategoryFilter] = useState<string>("");
  const [brandFilter, setBrandFilter] = useState<string>("");
  const [pricingStatusFilter, setPricingStatusFilter] = useState<"all" | "priced" | "unpriced">("all");
  const [filterOpen, setFilterOpen] = useState<boolean>(false);
  const [exportMenuOpen, setExportMenuOpen] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const [sortBy, setSortBy] = useState<string>("product_name_tally");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  // Accordion Expand State: product_id -> boolean
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});
  const [supplierQuotes, setSupplierQuotes] = useState<Record<string, SupplierQuote[]>>({});
  const [loadingQuotes, setLoadingQuotes] = useState<Record<string, boolean>>({});

  // Inline Price Editing State
  const [editingLinkId, setEditingLinkId] = useState<string | null>(null);
  const [editPriceInput, setEditPriceInput] = useState<string>("");
  const [savingLinkId, setSavingLinkId] = useState<string | null>(null);

  // Sub-table Quick Add State
  const [subTableSupplierId, setSubTableSupplierId] = useState<Record<string, string>>({});
  const [subTablePrice, setSubTablePrice] = useState<Record<string, string>>({});
  const [subTableCurrency, setSubTableCurrency] = useState<Record<string, string>>({});
  const [subTableMoq, setSubTableMoq] = useState<Record<string, string>>({});
  const [subTableIsPreferred, setSubTableIsPreferred] = useState<Record<string, boolean>>({});
  const [subTableSaving, setSubTableSaving] = useState<Record<string, boolean>>({});

  // Product Trade History Drawer State
  const [historyProduct, setHistoryProduct] = useState<{ id: string; name: string; code: string | null } | null>(null);
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState(false);

  const openHistoryDrawer = (p: { product_id: string; product_name: string; product_code: string | null }) => {
    setHistoryProduct({ id: p.product_id, name: p.product_name, code: p.product_code });
    setHistoryDrawerOpen(true);
  };

  /* Freeze Columns State */
  const [pinnedCols, setPinnedCols] = useState<Record<number, "left" | "right">>(() => {
    const saved = localStorage.getItem("product_prices_pinned_cols");
    if (saved !== null) {
      try {
        return JSON.parse(saved);
      } catch {
        // fallback
      }
    }
    return {};
  });

  useEffect(() => {
    localStorage.setItem("product_prices_pinned_cols", JSON.stringify(pinnedCols));
  }, [pinnedCols]);

  const [colLeftOffsets, setColLeftOffsets] = useState<Record<number, number>>({});
  const [colRightOffsets, setColRightOffsets] = useState<Record<number, number>>({});
  const [pinMenuOpen, setPinMenuOpen] = useState(false);
  const pinMenuRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);

  /* Close Freeze menu on click outside */
  useEffect(() => {
    if (!pinMenuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (pinMenuRef.current && !pinMenuRef.current.contains(e.target as Node)) {
        setPinMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [pinMenuOpen]);

  const togglePin = useCallback((colIdx: number) => {
    setPinnedCols((prev) => {
      const next = { ...prev };
      if (next[colIdx]) {
        delete next[colIdx];
      } else {
        next[colIdx] = colIdx === 5 ? "right" : "left";
      }
      return next;
    });
  }, []);

  const displayOrder = useMemo(() => {
    const allIndices = [0, 1, 2, 3, 4, 5];
    const lefts = allIndices.filter((idx) => pinnedCols[idx] === "left");
    const unpinned = allIndices.filter((idx) => !pinnedCols[idx]);
    const rights = allIndices.filter((idx) => pinnedCols[idx] === "right");
    return [...lefts, ...unpinned, ...rights];
  }, [pinnedCols]);

  useLayoutEffect(() => {
    if (!tableRef.current) return;
    const tableEl = tableRef.current;

    const updateOffsets = () => {
      const ths = tableEl.querySelectorAll("thead th");
      if (!ths.length) return;

      const lefts = displayOrder.filter((idx) => pinnedCols[idx] === "left");
      let accumLeft = 0;
      const nextLefts: Record<number, number> = {};
      for (const idx of lefts) {
        const thPos = displayOrder.indexOf(idx);
        if (ths[thPos]) {
          nextLefts[idx] = accumLeft;
          accumLeft += (ths[thPos] as HTMLElement).offsetWidth;
        }
      }

      const rights = displayOrder.filter((idx) => pinnedCols[idx] === "right").reverse();
      let accumRight = 0;
      const nextRights: Record<number, number> = {};
      for (const idx of rights) {
        const thPos = displayOrder.indexOf(idx);
        if (ths[thPos]) {
          nextRights[idx] = accumRight;
          accumRight += (ths[thPos] as HTMLElement).offsetWidth;
        }
      }

      setColLeftOffsets(nextLefts);
      setColRightOffsets(nextRights);
    };

    updateOffsets();
    const ro = new ResizeObserver(() => updateOffsets());
    ro.observe(tableEl);
    return () => ro.disconnect();
  }, [displayOrder, pinnedCols, items, loading]);

  const getFreezeStyle = useCallback(
    (colIdx: number, isHeader = false, bgOverride?: string): React.CSSProperties => {
      const dir = pinnedCols[colIdx];
      const stickyHeaderTop: React.CSSProperties = isHeader
        ? { position: "sticky", top: 0, zIndex: 12, backgroundColor: "#f8fafc" }
        : {};

      if (!dir) {
        return stickyHeaderTop;
      }

      const lefts = displayOrder.filter((idx) => pinnedCols[idx] === "left");
      const rights = displayOrder.filter((idx) => pinnedCols[idx] === "right");

      const isLastLeft = dir === "left" && colIdx === lefts[lefts.length - 1];
      const isFirstRight = dir === "right" && colIdx === rights[0];
      const bgColor = bgOverride || (isHeader ? "#f8fafc" : "#ffffff");

      if (dir === "left") {
        const left = colLeftOffsets[colIdx] ?? 0;
        return {
          position: "sticky",
          top: isHeader ? 0 : undefined,
          left: `${left}px`,
          zIndex: isHeader ? 30 : 10,
          backgroundColor: bgColor,
          boxShadow: isLastLeft ? "3px 0 6px -2px rgba(0, 0, 0, 0.15)" : "none",
          borderRight: isLastLeft ? "2px solid #cbd5e1" : undefined,
        };
      }

      const right = colRightOffsets[colIdx] ?? 0;
      return {
        position: "sticky",
        top: isHeader ? 0 : undefined,
        right: `${right}px`,
        zIndex: isHeader ? 30 : 10,
        backgroundColor: bgColor,
        boxShadow: isFirstRight ? "-3px 0 6px -2px rgba(0, 0, 0, 0.15)" : "none",
        borderLeft: isFirstRight ? "2px solid #cbd5e1" : undefined,
      };
    },
    [pinnedCols, colLeftOffsets, colRightOffsets, displayOrder]
  );

  // Modals
  const [assignModalProduct, setAssignModalProduct] = useState<ProductPriceRow | null>(null);
  const [assignSupplierId, setAssignSupplierId] = useState<string>("");
  const [assignUnitPrice, setAssignUnitPrice] = useState<string>("");
  const [assignCurrency, setAssignCurrency] = useState<string>("CNY");
  const [assignMoq, setAssignMoq] = useState<string>("");
  const [assignNotes, setAssignNotes] = useState<string>("");
  const [assignIsPreferred, setAssignIsPreferred] = useState<boolean>(false);
  const [assignSubmitting, setAssignSubmitting] = useState<boolean>(false);


  // Product Detail Drawer
  const [drawerProduct, setDrawerProduct] = useState<Product | null>(null);
  const [drawerLoading, setDrawerLoading] = useState<boolean>(false);

  // Lookups
  const categories = useLookup<ProductCategory>("/masters/product-categories", 250);
  const subCategories = useLookup<ProductSubCategory>("/masters/product-sub-categories", 500);
  const brands = useLookup<Brand>("/masters/brands", 250);
  const uoms = useLookup<Uom>("/masters/uom", 100);
  const hsnCodes = useLookup<Hsn>("/masters/hsn", 250);

  const [allSuppliers, setAllSuppliers] = useState<SupplierLookupItem[]>([]);

  // Load active suppliers list for dropdowns via fast lightweight lookup
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const { data } = await apiGet<SupplierLookupItem[]>("/inventory/product-prices/suppliers-lookup");
        if (!active) return;
        setAllSuppliers(Array.isArray(data) ? data : []);
      } catch (e) {
        console.error("Failed to load suppliers for lookup:", e);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Searchable supplier dropdown fetchers
  const supplierFetcher = useCallback(
    async (term: string) => {
      let list = allSuppliers;
      if (list.length === 0) {
        try {
          const { data } = await apiGet<SupplierLookupItem[]>("/inventory/product-prices/suppliers-lookup");
          list = Array.isArray(data) ? data : [];
          setAllSuppliers(list);
        } catch {
          list = [];
        }
      }
      const clean = term.trim().toLowerCase();
      const filtered = clean
        ? list.filter(
            (s) =>
              s.company_name.toLowerCase().includes(clean) ||
              (s.brand_description && s.brand_description.toLowerCase().includes(clean)) ||
              (s.supplier_type && s.supplier_type.toLowerCase().includes(clean))
          )
        : list;
      return filtered.map((s) => {
        const brand = s.brand_description?.trim();
        const display = brand ? `${brand} (${s.company_name})` : s.company_name;
        return {
          value: s.id,
          label: `${display}${s.supplier_type ? ` [${s.supplier_type}]` : ""}`,
        };
      });
    },
    [allSuppliers]
  );

  const supplierLabelFetcher = useCallback(
    async (id: string) => {
      if (!id) return "";
      let list = allSuppliers;
      if (list.length === 0) {
        try {
          const { data } = await apiGet<SupplierLookupItem[]>("/inventory/product-prices/suppliers-lookup");
          list = Array.isArray(data) ? data : [];
          setAllSuppliers(list);
        } catch {
          list = [];
        }
      }
      const match = list.find((s) => s.id === id);
      if (!match) return id;
      const brand = match.brand_description?.trim();
      const display = brand ? `${brand} (${match.company_name})` : match.company_name;
      return `${display}${match.supplier_type ? ` [${match.supplier_type}]` : ""}`;
    },
    [allSuppliers]
  );

  // Debounce search input without firing duplicate requests on mount
  useEffect(() => {
    if (searchTerm === debouncedSearch) return;
    const timer = setTimeout(() => {
      setDebouncedSearch(searchTerm);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchTerm, debouncedSearch]);

  // Close export dropdown when clicking outside
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    }
    if (exportMenuOpen) document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [exportMenuOpen]);

  // Active currency conversion rates for multi-currency price comparison
  const [currencyRates, setCurrencyRates] = useState<Record<string, number>>({ USD: 1.0, CNY: 7.14, EUR: 0.92, INR: 83.50 });

  useEffect(() => {
    (async () => {
      try {
        const { data } = await apiGet<{ base: string; rates: Record<string, number> }>("/masters/currencies/rates");
        if (data?.rates) {
          setCurrencyRates(data.rates);
        }
      } catch {
        // keep default fallback rates
      }
    })();
  }, []);

  const toUsd = useCallback(
    (price: number | null | undefined, curr: string | null | undefined): number => {
      if (price == null) return 999999999;
      const c = (curr || "USD").toUpperCase();
      const rate = currencyRates[c] || (c === "CNY" || c === "RMB" ? (currencyRates.CNY || 7.14) : c === "EUR" ? (currencyRates.EUR || 0.92) : c === "INR" ? (currencyRates.INR || 83.50) : 1.0);
      return price / (rate > 0 ? rate : 1.0);
    },
    [currencyRates]
  );

  const getConvertedEstimate = useCallback(
    (price: number | null | undefined, curr: string | null | undefined): string | null => {
      if (price == null) return null;
      const c = (curr || "USD").toUpperCase();
      const cnyRate = currencyRates.CNY || currencyRates.RMB || 7.14;
      const eurRate = currencyRates.EUR || 0.92;
      const inrRate = currencyRates.INR || 83.50;

      if (c === "CNY" || c === "RMB") {
        const usdVal = price / cnyRate;
        return `(~$ ${usdVal.toFixed(2)})`;
      } else if (c === "USD") {
        const cnyVal = price * cnyRate;
        return `(~¥ ${cnyVal.toFixed(2)})`;
      } else if (c === "EUR") {
        const usdVal = price / eurRate;
        return `(~$ ${usdVal.toFixed(2)})`;
      } else if (c === "INR") {
        const usdVal = price / inrRate;
        return `(~$ ${usdVal.toFixed(2)})`;
      }
      return null;
    },
    [currencyRates]
  );

  // Scoped subcategories
  const scopedSubCategories = useMemo(() => {
    if (!categoryFilter) return subCategories.items;
    return subCategories.items.filter((sc) => sc.category_id === categoryFilter);
  }, [categoryFilter, subCategories.items]);

  // Load Main Product Prices List
  const fetchPrices = useCallback(async () => {
    const params: Record<string, string | number> = {
      page,
      page_size: pageSize,
      sort_by: sortBy,
      sort_dir: sortDir,
    };

    if (debouncedSearch.trim()) params.search = debouncedSearch.trim();
    if (categoryFilter) params.category_id = categoryFilter;
    if (subCategoryFilter) params.sub_category_id = subCategoryFilter;
    if (brandFilter) params.brand_id = brandFilter;
    if (pricingStatusFilter === "priced") params.has_price = "true";
    else if (pricingStatusFilter === "unpriced") params.has_price = "false";

    const isDefaultUnfilteredQuery =
      !debouncedSearch.trim() &&
      !categoryFilter &&
      !subCategoryFilter &&
      !brandFilter &&
      pricingStatusFilter === "all" &&
      page === 1 &&
      pageSize === 50 &&
      sortBy === "product_name_tally" &&
      sortDir === "asc";

    const queryKey = toQueryString(params);
    const cached =
      productPriceListCache.get(queryKey) ||
      (isDefaultUnfilteredQuery ? productPriceListCache.get("default") : undefined);
    if (cached) {
      setItems(cached.items);
      setTotalItems(cached.totalItems);
      setTotalPages(cached.totalPages);
    } else {
      setLoading(true);
    }
    const seq = ++fetchPricesSeqRef.current;
    setError(null);
    try {
      const url = `/inventory/product-prices${queryKey}`;
      const { data, meta } = await apiGet<ProductPriceRow[]>(url);
      if (fetchPricesSeqRef.current !== seq) return;

      const itemsList = data || [];
      const metaAny = meta as Record<string, any> | undefined;
      const tItems = metaAny?.total_items ?? itemsList.length;
      const tPages = metaAny?.total_pages ?? 1;

      setItems(itemsList);
      setTotalItems(tItems);
      setTotalPages(tPages);

      productPriceListCache.set(queryKey, {
        items: itemsList,
        totalItems: tItems,
        totalPages: tPages,
        timestamp: Date.now(),
      });
      if (isDefaultUnfilteredQuery) {
        productPriceListCache.set("default", {
          items: itemsList,
          totalItems: tItems,
          totalPages: tPages,
          timestamp: Date.now(),
        });
      }
    } catch (err) {
      if (fetchPricesSeqRef.current === seq) setError(err);
    } finally {
      if (fetchPricesSeqRef.current === seq) setLoading(false);
    }
  }, [page, pageSize, debouncedSearch, categoryFilter, subCategoryFilter, brandFilter, pricingStatusFilter, sortBy, sortDir]);

  const handleSort = (columnKey: string) => {
    if (sortBy === columnKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(columnKey);
      setSortDir("asc");
    }
    setPage(1);
  };

  useEffect(() => {
    fetchPrices();
  }, [fetchPrices]);

  // Load Supplier Quotes for an Expanded Row
  const loadProductSuppliers = useCallback(async (productId: string) => {
    setLoadingQuotes((prev) => ({ ...prev, [productId]: true }));
    try {
      const { data } = await apiGet<SupplierQuote[]>(`/inventory/product-prices/${productId}/suppliers`);
      const quotes = data || [];
      setSupplierQuotes((prev) => ({ ...prev, [productId]: quotes }));

      // Also keep the main row strictly synchronized with the database quotes
      if (quotes.length > 0) {
        const preferredQuote = quotes.find((q) => q.is_preferred);
        const activeQuote = preferredQuote || quotes[0];
        setItems((prev) =>
          prev.map((r) => {
            if (r.product_id === productId) {
              return {
                ...r,
                best_price: activeQuote.unit_price,
                best_currency: activeQuote.currency || r.best_currency,
                primary_supplier_id: activeQuote.supplier_id,
                primary_supplier_name: activeQuote.supplier_name,
                primary_link_id: activeQuote.link_id,
                supplier_count: quotes.length,
                has_price: activeQuote.unit_price != null,
                is_preferred: Boolean(preferredQuote),
              };
            }
            return r;
          })
        );
      }
    } catch (err) {
      console.error(`Failed to load quotes for product ${productId}:`, err);
    } finally {
      setLoadingQuotes((prev) => ({ ...prev, [productId]: false }));
    }
  }, [toUsd]);

  // Manually select or unselect preferred supplier for a product
  const handleSetPreferredSupplier = async (productId: string, supplierId: string | null, supplierName?: string) => {
    // 1. Optimistic update of quotes in memory
    setSupplierQuotes((prev) => {
      const list = prev[productId] || [];
      return {
        ...prev,
        [productId]: list.map((q) => ({
          ...q,
          is_preferred: supplierId ? q.supplier_id === supplierId : false,
        })),
      };
    });

    // 2. Optimistic update of main row
    setItems((prev) =>
      prev.map((r) => {
        if (r.product_id === productId) {
          const quotes = supplierQuotes[productId] || [];
          const targetQuote = supplierId ? quotes.find((q) => q.supplier_id === supplierId) : null;
          if (targetQuote) {
            return {
              ...r,
              primary_supplier_id: targetQuote.supplier_id,
              primary_supplier_name: targetQuote.supplier_name,
              best_price: targetQuote.unit_price,
              best_currency: targetQuote.currency || r.best_currency,
              primary_link_id: targetQuote.link_id,
              is_preferred: true,
            };
          } else if (!supplierId) {
            const best = quotes[0];
            return {
              ...r,
              primary_supplier_id: best ? best.supplier_id : null,
              primary_supplier_name: best ? best.supplier_name : null,
              best_price: best ? best.unit_price : null,
              best_currency: best ? best.currency : r.best_currency,
              primary_link_id: best ? best.link_id : null,
              is_preferred: false,
            };
          }
        }
        return r;
      })
    );

    try {
      await apiPut(`/inventory/product-prices/${productId}/preferred-supplier`, { supplier_id: supplierId });
      productPriceListCache.clear();
      setSuccess(supplierId ? `Supplier ${supplierName || ""} selected as preferred` : "Preferred supplier removed (manual mode)");
      setTimeout(() => setSuccess(null), 3000);
      loadProductSuppliers(productId);
    } catch (err) {
      alert("Failed to update preferred supplier: " + (err instanceof Error ? err.message : String(err)));
      loadProductSuppliers(productId);
      fetchPrices();
    }
  };

  // Hover Pre-fetching: Fetches supplier quotes into memory as soon as mouse hovers over row or button
  const prefetchProductSuppliers = useCallback(
    (productId: string, supplierCount?: number) => {
      if (supplierCount === 0) {
        setSupplierQuotes((prev) => (prev[productId] ? prev : { ...prev, [productId]: [] }));
        return;
      }
      if (supplierQuotes[productId] || loadingQuotes[productId]) return;
      loadProductSuppliers(productId);
    },
    [loadProductSuppliers, supplierQuotes, loadingQuotes]
  );

  const toggleRowExpansion = useCallback(
    (productId: string, supplierCount?: number) => {
      setExpandedRows((prev) => {
        const nextState = !prev[productId];
        if (nextState) {
          if (supplierCount === 0) {
            setSupplierQuotes((q) => (q[productId] ? q : { ...q, [productId]: [] }));
          } else if (!supplierQuotes[productId] && !loadingQuotes[productId]) {
            loadProductSuppliers(productId);
          }
        }
        return { ...prev, [productId]: nextState };
      });
    },
    [loadProductSuppliers, supplierQuotes, loadingQuotes]
  );

  // Start Inline Price Edit
  const startInlineEdit = (linkId: string, currentPrice: number | null) => {
    setEditingLinkId(linkId);
    setEditPriceInput(currentPrice != null ? String(currentPrice) : "");
  };

  const cancelInlineEdit = () => {
    setEditingLinkId(null);
    setEditPriceInput("");
  };

  // Commit Inline Price Edit with Instant Optimistic UI
  const saveInlinePrice = async (linkId: string, productId: string) => {
    const clean = editPriceInput.replace(/[^0-9.]/g, "");
    const num = parseFloat(clean);
    if (isNaN(num) || num < 0) {
      cancelInlineEdit();
      return;
    }

    // 1. INSTANT OPTIMISTIC SUB-TABLE UPDATE (preserve added/preferred order; never reorder by price)
    const updatedQuotes = (supplierQuotes[productId] || []).map((q) =>
      q.link_id === linkId ? { ...q, unit_price: num } : q
    );
    setSupplierQuotes((prev) => ({ ...prev, [productId]: updatedQuotes }));

    // 2. INSTANT OPTIMISTIC MAIN ROW UPDATE
    const preferredQuote = updatedQuotes.find((q) => q.is_preferred);
    const firstQuoted = updatedQuotes.find((q) => q.unit_price != null);
    const newBestQuote = preferredQuote || firstQuoted || updatedQuotes[0];
    const newLowest = newBestQuote ? newBestQuote.unit_price : num;

    setItems((prev) =>
      prev.map((row) => {
        if (row.product_id === productId) {
          const isPrimary = row.primary_link_id === linkId;
          return {
            ...row,
            best_price: newLowest,
            best_currency: newBestQuote ? newBestQuote.currency : row.best_currency,
            primary_supplier_id: isPrimary ? row.primary_supplier_id : newBestQuote ? newBestQuote.supplier_id : row.primary_supplier_id,
            primary_supplier_name: isPrimary ? row.primary_supplier_name : newBestQuote ? newBestQuote.supplier_name : row.primary_supplier_name,
            has_price: true,
          };
        }
        return row;
      })
    );

    setEditingLinkId(null);
    setSuccess("Price updated successfully");
    setTimeout(() => setSuccess(null), 3000);

    setSavingLinkId(linkId);
    try {
      await apiPatch(`/inventory/product-prices/${linkId}`, { unit_price: num });
      productPriceListCache.clear();
    } catch (err) {
      alert("Failed to update price: " + (err instanceof Error ? err.message : String(err)));
      loadProductSuppliers(productId);
      fetchPrices();
    } finally {
      setSavingLinkId(null);
    }
  };

  // Delete a supplier quote link with Instant Optimistic UI
  const handleDeleteQuote = async (linkId: string, productId: string, supplierName: string) => {
    const confirmed = await confirm({
      title: "Remove Price Quote",
      message: `Are you sure you want to remove the price quote from ${supplierName}?`,
      itemName: supplierName,
      confirmLabel: "Remove Quote",
      variant: "danger",
    });
    if (!confirmed) return;

    // 1. INSTANT OPTIMISTIC SUB-TABLE REMOVAL (preserve added/preferred order)
    const remainingQuotes = (supplierQuotes[productId] || []).filter((q) => q.link_id !== linkId);
    setSupplierQuotes((prev) => ({ ...prev, [productId]: remainingQuotes }));

    // 2. INSTANT OPTIMISTIC MAIN ROW UPDATE
    const preferredQuote = remainingQuotes.find((q) => q.is_preferred);
    const firstQuoted = remainingQuotes.find((q) => q.unit_price != null);
    const bestQuote = preferredQuote || firstQuoted || null;
    const newLowest = bestQuote ? bestQuote.unit_price : null;
    const newBestQuote = bestQuote || null;

    setItems((prev) =>
      prev.map((row) => {
        if (row.product_id === productId) {
          return {
            ...row,
            best_price: newLowest,
            best_currency: newBestQuote ? newBestQuote.currency : row.best_currency,
            primary_supplier_id: newBestQuote ? newBestQuote.supplier_id : null,
            primary_supplier_name: newBestQuote ? newBestQuote.supplier_name : null,
            primary_link_id: newBestQuote ? newBestQuote.link_id : null,
            supplier_count: remainingQuotes.length,
            has_price: newLowest != null,
          };
        }
        return row;
      })
    );

    setSuccess(`Quote from ${supplierName} removed`);
    setTimeout(() => setSuccess(null), 3000);

    try {
      await apiDelete(`/inventory/product-prices/${linkId}`);
      productPriceListCache.clear();
    } catch (err) {
      alert("Failed to remove quote: " + (err instanceof Error ? err.message : String(err)));
      loadProductSuppliers(productId);
      fetchPrices();
    }
  };

  // Quick Add Supplier Quote in Sub-table with Instant Optimistic UI
  const handleQuickAddQuote = async (productId: string) => {
    const suppId = subTableSupplierId[productId];
    const priceStr = subTablePrice[productId];
    const curr = subTableCurrency[productId] || "CNY";
    const moqStr = subTableMoq[productId];

    if (!suppId || !priceStr) {
      return;
    }
    const cleanPrice = priceStr.replace(/[^0-9.]/g, "");
    const priceNum = parseFloat(cleanPrice);
    if (isNaN(priceNum) || priceNum < 0) {
      return;
    }

    const moqVal = moqStr ? parseFloat(moqStr.replace(/[^0-9.]/g, "")) : null;
    const resolvedSuppName = allSuppliers.find((s) => s.id === suppId)?.company_name || "Supplier";

    const isPref = Boolean(subTableIsPreferred[productId]);

    // 1. INSTANT OPTIMISTIC SUB-TABLE UPDATE
    setSupplierQuotes((prev) => {
      const existing = prev[productId] || [];
      const idx = existing.findIndex((q) => q.supplier_id === suppId);
      const newQuote: SupplierQuote = {
        link_id: idx >= 0 ? existing[idx].link_id : `temp-${Date.now()}`,
        product_id: productId,
        supplier_id: suppId,
        supplier_name: resolvedSuppName,
        supplier_code: null,
        contact_calling_number: idx >= 0 ? existing[idx].contact_calling_number : null,
        contact_whatsapp_number: idx >= 0 ? existing[idx].contact_whatsapp_number : null,
        contact_wechat_number: idx >= 0 ? existing[idx].contact_wechat_number : null,
        city_name: idx >= 0 ? existing[idx].city_name : null,
        state_name: idx >= 0 ? existing[idx].state_name : null,
        country_name: idx >= 0 ? existing[idx].country_name : null,
        unit_price: priceNum,
        currency: curr,
        moq: moqVal,
        notes: null,
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        is_preferred: isPref,
      };
      const cleaned = isPref ? existing.map(q => ({ ...q, is_preferred: false })) : existing;
      const nextList = idx >= 0 ? cleaned.map((q, i) => (i === idx ? newQuote : q)) : [...cleaned, newQuote];
      nextList.sort((a, b) => (a.is_preferred === b.is_preferred ? 0 : a.is_preferred ? -1 : 1));
      return { ...prev, [productId]: nextList };
    });

    // 2. INSTANT OPTIMISTIC MAIN ROW UPDATE
    setItems((prev) =>
      prev.map((row) => {
        if (row.product_id === productId) {
          const wasLinked = supplierQuotes[productId]?.some((q) => q.supplier_id === suppId);
          const newCount = wasLinked ? row.supplier_count : (row.supplier_count || 0) + 1;
          const makeActive = isPref || row.primary_supplier_id == null || (wasLinked && row.primary_supplier_id === suppId);
          return {
            ...row,
            best_price: makeActive ? priceNum : row.best_price,
            best_currency: makeActive ? curr : row.best_currency,
            primary_supplier_id: makeActive ? suppId : row.primary_supplier_id,
            primary_supplier_name: makeActive ? resolvedSuppName : row.primary_supplier_name,
            supplier_count: newCount,
            has_price: true,
            is_preferred: isPref ? true : row.is_preferred,
          };
        }
        return row;
      })
    );

    // 3. Clear inputs immediately
    setSubTableSupplierId((prev) => ({ ...prev, [productId]: "" }));
    setSubTablePrice((prev) => ({ ...prev, [productId]: "" }));
    setSubTableMoq((prev) => ({ ...prev, [productId]: "" }));
    setSubTableIsPreferred((prev) => ({ ...prev, [productId]: false }));
    setSuccess("Supplier quote added successfully");
    setTimeout(() => setSuccess(null), 3000);

    // 4. Background Sync with Server
    setSubTableSaving((prev) => ({ ...prev, [productId]: true }));
    try {
      const res = await apiPost<{ link_id: string }>("/inventory/product-prices/assign", {
        product_id: productId,
        supplier_id: suppId,
        unit_price: priceNum,
        currency: curr,
        moq: moqVal,
        is_preferred: isPref,
      });
      if (res.data?.link_id) {
        productPriceListCache.clear();
        setItems((prev) =>
          prev.map((r) =>
            r.product_id === productId && (isPref || !r.primary_link_id)
              ? { ...r, primary_link_id: res.data!.link_id, has_price: true }
              : r
          )
        );
      }
      loadProductSuppliers(productId);
    } catch (err) {
      alert("Failed to add supplier quote: " + (err instanceof Error ? err.message : String(err)));
      fetchPrices();
    } finally {
      setSubTableSaving((prev) => ({ ...prev, [productId]: false }));
    }
  };

  // Open Modal: Add / Assign Supplier & Price Quote
  const openAssignModal = (row: ProductPriceRow) => {
    setAssignModalProduct(row);
    setAssignSupplierId("");
    setAssignUnitPrice("");
    setAssignCurrency(row.best_currency || "CNY");
    setAssignMoq("");
    setAssignNotes("");
    setAssignIsPreferred(false);
    if ((row.supplier_count || 0) > 0 && !supplierQuotes[row.product_id]) {
      loadProductSuppliers(row.product_id);
    }
  };

  const closeAssignModal = () => {
    setAssignModalProduct(null);
    setAssignSubmitting(false);
  };

  // Save Supplier Quote from Modal with Instant Optimistic UI
  const handleSaveAssignModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignModalProduct) return;
    if (!assignSupplierId) {
      alert("Please select a supplier");
      return;
    }
    const cleanPrice = assignUnitPrice.replace(/[^0-9.]/g, "");
    const priceVal = parseFloat(cleanPrice);
    if (isNaN(priceVal) || priceVal < 0) {
      alert("Please enter a valid unit price (>= 0)");
      return;
    }
    setAssignSubmitting(true);

    const productId = assignModalProduct.product_id;
    const suppId = assignSupplierId;
    const curr = assignCurrency;
    const moqVal = assignMoq ? parseFloat(assignMoq.replace(/[^0-9.]/g, "")) : null;
    const notesVal = assignNotes.trim() || null;
    const resolvedSuppName =
      allSuppliers.find((s) => s.id === suppId)?.company_name ||
      assignModalProduct.primary_supplier_name ||
      "Supplier";

    // 1. INSTANT OPTIMISTIC MAIN ROW UPDATE
    setItems((prev) =>
      prev.map((row) => {
        if (row.product_id === productId) {
          const wasLinked = supplierQuotes[productId]?.some((q) => q.supplier_id === suppId);
          const newCount = wasLinked ? row.supplier_count : (row.supplier_count || 0) + 1;
          const makeActive = assignIsPreferred || row.primary_supplier_id == null || (wasLinked && row.primary_supplier_id === suppId);
          return {
            ...row,
            best_price: makeActive ? priceVal : row.best_price,
            best_currency: makeActive ? curr : row.best_currency,
            primary_supplier_id: makeActive ? suppId : row.primary_supplier_id,
            primary_supplier_name: makeActive ? resolvedSuppName : row.primary_supplier_name,
            supplier_count: newCount,
            has_price: true,
            is_preferred: assignIsPreferred ? true : row.is_preferred,
          };
        }
        return row;
      })
    );

    // 2. INSTANT OPTIMISTIC SUB-TABLE UPDATE (if quotes were already opened)
    setSupplierQuotes((prev) => {
      const existing = prev[productId];
      if (!existing) return prev;
      const idx = existing.findIndex((q) => q.supplier_id === suppId);
      const newQuote: SupplierQuote = {
        link_id: idx >= 0 ? existing[idx].link_id : `temp-${Date.now()}`,
        product_id: productId,
        supplier_id: suppId,
        supplier_name: resolvedSuppName,
        supplier_code: null,
        contact_calling_number: idx >= 0 ? existing[idx].contact_calling_number : null,
        contact_whatsapp_number: idx >= 0 ? existing[idx].contact_whatsapp_number : null,
        contact_wechat_number: idx >= 0 ? existing[idx].contact_wechat_number : null,
        city_name: idx >= 0 ? existing[idx].city_name : null,
        state_name: idx >= 0 ? existing[idx].state_name : null,
        country_name: idx >= 0 ? existing[idx].country_name : null,
        unit_price: priceVal,
        currency: curr,
        moq: moqVal,
        notes: notesVal,
        updated_at: new Date().toISOString(),
        created_at: idx >= 0 ? existing[idx].created_at : new Date().toISOString(),
        is_preferred: assignIsPreferred,
      };
      const cleaned = assignIsPreferred ? existing.map(q => ({ ...q, is_preferred: false })) : existing;
      const nextList = idx >= 0 ? cleaned.map((q, i) => (i === idx ? newQuote : q)) : [...cleaned, newQuote];
      nextList.sort((a, b) => (a.is_preferred === b.is_preferred ? 0 : a.is_preferred ? -1 : 1));
      return { ...prev, [productId]: nextList };
    });

    // 3. INSTANT CLOSE & SUCCESS NOTIFICATION
    closeAssignModal();
    setSuccess("Supplier and price assigned successfully");
    setTimeout(() => setSuccess(null), 3000);

    // 4. Background Sync with Server
    try {
      const res = await apiPost<{ link_id: string }>("/inventory/product-prices/assign", {
        product_id: productId,
        supplier_id: suppId,
        unit_price: priceVal,
        currency: curr,
        moq: moqVal,
        notes: notesVal,
        is_preferred: assignIsPreferred,
      });
      if (res.data?.link_id) {
        productPriceListCache.clear();
        setItems((prev) =>
          prev.map((r) =>
            r.product_id === productId && (assignIsPreferred || !r.primary_link_id)
              ? { ...r, primary_link_id: res.data!.link_id, has_price: true }
              : r
          )
        );
      }
      loadProductSuppliers(productId);
    } catch (err) {
      alert("Failed to assign supplier: " + (err instanceof Error ? err.message : String(err)));
      fetchPrices();
    } finally {
      setAssignSubmitting(false);
    }
  };

  // Open Product Detail Drawer (Instant 0ms with local summary fallback)
  const openProductDrawer = async (productId: string, fallbackItem?: any) => {
    const summary = fallbackItem || items.find((p) => p.product_id === productId || (p as any).id === productId);
    if (summary) {
      setDrawerProduct({
        id: summary.product_id || (summary as any).id || productId,
        product_code: summary.product_code || "",
        product_name: summary.product_name || "",
        product_name_tally: summary.product_name_tally || summary.product_name || "",
        specification: summary.specification || "",
        category_id: summary.category_id || "",
        sub_category_id: summary.sub_category_id || "",
        brand_id: summary.brand_id || "",
        uom_id: summary.uom_id || "",
        packaging_quantity: summary.packaging_quantity,
        packaging_gross_weight: summary.packaging_gross_weight,
        packaging_unit_cbm: summary.packaging_unit_cbm,
        status: "active",
      } as any);
      setDrawerLoading(false);
    } else {
      setDrawerLoading(true);
    }
    try {
      const { data } = await apiGet<Product>(`/masters/products/${productId}`);
      if (data) {
        setDrawerProduct(data);
      }
    } catch (err) {
      console.error("Failed to load product details:", err);
    } finally {
      setDrawerLoading(false);
    }
  };

  const closeProductDrawer = () => {
    setDrawerProduct(null);
  };

  useEffect(() => {
    const handleNavActiveClick = (e: Event) => {
      const customEvent = e as CustomEvent<{ key?: string; path?: string }>;
      if (customEvent.detail?.key === "product-prices") {
        setHistoryDrawerOpen(false);
        closeProductDrawer();
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    };
    window.addEventListener("erp:nav-active-click", handleNavActiveClick);
    return () => window.removeEventListener("erp:nav-active-click", handleNavActiveClick);
  }, []);

  // Export with active filters and direct file download
  const handleExport = async (format: "xlsx" | "csv") => {
    setExporting(true);
    setError(null);
    try {
      const params: Record<string, string> = {};
      if (categoryFilter) params.category_id = categoryFilter;
      if (subCategoryFilter) params.sub_category_id = subCategoryFilter;
      if (brandFilter) params.brand_id = brandFilter;
      if (pricingStatusFilter === "priced") params.has_price = "true";
      else if (pricingStatusFilter === "unpriced") params.has_price = "false";
      if (debouncedSearch.trim()) params.search = debouncedSearch.trim();

      const queryStr = toQueryString(params);
      await downloadExport(
        `/inventory/product-prices${queryStr ? queryStr : ""}`,
        format,
        "product_prices"
      );
      setSuccess(`Product prices exported successfully (${format.toUpperCase()}).`);
    } catch (err) {
      setError(err);
    } finally {
      setExporting(false);
    }
  };


  return (
    <AppShell activeKey="product-prices">
      <main className="page">
        {/* Page Header */}
        <div className="page-header" style={{ marginBottom: "16px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <h1 className="page-title">Product Prices</h1>
              <span className="badge badge-info" style={{ fontSize: "12px", padding: "4px 8px" }}>
                {totalItems} Products
              </span>
            </div>
          </div>

          {/* Action Toolbar Aligned to Top-Right (Red Box area) */}
          <div className="page-header-actions" style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", marginLeft: "auto" }}>
            {/* Live Exchange Rate Indicator */}
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                padding: "5px 12px",
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "6px",
                fontSize: "12px",
                color: "#475569",
                fontWeight: 500,
              }}
              title="Daily central-bank synced exchange rates used for normalizing multi-currency supplier price comparison"
            >
              <span style={{ fontSize: "13px" }}>💱</span>
              <span>1 USD ≈ <b style={{ color: "#0f172a" }}>¥{(currencyRates.CNY || 7.14).toFixed(2)} CNY</b></span>
              <span style={{ color: "#cbd5e1" }}>|</span>
              <span><b style={{ color: "#0f172a" }}>€{(currencyRates.EUR || 0.92).toFixed(2)} EUR</b></span>
              <span style={{ color: "#cbd5e1" }}>|</span>
              <span><b style={{ color: "#0f172a" }}>₹{(currencyRates.INR || 83.50).toFixed(2)} INR</b></span>
            </div>

            {/* Refresh Button */}
            <button
              type="button"
              className="btn btn-small"
              onClick={fetchPrices}
              title="Refresh table data"
            >
              🔄 Refresh
            </button>

            {/* Filter Funnel Toggle (Matching Products Master) */}
            <button
              type="button"
              className={`btn btn-header-filter ${filterOpen ? "active" : ""}`}
              style={{
                background: filterOpen ? "#0061f2" : "#475569",
                color: "#ffffff",
                padding: "8px 12px",
                borderRadius: "6px",
                border: "none",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                boxShadow: "0 2px 4px rgba(0,0,0,0.1)",
              }}
              onClick={() => setFilterOpen((v) => !v)}
              title="Toggle Filter Options"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>
              </svg>
            </button>

            {/* Export Dropdown (Matching Products Master Orange Imp/Exp Style) */}
            {hasPermission("product_price.export") && (
              <div ref={exportMenuRef} style={{ position: "relative", display: "inline-block" }}>
              <button
                type="button"
                className="btn btn-imp-exp"
                aria-haspopup="menu"
                aria-expanded={exportMenuOpen}
                onClick={() => setExportMenuOpen((v) => !v)}
                disabled={exporting}
                style={{
                  background: "#f59e0b",
                  color: "#ffffff",
                  border: "none",
                  padding: "8px 14px",
                  borderRadius: "6px",
                  fontWeight: 700,
                  fontSize: "13px",
                  cursor: exporting ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  boxShadow: "0 2px 4px rgba(245, 158, 11, 0.25)",
                }}
                title="Export complete pricing directory"
              >
                <span>{exporting ? "Exporting..." : "Export"}</span>
                {!exporting && (
                  <svg
                    className="imp-exp-chevron"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                )}
              </button>

              {exportMenuOpen && (
                <div className="imp-exp-menu" role="menu" style={{ minWidth: "220px" }}>
                  <div
                    style={{
                      padding: "6px 10px",
                      fontSize: "11px",
                      fontWeight: 700,
                      color: "#64748b",
                      textTransform: "uppercase",
                      letterSpacing: "0.5px",
                    }}
                  >
                    Export Options {totalItems > 0 && `(${totalItems.toLocaleString()} Products)`}
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className="imp-exp-menu-item"
                    onClick={() => {
                      setExportMenuOpen(false);
                      handleExport("xlsx");
                    }}
                  >
                    <span className="imp-exp-icon-badge imp-exp-icon-badge--export" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <polyline points="7 10 12 15 17 10" />
                        <line x1="12" y1="15" x2="12" y2="3" />
                      </svg>
                    </span>
                    <div>
                      <div style={{ fontWeight: 600 }}>Export to Excel (.xlsx)</div>
                      <div style={{ fontSize: "11px", color: "#64748b", fontWeight: 400 }}>
                        Styled spreadsheet with auto-filters
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="imp-exp-menu-item"
                    onClick={() => {
                      setExportMenuOpen(false);
                      handleExport("csv");
                    }}
                  >
                    <span className="imp-exp-icon-badge imp-exp-icon-badge--sample" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                        <polyline points="14 2 14 8 20 8" />
                        <line x1="16" y1="13" x2="8" y2="13" />
                        <line x1="16" y1="17" x2="8" y2="17" />
                      </svg>
                    </span>
                    <div>
                      <div style={{ fontWeight: 600 }}>Export to CSV (.csv)</div>
                      <div style={{ fontSize: "11px", color: "#64748b", fontWeight: 400 }}>
                        Universal comma-separated format
                      </div>
                    </div>
                  </button>
                </div>
              )}
            </div>
            )}
          </div>
        </div>

        <Banner error={error} success={success} />

        {/* Expandable Filter Box matching ERP Design */}
        {filterOpen && (
          <div
            className="card"
            style={{
              padding: "16px 20px",
              marginBottom: "16px",
              background: "#ffffff",
              borderRadius: "10px",
              border: "1px solid #e2e8f0",
              boxShadow: "0 2px 8px rgba(0,0,0,0.04)",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px" }}>
              <div style={{ fontWeight: 600, fontSize: "14px", color: "#0f172a", display: "flex", alignItems: "center", gap: "6px" }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>
                </svg>
                Filter Options
              </div>
              <button
                type="button"
                className="btn btn-small"
                style={{
                  background: "#f1f5f9",
                  color: "#475569",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontWeight: 600,
                  padding: "5px 14px",
                  fontSize: "12px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
                onClick={() => {
                  setCategoryFilter("");
                  setSubCategoryFilter("");
                  setBrandFilter("");
                  setPricingStatusFilter("all");
                  setSearchTerm("");
                  setDebouncedSearch("");
                  setPage(1);
                }}
              >
                Reset Filters
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "16px" }}>
              {/* Category Filter */}
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>Category</label>
                <SearchableFilterDropdown
                  value={categoryFilter || null}
                  onChange={(val) => {
                    setCategoryFilter(val || "");
                    setSubCategoryFilter("");
                    setPage(1);
                  }}
                  placeholder="All"
                  allLabel="All"
                  fetchOptions={async (term) => {
                    const q = term.toLowerCase().trim();
                    return categories.items
                      .filter((c) => !q || c.name.toLowerCase().includes(q))
                      .map((c) => ({ value: c.id, label: c.name }));
                  }}
                  fetchLabelForValue={async (val) => {
                    const c = categories.items.find((item) => item.id === val);
                    return c ? c.name : "";
                  }}
                />
              </div>

              {/* Sub Category Filter */}
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>Sub Category</label>
                <SearchableFilterDropdown
                  value={subCategoryFilter || null}
                  onChange={(val) => {
                    setSubCategoryFilter(val || "");
                    setPage(1);
                  }}
                  placeholder="All"
                  allLabel="All"
                  fetchOptions={async (term) => {
                    const q = term.toLowerCase().trim();
                    return scopedSubCategories
                      .filter((sc) => !q || sc.name.toLowerCase().includes(q) || (sc.code && sc.code.toLowerCase().includes(q)))
                      .map((sc) => ({ value: sc.id, label: sc.name }));
                  }}
                  fetchLabelForValue={async (val) => {
                    const sc = subCategories.items.find((item) => item.id === val);
                    return sc ? sc.name : "";
                  }}
                />
              </div>

              {/* Brand Filter */}
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>Brand</label>
                <SearchableFilterDropdown
                  value={brandFilter || null}
                  onChange={(val) => {
                    setBrandFilter(val || "");
                    setPage(1);
                  }}
                  placeholder="All"
                  allLabel="All"
                  fetchOptions={async (term) => {
                    const q = term.toLowerCase().trim();
                    return brands.items
                      .filter((b) => !q || b.name.toLowerCase().includes(q))
                      .map((b) => ({ value: b.id, label: b.name }));
                  }}
                  fetchLabelForValue={async (val) => {
                    const b = brands.items.find((item) => item.id === val);
                    return b ? b.name : "";
                  }}
                />
              </div>

              {/* Pricing Status Filter */}
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>Pricing Status</label>
                <SearchableFilterDropdown
                  value={pricingStatusFilter === "all" ? null : pricingStatusFilter}
                  onChange={(val) => {
                    setPricingStatusFilter((val || "all") as any);
                    setPage(1);
                  }}
                  placeholder="All"
                  allLabel="All"
                  options={[
                    { value: "priced", label: "Priced Items Only" },
                    { value: "unpriced", label: "Unpriced Items Only" },
                  ]}
                />
              </div>
            </div>
          </div>
        )}

        {/* Main Product Table */}
        <div
          className="card"
          style={{
            background: "#ffffff",
            borderRadius: "8px",
            border: "1px solid #e2e8f0",
            overflow: "hidden",
            boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
          }}
        >
          {/* Table Card Toolbar matching Products Master */}
          <div
            className="toolbar"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "10px 16px",
              gap: "10px",
              flexWrap: "wrap",
              borderBottom: "1px solid #e2e8f0",
            }}
          >
            {/* Left Group: Items/Page + Freeze Columns (grouped together in yellow box) */}
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <select
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setPage(1);
                  }}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "13px",
                    background: "#ffffff",
                  }}
                >
                  <option value={10}>10</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
                <span style={{ fontSize: "13px", color: "#64748b", fontWeight: 500 }}>Items/Page</span>
              </div>

              {/* Freeze Columns Popover matching Products Master */}
              <div ref={pinMenuRef} style={{ position: "relative" }}>
                <button
                  type="button"
                  onClick={() => setPinMenuOpen((v) => !v)}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "13px",
                    background: pinMenuOpen ? "#e2e8f0" : "#ffffff",
                    cursor: "pointer",
                    color: "#0f172a",
                    fontWeight: 600,
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  📌 Freeze Columns ({Object.keys(pinnedCols).length})
                </button>
                {pinMenuOpen && (
                  <div
                    style={{
                      position: "absolute",
                      left: 0,
                      top: "38px",
                      zIndex: 100,
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: "8px",
                      boxShadow: "0 8px 24px rgba(0,0,0,0.15)",
                      padding: "12px",
                      minWidth: "220px",
                      display: "flex",
                      flexDirection: "column",
                    }}
                  >
                    <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", marginBottom: "8px", borderBottom: "1px solid #f1f5f9", paddingBottom: "6px" }}>
                      Toggle Frozen Columns
                    </div>
                    <div style={{ maxHeight: "200px", overflowY: "auto", paddingRight: "4px" }}>
                      {PRODUCT_PRICE_COLUMNS.map((label, idx) => {
                        const isPinned = Boolean(pinnedCols[idx]);
                        return (
                          <label key={label} style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", cursor: "pointer", padding: "4px 0" }}>
                            <input type="checkbox" checked={isPinned} onChange={() => togglePin(idx)} /> {label}
                          </label>
                        );
                      })}
                    </div>
                    <div style={{ borderTop: "1px solid #f1f5f9", marginTop: "8px", paddingTop: "8px" }}>
                      <button
                        type="button"
                        onClick={() => setPinnedCols({})}
                        style={{
                          width: "100%",
                          padding: "6px 8px",
                          fontSize: "12px",
                          borderRadius: "4px",
                          border: "1px solid #e2e8f0",
                          background: "#f8fafc",
                          cursor: "pointer",
                          color: "#dc2626",
                          fontWeight: 600,
                        }}
                      >
                        Clear All Freezes
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Search Input Box */}
            <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
              <input
                type="text"
                placeholder="Search code, name, barcode, or supplier..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                style={{
                  padding: "8px 36px 8px 34px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  width: "320px",
                  maxWidth: "100%",
                  fontSize: "13px",
                  outline: "none",
                }}
              />
              <span
                style={{
                  position: "absolute",
                  left: "10px",
                  color: "#94a3b8",
                  fontSize: "13px",
                  pointerEvents: "none",
                }}
              >
                🔍
              </span>
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => setSearchTerm("")}
                  title="Clear search"
                  style={{
                    position: "absolute",
                    right: "8px",
                    background: "none",
                    border: "none",
                    cursor: "pointer",
                    color: "#94a3b8",
                    fontSize: "14px",
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          </div>
          <div className="table-scroll" style={{ maxHeight: "calc(100vh - 270px)", minHeight: "380px", overflowY: "auto", overflowX: "auto" }}>
            <table ref={tableRef} className="table" style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0 }}>
              <thead>
                <tr style={{ textAlign: "left" }}>
                  {displayOrder.map((colIdx) => {
                    switch (colIdx) {
                      case 0:
                        return (
                          <th
                            key={0}
                            style={{
                              padding: "12px 14px",
                              width: "70px",
                              minWidth: "70px",
                              textAlign: "center",
                              color: "#475569",
                              whiteSpace: "nowrap",
                              borderBottom: "2px solid #cbd5e1",
                              boxShadow: "0 2px 3px rgba(0, 0, 0, 0.06)",
                              ...getFreezeStyle(0, true),
                            }}
                          >
                            Sr. No.
                          </th>
                        );
                      case 1:
                        return (
                          <th
                            key={1}
                            onClick={() => handleSort("product_name_tally")}
                            style={{
                              padding: "12px 14px",
                              color: "#475569",
                              minWidth: "260px",
                              cursor: "pointer",
                              userSelect: "none",
                              borderBottom: "2px solid #cbd5e1",
                              boxShadow: "0 2px 3px rgba(0, 0, 0, 0.06)",
                              ...getFreezeStyle(1, true),
                            }}
                            title="Click to sort by Product Name"
                          >
                            Product Name &amp; Code {sortBy === "product_name_tally" ? (sortDir === "asc" ? "▲" : "▼") : "↕"}
                          </th>
                        );
                      case 2:
                        return (
                          <th
                            key={2}
                            style={{
                              padding: "12px 14px",
                              color: "#475569",
                              width: "160px",
                              minWidth: "160px",
                              borderBottom: "2px solid #cbd5e1",
                              boxShadow: "0 2px 3px rgba(0, 0, 0, 0.06)",
                              ...getFreezeStyle(2, true),
                            }}
                          >
                            Category &amp; Brand
                          </th>
                        );
                      case 3:
                        return (
                          <th
                            key={3}
                            onClick={() => handleSort("best_price")}
                            style={{
                              padding: "12px 14px",
                              color: "#475569",
                              width: "150px",
                              minWidth: "150px",
                              cursor: "pointer",
                              userSelect: "none",
                              borderBottom: "2px solid #cbd5e1",
                              boxShadow: "0 2px 3px rgba(0, 0, 0, 0.06)",
                              ...getFreezeStyle(3, true),
                            }}
                            title="Click to sort by Best Price"
                          >
                            Best Price (Quote) {sortBy === "best_price" ? (sortDir === "asc" ? "▲" : "▼") : "↕"}
                          </th>
                        );
                      case 4:
                        return (
                          <th
                            key={4}
                            style={{
                              padding: "12px 14px",
                              color: "#475569",
                              minWidth: "220px",
                              borderBottom: "2px solid #cbd5e1",
                              boxShadow: "0 2px 3px rgba(0, 0, 0, 0.06)",
                              ...getFreezeStyle(4, true),
                            }}
                          >
                            Supplier Brand
                          </th>
                        );
                      case 5:
                        return (
                          <th
                            key={5}
                            style={{
                              padding: "12px 14px",
                              color: "#475569",
                              width: "150px",
                              minWidth: "150px",
                              textAlign: "center",
                              borderBottom: "2px solid #cbd5e1",
                              boxShadow: "0 2px 3px rgba(0, 0, 0, 0.06)",
                              ...getFreezeStyle(5, true),
                            }}
                          >
                            Actions
                          </th>
                        );
                      default:
                        return null;
                    }
                  })}
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <TableSkeletonRows colCount={6} rowCount={8} cellPadding="12px 14px" />
                ) : items.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ padding: "40px", textAlign: "center", color: "#64748b" }}>
                      <div style={{ fontSize: "16px", marginBottom: "4px" }}>No products found</div>
                      <div style={{ fontSize: "13px", color: "#94a3b8" }}>
                        Try clearing search or changing the pricing status filter.
                      </div>
                    </td>
                  </tr>
                ) : (
                  items.map((row, idx) => {
                    const srNo = (page - 1) * pageSize + idx + 1;
                    const isExpanded = Boolean(expandedRows[row.product_id]);
                    const isEditingBestPrice = editingLinkId === row.primary_link_id;
                    const isSavingBestPrice = savingLinkId === row.primary_link_id;
                    const quotes = supplierQuotes[row.product_id] || [];
                    const isLoadingQuotes = loadingQuotes[row.product_id];

                    return (
                      <Fragment key={row.product_id}>
                        {/* Main Product Row with Hover Pre-fetching */}
                        <tr
                          onMouseEnter={() => prefetchProductSuppliers(row.product_id, row.supplier_count)}
                          style={{
                            background: isExpanded ? "#f1f5f9" : idx % 2 === 0 ? "#ffffff" : "#fafafa",
                            borderBottom: isExpanded ? "none" : "1px solid #e2e8f0",
                            transition: "background 0.15s ease",
                          }}
                        >
                          {displayOrder.map((colIdx) => {
                            const rowBg = isExpanded ? "#f1f5f9" : idx % 2 === 0 ? "#ffffff" : "#fafafa";
                            switch (colIdx) {
                              case 0:
                                return (
                                  <td
                                    key={0}
                                    style={{
                                      padding: "12px 14px",
                                      textAlign: "center",
                                      fontWeight: 600,
                                      color: "#64748b",
                                      fontSize: "13px",
                                      ...getFreezeStyle(0, false, rowBg),
                                    }}
                                  >
                                    {srNo}
                                  </td>
                                );
                              case 1:
                                return (
                                  <td key={1} style={{ padding: "12px 14px", ...getFreezeStyle(1, false, rowBg) }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                                      {/* Photo thumbnail (shown only when product has an image) */}
                                      {row.images && row.images.length > 0 && (
                                        <div
                                          style={{
                                            width: "38px",
                                            height: "38px",
                                            borderRadius: "6px",
                                            background: "#f1f5f9",
                                            border: "1px solid #e2e8f0",
                                            display: "flex",
                                            alignItems: "center",
                                            justifyContent: "center",
                                            overflow: "hidden",
                                            flexShrink: 0,
                                          }}
                                        >
                                          <img
                                            src={resolveImageUrl(row.images[0])}
                                            alt="Thumb"
                                            style={{ width: "100%", height: "100%", objectFit: "cover" }}
                                          />
                                        </div>
                                      )}

                                      <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                                        <button
                                          type="button"
                                          onClick={() => openProductDrawer(row.product_id, row)}
                                          style={{
                                            background: "none",
                                            border: "none",
                                            padding: 0,
                                            color: "var(--color-primary, #2563eb)",
                                            fontSize: "14px",
                                            fontWeight: 700,
                                            cursor: "pointer",
                                            textAlign: "left",
                                            lineHeight: "1.3",
                                          }}
                                          title="Click to view product specifications"
                                        >
                                          {row.product_name_tally || row.product_name}
                                        </button>

                                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                          {row.product_code && (
                                            <span
                                              style={{
                                                fontSize: "11px",
                                                fontFamily: "monospace",
                                                background: "#e2e8f0",
                                                padding: "1px 5px",
                                                borderRadius: "4px",
                                                color: "#334155",
                                                fontWeight: 600,
                                              }}
                                            >
                                              {row.product_code}
                                            </span>
                                          )}
                                          {row.barcode && (
                                            <span style={{ fontSize: "11px", color: "#64748b" }}>
                                              Barcode: {row.barcode}
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    </div>
                                  </td>
                                );
                              case 2:
                                return (
                                  <td key={2} style={{ padding: "12px 14px", fontSize: "13px", ...getFreezeStyle(2, false, rowBg) }}>
                                    <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                                      <span style={{ fontWeight: 600, color: "#334155" }}>
                                        {row.category_name || "—"}
                                      </span>
                                      <div style={{ display: "flex", alignItems: "center", gap: "4px", fontSize: "11.5px", color: "#64748b" }}>
                                        <span>{row.brand_name || "Yinglima"}</span>
                                        {row.uom_code && <span>• ({row.uom_code})</span>}
                                      </div>
                                    </div>
                                  </td>
                                );
                              case 3:
                                return (
                                  <td key={3} style={{ padding: "12px 14px", ...getFreezeStyle(3, false, rowBg) }}>
                                    {row.has_price || row.best_price != null ? (
                                      isEditingBestPrice ? (
                                        <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                          <span style={{ fontSize: "13px", fontWeight: 700, color: "#16a34a" }}>
                                            {row.best_currency === "USD" ? "$" : row.best_currency === "EUR" ? "€" : row.best_currency === "INR" ? "₹" : "¥"}
                                          </span>
                                          <input
                                            type="number"
                                            step="0.01"
                                            value={editPriceInput}
                                            onChange={(e) => setEditPriceInput(e.target.value)}
                                            autoFocus
                                            onKeyDown={(e) => {
                                              if (e.key === "Enter") saveInlinePrice(row.primary_link_id!, row.product_id);
                                              if (e.key === "Escape") cancelInlineEdit();
                                            }}
                                            disabled={isSavingBestPrice}
                                            style={{
                                              width: "80px",
                                              padding: "4px 6px",
                                              fontSize: "13px",
                                              fontWeight: 700,
                                              borderRadius: "4px",
                                              border: "1px solid #16a34a",
                                            }}
                                          />
                                          <button
                                            type="button"
                                            onClick={() => saveInlinePrice(row.primary_link_id!, row.product_id)}
                                            disabled={isSavingBestPrice}
                                            style={{
                                              background: "#16a34a",
                                              color: "#fff",
                                              border: "none",
                                              borderRadius: "4px",
                                              padding: "3px 6px",
                                              cursor: "pointer",
                                              fontSize: "11px",
                                            }}
                                            title="Save price (Enter)"
                                          >
                                            ✓
                                          </button>
                                          <button
                                            type="button"
                                            onClick={cancelInlineEdit}
                                            style={{
                                              background: "#e2e8f0",
                                              color: "#334155",
                                              border: "none",
                                              borderRadius: "4px",
                                              padding: "3px 6px",
                                              cursor: "pointer",
                                              fontSize: "11px",
                                            }}
                                            title="Cancel (Esc)"
                                          >
                                            ✕
                                          </button>
                                        </div>
                                      ) : (
                                        <div
                                          onClick={() => {
                                            if (row.primary_link_id) {
                                              if (hasPermission("product_price.update")) startInlineEdit(row.primary_link_id, row.best_price);
                                            } else {
                                              if (hasPermission("product_price.create")) openAssignModal(row);
                                            }
                                          }}
                                          style={{
                                            display: "inline-flex",
                                            flexDirection: "column",
                                            alignItems: "flex-start",
                                            padding: "4px 8px",
                                            background: "#dcfce7",
                                            border: "1px solid #86efac",
                                            borderRadius: "6px",
                                            color: "#15803d",
                                            fontWeight: 700,
                                            fontSize: "13.5px",
                                            cursor: hasPermission("product_price.update") ? "pointer" : "default",
                                          }}
                                          title={hasPermission("product_price.update") ? "Click to inline-edit best price" : "Best Price"}
                                        >
                                          <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                                            <span>{formatCurrency(row.best_price, row.best_currency || "CNY")}</span>
                                            {hasPermission("product_price.update") && <span style={{ fontSize: "11px", opacity: 0.7 }}>✏️</span>}
                                          </div>
                                          {getConvertedEstimate(row.best_price, row.best_currency || "CNY") && (
                                            <span style={{ fontSize: "10.5px", color: "#166534", fontWeight: 500, marginTop: "1px" }}>
                                              {getConvertedEstimate(row.best_price, row.best_currency || "CNY")}
                                            </span>
                                          )}
                                        </div>
                                      )
                                    ) : hasPermission("product_price.create") ? (
                                      <button
                                        type="button"
                                        onClick={() => openAssignModal(row)}
                                        style={{
                                          padding: "4px 8px",
                                          background: "#fffbeb",
                                          border: "1px dashed #f59e0b",
                                          borderRadius: "6px",
                                          color: "#b45309",
                                          fontSize: "12px",
                                          fontWeight: 600,
                                          cursor: "pointer",
                                        }}
                                      >
                                        + Add Price
                                      </button>
                                    ) : (
                                      <span style={{ color: "#94a3b8", fontSize: "12px" }}>—</span>
                                    )}
                                  </td>
                                );
                              case 4:
                                return (
                                  <td key={4} style={{ padding: "12px 14px", fontSize: "13px", ...getFreezeStyle(4, false, rowBg) }}>
                                    {row.primary_supplier_name ? (
                                      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                                        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                          <span style={{ fontWeight: 600, color: "#1e293b" }}>
                                            {row.primary_supplier_name}
                                          </span>
                                          {row.is_preferred && (
                                            <span
                                              style={{
                                                fontSize: "10.5px",
                                                background: "#fef3c7",
                                                color: "#b45309",
                                                border: "1px solid #fde68a",
                                                padding: "1px 6px",
                                                borderRadius: "4px",
                                                fontWeight: 700,
                                              }}
                                              title="Manually Chosen Preferred Supplier"
                                            >
                                              ⭐ Preferred
                                            </span>
                                          )}
                                        </div>
                                        <div>
                                          <button
                                            type="button"
                                            onClick={() => toggleRowExpansion(row.product_id, row.supplier_count)}
                                            onMouseEnter={() => prefetchProductSuppliers(row.product_id, row.supplier_count)}
                                            style={{
                                              background: isExpanded ? "#2563eb" : "#f1f5f9",
                                              color: isExpanded ? "#ffffff" : "#2563eb",
                                              border: "1px solid",
                                              borderColor: isExpanded ? "#2563eb" : "#cbd5e1",
                                              borderRadius: "12px",
                                              padding: "2px 8px",
                                              fontSize: "11.5px",
                                              fontWeight: 600,
                                              cursor: "pointer",
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "4px",
                                            }}
                                          >
                                            <span>
                                              {row.supplier_count} {row.supplier_count === 1 ? "Supplier" : "Suppliers"}
                                            </span>
                                            <span>{isExpanded ? "▲" : "▼"}</span>
                                          </button>
                                        </div>
                                      </div>
                                    ) : (
                                      <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                        <span style={{ color: "#94a3b8" }}>—</span>
                                        {hasPermission("product_price.create") && (
                                          <button
                                            type="button"
                                            onClick={() => openAssignModal(row)}
                                            onMouseEnter={() => prefetchProductSuppliers(row.product_id, row.supplier_count)}
                                            className="btn btn-tiny btn-outline"
                                            style={{ fontSize: "11px", padding: "2px 6px" }}
                                          >
                                            + Assign
                                          </button>
                                        )}
                                      </div>
                                    )}
                                  </td>
                                );
                              case 5:
                                return (
                                  <td key={5} style={{ padding: "12px 14px", textAlign: "center", ...getFreezeStyle(5, false, rowBg) }}>
                                    <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "6px" }}>
                                      {hasPermission("product_price.create") && (
                                        <button
                                          type="button"
                                          onClick={() => openAssignModal(row)}
                                          onMouseEnter={() => prefetchProductSuppliers(row.product_id, row.supplier_count)}
                                          className="btn btn-small btn-secondary"
                                          style={{ fontSize: "12px", padding: "4px 8px" }}
                                          title="Add another supplier quote for this product"
                                        >
                                          + Quote
                                        </button>
                                      )}
                                      {hasPermission("product_price.trade_history") && (
                                        <button
                                          type="button"
                                          onClick={() => openHistoryDrawer(row)}
                                          className="btn btn-small"
                                          style={{
                                            fontSize: "12px",
                                            padding: "4px 8px",
                                            background: "#eff6ff",
                                            color: "#1d4ed8",
                                            border: "1px solid #bfdbfe",
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "4px",
                                          }}
                                          title="View complete Purchase and Sales History"
                                        >
                                          📜 History
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => toggleRowExpansion(row.product_id, row.supplier_count)}
                                        onMouseEnter={() => prefetchProductSuppliers(row.product_id, row.supplier_count)}
                                        className="btn btn-small"
                                        style={{
                                          fontSize: "12px",
                                          padding: "4px 8px",
                                          background: isExpanded ? "#e2e8f0" : "#ffffff",
                                        }}
                                        title="Toggle supplier quotes comparison table"
                                      >
                                        {isExpanded ? "Close ▴" : "Compare ▾"}
                                      </button>
                                    </div>
                                  </td>
                                );
                              default:
                                return null;
                            }
                          })}
                        </tr>

                        {/* Option 1 Accordion Sub-Table */}
                        {isExpanded && (
                          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                            <td colSpan={6} style={{ padding: "16px 20px" }}>
                              <div
                                style={{
                                  background: "#ffffff",
                                  borderRadius: "8px",
                                  border: "1px solid #cbd5e1",
                                  padding: "16px",
                                  boxShadow: "0 2px 4px rgba(0,0,0,0.04)",
                                }}
                              >
                                <div
                                  style={{
                                    display: "flex",
                                    justifyContent: "space-between",
                                    alignItems: "center",
                                    marginBottom: "12px",
                                    borderBottom: "1px solid #e2e8f0",
                                    paddingBottom: "8px",
                                  }}
                                >
                                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                    <span style={{ fontSize: "15px" }}>🏭</span>
                                    <strong style={{ fontSize: "14px", color: "#1e293b" }}>
                                      Supplier Quotations &amp; Comparison ({quotes.length} Quotes)
                                    </strong>
                                  </div>
                                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                    {hasPermission("product_price.trade_history") && (
                                      <button
                                        type="button"
                                        className="btn btn-tiny btn-outline"
                                        onClick={() => openHistoryDrawer(row)}
                                        style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}
                                        title="Open complete Purchase & Sales trade history"
                                      >
                                        📜 Full Trade History
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="btn btn-tiny btn-secondary"
                                      onClick={() => loadProductSuppliers(row.product_id)}
                                    >
                                      🔄 Refresh Quotes
                                    </button>
                                  </div>
                                </div>

                                {isLoadingQuotes ? (
                                  <div style={{ padding: "12px 4px" }}>
                                    <InlineListSkeleton count={3} compact />
                                  </div>
                                ) : quotes.length === 0 ? (
                                  <div style={{ padding: "16px", textAlign: "center", color: "#64748b" }}>
                                    No suppliers quoted this product yet. Add the first quote below.
                                  </div>
                                ) : (
                                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px", marginBottom: "16px" }}>
                                    <thead>
                                      <tr style={{ background: "#f1f5f9", textAlign: "left", color: "#475569" }}>
                                        <th style={{ padding: "8px 10px" }}>Supplier Name</th>
                                        <th style={{ padding: "8px 10px" }}>Location</th>
                                        <th style={{ padding: "8px 10px" }}>Quoted Price</th>
                                        <th style={{ padding: "8px 10px" }}>Currency</th>
                                        <th style={{ padding: "8px 10px" }}>MOQ</th>
                                        <th style={{ padding: "8px 10px" }}>Notes / Terms</th>
                                        <th style={{ padding: "8px 10px" }}>Updated</th>
                                        <th style={{ padding: "8px 10px", textAlign: "center" }}>Actions</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {quotes.map((q) => {
                                        const validUsdQuotes = quotes
                                          .filter((item) => item.unit_price != null && !isNaN(Number(item.unit_price)))
                                          .map((item) => toUsd(Number(item.unit_price), item.currency));
                                        const lowestUsd = validUsdQuotes.length > 0 ? Math.min(...validUsdQuotes) : 999999999;
                                        const isSubEditing = editingLinkId === q.link_id;
                                        const isSubSaving = savingLinkId === q.link_id;
                                        const qUsd = toUsd(q.unit_price, q.currency);
                                        const isLowest = q.unit_price != null && Math.abs(qUsd - lowestUsd) < 0.0001;

                                        return (
                                          <tr
                                            key={q.link_id}
                                            style={{
                                              borderBottom: "1px solid #f1f5f9",
                                              background: q.is_preferred ? "#fefce8" : isLowest ? "#f0fdf4" : "#ffffff",
                                            }}
                                          >
                                            {/* Supplier Name */}
                                            <td style={{ padding: "8px 10px", fontWeight: 600 }}>
                                              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                                <span>{q.supplier_name}</span>
                                                {q.is_preferred ? (
                                                  <span
                                                    style={{
                                                      fontSize: "10px",
                                                      background: "#fef3c7",
                                                      color: "#b45309",
                                                      border: "1px solid #fde68a",
                                                      padding: "1px 6px",
                                                      borderRadius: "10px",
                                                      fontWeight: 700,
                                                      display: "inline-flex",
                                                      alignItems: "center",
                                                      gap: "3px",
                                                    }}
                                                    title="Manually Selected Preferred Supplier"
                                                  >
                                                    ⭐ PREFERRED
                                                  </span>
                                                ) : isLowest ? (
                                                  <span
                                                    style={{
                                                      fontSize: "10px",
                                                      background: "#16a34a",
                                                      color: "#fff",
                                                      padding: "1px 5px",
                                                      borderRadius: "10px",
                                                      fontWeight: 700,
                                                    }}
                                                    title="Lowest Quote"
                                                  >
                                                    LOWEST
                                                  </span>
                                                ) : null}
                                              </div>
                                              <div style={{ fontSize: "11px", color: "#64748b", fontWeight: 400 }}>
                                                {q.contact_calling_number && `📞 ${q.contact_calling_number}`}
                                                {q.contact_wechat_number && ` • 💬 WeChat: ${q.contact_wechat_number}`}
                                              </div>
                                            </td>

                                            {/* Location */}
                                            <td style={{ padding: "8px 10px", color: "#64748b" }}>
                                              {[q.city_name, q.state_name, q.country_name].filter(Boolean).join(", ") || "—"}
                                            </td>

                                            {/* Unit Price (Inline Editable) */}
                                            <td style={{ padding: "8px 10px" }}>
                                              {hasPermission("product_price.update") && isSubEditing ? (
                                                <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                                  <input
                                                    type="number"
                                                    min="0"
                                                    step="0.01"
                                                    value={editPriceInput}
                                                    onKeyDown={(e) => {
                                                      if (e.key === "-" || e.key === "e") {
                                                        e.preventDefault();
                                                      }
                                                      if (e.key === "Enter") saveInlinePrice(q.link_id, row.product_id);
                                                      if (e.key === "Escape") cancelInlineEdit();
                                                    }}
                                                    onChange={(e) => {
                                                      const clean = e.target.value.replace(/[^0-9.]/g, "");
                                                      setEditPriceInput(clean);
                                                    }}
                                                    autoFocus
                                                    disabled={isSubSaving}
                                                    style={{
                                                      width: "75px",
                                                      padding: "3px 6px",
                                                      fontSize: "12px",
                                                      borderRadius: "4px",
                                                      border: "1px solid #16a34a",
                                                    }}
                                                  />
                                                  <button
                                                    type="button"
                                                    onClick={() => saveInlinePrice(q.link_id, row.product_id)}
                                                    disabled={isSubSaving}
                                                    style={{
                                                      background: "#16a34a",
                                                      color: "#fff",
                                                      border: "none",
                                                      borderRadius: "4px",
                                                      padding: "2px 6px",
                                                      cursor: "pointer",
                                                      fontSize: "11px",
                                                    }}
                                                  >
                                                    ✓
                                                  </button>
                                                  <button
                                                    type="button"
                                                    onClick={cancelInlineEdit}
                                                    style={{
                                                      background: "#e2e8f0",
                                                      color: "#334155",
                                                      border: "none",
                                                      borderRadius: "4px",
                                                      padding: "2px 6px",
                                                      cursor: "pointer",
                                                      fontSize: "11px",
                                                    }}
                                                  >
                                                    ✕
                                                  </button>
                                                </div>
                                              ) : hasPermission("product_price.update") ? (
                                                <div
                                                  onClick={() => startInlineEdit(q.link_id, q.unit_price)}
                                                  style={{
                                                    cursor: "pointer",
                                                    display: "inline-flex",
                                                    flexDirection: "column",
                                                    borderBottom: "1px dashed #94a3b8",
                                                  }}
                                                  title="Click to inline-edit this quote"
                                                >
                                                  <span style={{ fontWeight: 700, color: isLowest ? "#15803d" : "#0f172a" }}>
                                                    {formatCurrency(q.unit_price, q.currency)} ✏️
                                                  </span>
                                                  {getConvertedEstimate(q.unit_price, q.currency) && (
                                                    <span style={{ fontSize: "11px", color: isLowest ? "#16a34a" : "#64748b", fontWeight: 500 }}>
                                                      {getConvertedEstimate(q.unit_price, q.currency)}
                                                    </span>
                                                  )}
                                                </div>
                                              ) : (
                                                <div style={{ display: "inline-flex", flexDirection: "column" }}>
                                                  <span style={{ fontWeight: 700, color: isLowest ? "#15803d" : "#0f172a" }}>
                                                    {formatCurrency(q.unit_price, q.currency)}
                                                  </span>
                                                  {getConvertedEstimate(q.unit_price, q.currency) && (
                                                    <span style={{ fontSize: "11px", color: isLowest ? "#16a34a" : "#64748b", fontWeight: 500 }}>
                                                      {getConvertedEstimate(q.unit_price, q.currency)}
                                                    </span>
                                                  )}
                                                </div>
                                              )}
                                            </td>

                                            {/* Currency */}
                                            <td style={{ padding: "8px 10px", fontWeight: 600, color: "#475569" }}>
                                              {q.currency || "CNY"}
                                            </td>

                                            {/* MOQ */}
                                            <td style={{ padding: "8px 10px", color: "#475569" }}>
                                              {q.moq != null ? `${q.moq} pcs` : "—"}
                                            </td>

                                            {/* Notes */}
                                            <td style={{ padding: "8px 10px", color: "#64748b", maxWidth: "160px" }}>
                                              {q.notes || "—"}
                                            </td>

                                            {/* Date */}
                                            <td style={{ padding: "8px 10px", color: "#64748b", fontSize: "11.5px" }}>
                                              {q.updated_at ? new Date(q.updated_at).toLocaleDateString() : "—"}
                                            </td>

                                            {/* Actions */}
                                            <td style={{ padding: "8px 10px", textAlign: "center" }}>
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", justifyContent: "center" }}>
                                                {hasPermission("product_price.update") && (
                                                  q.is_preferred ? (
                                                    <button
                                                      type="button"
                                                      onClick={() => handleSetPreferredSupplier(row.product_id, null)}
                                                      style={{
                                                        background: "#fef3c7",
                                                        color: "#92400e",
                                                        border: "1px solid #fcd34d",
                                                        borderRadius: "4px",
                                                        padding: "3px 8px",
                                                        fontSize: "11px",
                                                        fontWeight: 600,
                                                        cursor: "pointer",
                                                        display: "inline-flex",
                                                        alignItems: "center",
                                                        gap: "3px",
                                                      }}
                                                      title="Click to remove preferred status from this supplier"
                                                    >
                                                      ⭐ Preferred (Unset)
                                                    </button>
                                                  ) : (
                                                    <button
                                                      type="button"
                                                      onClick={() => handleSetPreferredSupplier(row.product_id, q.supplier_id, q.supplier_name)}
                                                      style={{
                                                        background: "#ffffff",
                                                        color: "#334155",
                                                        border: "1px solid #cbd5e1",
                                                        borderRadius: "4px",
                                                        padding: "3px 8px",
                                                        fontSize: "11px",
                                                        fontWeight: 600,
                                                        cursor: "pointer",
                                                        display: "inline-flex",
                                                        alignItems: "center",
                                                        gap: "3px",
                                                      }}
                                                      title="Set this supplier as preferred for this product"
                                                    >
                                                      ⭐ Set Preferred
                                                    </button>
                                                  )
                                                )}
                                                {hasPermission("product_price.delete") && (
                                                  <button
                                                    type="button"
                                                    onClick={() => handleDeleteQuote(q.link_id, row.product_id, q.supplier_name)}
                                                    style={{
                                                      background: "transparent",
                                                      border: "none",
                                                      color: "#ef4444",
                                                      cursor: "pointer",
                                                      fontSize: "13px",
                                                    }}
                                                    title="Delete this supplier quote"
                                                  >
                                                    🗑️
                                                  </button>
                                                )}
                                              </div>
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                )}

                                {/* Inline Row: Add Another Supplier Quote */}
                                {hasPermission("product_price.create") && (
                                <div
                                  style={{
                                    background: "#f1f5f9",
                                    borderRadius: "6px",
                                    padding: "10px 14px",
                                    display: "flex",
                                    alignItems: "center",
                                    gap: "10px",
                                    flexWrap: "wrap",
                                  }}
                                >
                                  <span style={{ fontSize: "12px", fontWeight: 700, color: "#334155" }}>
                                    + Add Another Supplier Quote:
                                  </span>

                                  {/* Select Supplier */}
                                  <SelectField
                                    value={subTableSupplierId[row.product_id] || ""}
                                    onChange={(val) =>
                                      setSubTableSupplierId((prev) => ({
                                        ...prev,
                                        [row.product_id]: val,
                                      }))
                                    }
                                    style={{ minWidth: "200px" }}
                                    triggerStyle={{
                                      padding: "6px 10px",
                                      borderRadius: "4px",
                                      border: "1px solid #cbd5e1",
                                      fontSize: "12.5px",
                                      background: "#fff",
                                    }}
                                  >
                                    <option value="">Select Supplier...</option>
                                    {allSuppliers.map((s) => (
                                      <option key={s.id} value={s.id}>
                                        {s.company_name}
                                      </option>
                                    ))}
                                  </SelectField>

                                  {/* Price */}
                                  <input
                                    type="number"
                                    min="0"
                                    step="0.01"
                                    placeholder="Unit Price (e.g. 120.00)"
                                    value={subTablePrice[row.product_id] || ""}
                                    onKeyDown={(e) => {
                                      if (e.key === "-" || e.key === "e") {
                                        e.preventDefault();
                                      }
                                    }}
                                    onChange={(e) => {
                                      const clean = e.target.value.replace(/[^0-9.]/g, "");
                                      setSubTablePrice((prev) => ({
                                        ...prev,
                                        [row.product_id]: clean,
                                      }));
                                    }}
                                    style={{
                                      width: "140px",
                                      padding: "6px 10px",
                                      borderRadius: "4px",
                                      border: "1px solid #cbd5e1",
                                      fontSize: "12.5px",
                                    }}
                                  />

                                  {/* Currency */}
                                  <select
                                    value={subTableCurrency[row.product_id] || "CNY"}
                                    onChange={(e) =>
                                      setSubTableCurrency((prev) => ({
                                        ...prev,
                                        [row.product_id]: e.target.value,
                                      }))
                                    }
                                    style={{
                                      padding: "6px 8px",
                                      borderRadius: "4px",
                                      border: "1px solid #cbd5e1",
                                      fontSize: "12.5px",
                                      background: "#fff",
                                    }}
                                  >
                                    <option value="CNY">CNY (¥)</option>
                                    <option value="USD">USD ($)</option>
                                    <option value="EUR">EUR (€)</option>
                                    <option value="INR">INR (₹)</option>
                                  </select>

                                  {/* MOQ */}
                                  <input
                                    type="number"
                                    min="0"
                                    placeholder="MOQ (optional)"
                                    value={subTableMoq[row.product_id] || ""}
                                    onKeyDown={(e) => {
                                      if (e.key === "-" || e.key === "e") {
                                        e.preventDefault();
                                      }
                                    }}
                                    onChange={(e) => {
                                      const clean = e.target.value.replace(/[^0-9.]/g, "");
                                      setSubTableMoq((prev) => ({
                                        ...prev,
                                        [row.product_id]: clean,
                                      }));
                                    }}
                                    style={{
                                      width: "110px",
                                      padding: "6px 10px",
                                      borderRadius: "4px",
                                      border: "1px solid #cbd5e1",
                                      fontSize: "12.5px",
                                    }}
                                  />

                                  <label
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: "6px",
                                      fontSize: "12px",
                                      fontWeight: 600,
                                      color: "#1e293b",
                                      cursor: "pointer",
                                      userSelect: "none",
                                    }}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={Boolean(subTableIsPreferred[row.product_id])}
                                      onChange={(e) =>
                                        setSubTableIsPreferred((prev) => ({
                                          ...prev,
                                          [row.product_id]: e.target.checked,
                                        }))
                                      }
                                      style={{ cursor: "pointer" }}
                                    />
                                    <span>⭐ Set as Preferred</span>
                                  </label>

                                  <button
                                    type="button"
                                    className="btn btn-primary"
                                    disabled={subTableSaving[row.product_id]}
                                    onClick={() => handleQuickAddQuote(row.product_id)}
                                    style={{ fontSize: "12px", padding: "6px 12px" }}
                                  >
                                    {subTableSaving[row.product_id] ? "Saving..." : "Save Quote"}
                                  </button>
                                </div>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          <div style={{ padding: "12px 20px" }}>
            <Pagination
              pagination={{
                current_page: page,
                total_pages: totalPages,
                total_items: totalItems,
                page_size: pageSize,
              }}
              pageSize={pageSize}
              onPageChange={(p) => setPage(p)}
              onPageSizeChange={(sz) => {
                setPageSize(sz);
                setPage(1);
              }}
            />
          </div>
        </div>

        {/* Modal: Assign / Add Supplier Quote */}
        {assignModalProduct && (() => {
          const hasExisting = (assignModalProduct.supplier_count || 0) > 0 || assignModalProduct.best_price != null;
          const productQuotes = supplierQuotes[assignModalProduct.product_id] || [];
          const matchedQuote = assignSupplierId ? productQuotes.find((q) => q.supplier_id === assignSupplierId) : undefined;

          return (
            <Modal
              open={true}
              title={hasExisting ? "+ Add New Supplier Quotation" : "Assign Supplier & Price Quote"}
              variant="center"
              cardClassName="modal-overflow-visible"
              cardStyle={{ maxWidth: "540px", width: "95%", height: "auto", maxHeight: "none", overflow: "visible" }}
              onClose={closeAssignModal}
            >
              <form
                onSubmit={handleSaveAssignModal}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "12px",
                  padding: "16px 22px",
                  height: "auto",
                  maxHeight: "none",
                  overflow: "visible",
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: "12px", padding: 0, overflow: "visible" }}>
                  {/* Product Info Banner */}
                  <div
                    style={{
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      borderRadius: "6px",
                      padding: "10px 14px",
                      display: "flex",
                      alignItems: "center",
                      gap: "10px",
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 700, color: "#1e3a8a", fontSize: "13.5px" }}>
                        {assignModalProduct.product_name_tally || assignModalProduct.product_name}
                      </div>
                      <div style={{ fontSize: "12px", color: "#3b82f6" }}>
                        Code: {assignModalProduct.product_code || "—"} • Category: {assignModalProduct.category_name || "—"}
                      </div>
                    </div>
                  </div>

                  {/* Current Lowest Benchmark Banner (if product already has quotes) */}
                  {hasExisting && (
                    <div
                      style={{
                        background: "#f0fdf4",
                        border: "1px solid #86efac",
                        borderRadius: "6px",
                        padding: "8px 14px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "10px",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                        <span style={{ fontSize: "15px" }}>🏷️</span>
                        <div>
                          <div style={{ fontSize: "10.5px", color: "#15803d", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.5px" }}>
                            Current Lowest Benchmark:
                          </div>
                          <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#166534" }}>
                            {formatCurrency(assignModalProduct.best_price, assignModalProduct.best_currency || "CNY")}
                            {assignModalProduct.primary_supplier_name && (
                              <span style={{ fontWeight: 500, fontSize: "12px", color: "#15803d", marginLeft: "6px" }}>
                                (via {assignModalProduct.primary_supplier_name})
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <div
                        style={{
                          background: "#dcfce7",
                          color: "#166534",
                          fontSize: "11.5px",
                          fontWeight: 700,
                          padding: "3px 10px",
                          borderRadius: "12px",
                          border: "1px solid #bbf7d0",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {assignModalProduct.supplier_count || 1} {(assignModalProduct.supplier_count || 1) === 1 ? "Quote on file" : "Quotes on file"}
                      </div>
                    </div>
                  )}

                  {/* Supplier Selection (Type to search dropdown) */}
                  <div style={{ display: "flex", flexDirection: "column", gap: "5px", position: "relative", zIndex: 100 }}>
                    <label style={{ fontSize: "12.5px", fontWeight: 600, color: "#334155" }}>
                      Select Supplier <span style={{ color: "#ef4444" }}>*</span>
                    </label>
                    <SearchableDropdown
                      value={assignSupplierId || null}
                      onChange={(val) => setAssignSupplierId(val || "")}
                      placeholder="Type to search supplier (e.g. Yinglima, Darsh)..."
                      fetchOptions={supplierFetcher}
                      fetchLabelForValue={supplierLabelFetcher}
                      hasError={assignSubmitting && !assignSupplierId}
                    />
                    {matchedQuote && (
                      <div style={{ fontSize: "12px", color: "#b45309", background: "#fef3c7", padding: "6px 10px", borderRadius: "4px", border: "1px solid #fde68a", marginTop: "2px" }}>
                        ℹ️ <strong>{matchedQuote.supplier_name}</strong> already has a quote on file (
                        {formatCurrency(matchedQuote.unit_price, matchedQuote.currency)}). Entering a new price will update their quotation.
                      </div>
                    )}
                    {assignSubmitting && !assignSupplierId && (
                      <span style={{ fontSize: "12px", color: "#ef4444" }}>Please select a supplier.</span>
                    )}
                  </div>

                  {/* Price & Currency */}
                  <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: "12px", position: "relative", zIndex: 10 }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                      <label style={{ fontSize: "12.5px", fontWeight: 600, color: "#334155" }}>
                        Unit Price <span style={{ color: "#ef4444" }}>*</span>
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        required
                        placeholder="e.g. 125.00"
                        value={assignUnitPrice}
                        onKeyDown={(e) => {
                          if (e.key === "-" || e.key === "e") {
                            e.preventDefault();
                          }
                        }}
                        onChange={(e) => {
                          const clean = e.target.value.replace(/[^0-9.]/g, "");
                          setAssignUnitPrice(clean);
                        }}
                        style={{
                          padding: "8px 12px",
                          borderRadius: "6px",
                          border:
                            assignSubmitting && (!assignUnitPrice || parseFloat(assignUnitPrice) < 0 || isNaN(parseFloat(assignUnitPrice)))
                              ? "1.5px solid #ef4444"
                              : "1px solid #cbd5e1",
                          fontSize: "13px",
                        }}
                      />
                      {assignSubmitting && (!assignUnitPrice || parseFloat(assignUnitPrice) < 0 || isNaN(parseFloat(assignUnitPrice))) && (
                        <span style={{ fontSize: "12px", color: "#ef4444" }}>Please enter a valid price (0 or greater).</span>
                      )}
                    </div>

                    <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                      <label style={{ fontSize: "12.5px", fontWeight: 600, color: "#334155" }}>Currency</label>
                      <select
                        value={assignCurrency}
                        onChange={(e) => setAssignCurrency(e.target.value)}
                        style={{
                          padding: "8px 12px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          fontSize: "13px",
                          background: "#fff",
                        }}
                      >
                        <option value="CNY">CNY (¥)</option>
                        <option value="USD">USD ($)</option>
                        <option value="EUR">EUR (€)</option>
                        <option value="INR">INR (₹)</option>
                      </select>
                    </div>
                  </div>

                  {/* MOQ */}
                  <div style={{ display: "flex", flexDirection: "column", gap: "5px", position: "relative", zIndex: 5 }}>
                    <label style={{ fontSize: "12.5px", fontWeight: 600, color: "#334155" }}>
                      Minimum Order Quantity (MOQ)
                    </label>
                    <input
                      type="number"
                      min="0"
                      placeholder="e.g. 50"
                      value={assignMoq}
                      onKeyDown={(e) => {
                        if (e.key === "-" || e.key === "e") {
                          e.preventDefault();
                        }
                      }}
                      onChange={(e) => {
                        const clean = e.target.value.replace(/[^0-9.]/g, "");
                        setAssignMoq(clean);
                      }}
                      style={{
                        padding: "8px 12px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        fontSize: "13px",
                      }}
                    />
                  </div>

                  {/* Notes */}
                  <div style={{ display: "flex", flexDirection: "column", gap: "5px", position: "relative", zIndex: 1 }}>
                    <label style={{ fontSize: "12.5px", fontWeight: 600, color: "#334155" }}>Notes / Remarks</label>
                    <textarea
                      rows={2}
                      placeholder="e.g. Quoted on WeChat, lead time 15 days, ex-factory."
                      value={assignNotes}
                      onChange={(e) => setAssignNotes(e.target.value)}
                      style={{
                        padding: "8px 12px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        fontSize: "13px",
                        resize: "vertical",
                      }}
                    />
                  </div>

                  {/* Preferred Supplier Toggle */}
                  <div style={{ padding: "8px 12px", background: "#fefce8", border: "1px solid #fef08a", borderRadius: "6px" }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "12.5px", fontWeight: 600, color: "#854d0e", userSelect: "none" }}>
                      <input
                        type="checkbox"
                        checked={assignIsPreferred}
                        onChange={(e) => setAssignIsPreferred(e.target.checked)}
                        style={{ width: "15px", height: "15px", cursor: "pointer" }}
                      />
                      <span>⭐ Set as Preferred Supplier for this product</span>
                    </label>
                    <div style={{ fontSize: "11px", color: "#a16207", marginLeft: "23px", marginTop: "2px", lineHeight: 1.35 }}>
                      Optional: Check this only if you want to manually designate this supplier as Preferred. By default, quotes only record pricing without changing preference.
                    </div>
                  </div>
                </div>

                {/* Actions Footer */}
                <div
                  className="form-actions modal-footer"
                  style={{
                    display: "flex",
                    justifyContent: "flex-end",
                    gap: "10px",
                    marginTop: "2px",
                    padding: "12px 0 0 0",
                    borderTop: "1px solid #e2e8f0",
                    background: "transparent",
                    overflow: "visible",
                  }}
                >
                  <button type="button" className="btn btn-secondary" onClick={closeAssignModal}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={assignSubmitting}>
                    {assignSubmitting
                      ? "Saving Quote..."
                      : matchedQuote
                      ? "Update Supplier Quote"
                      : hasExisting
                      ? "+ Add Supplier Quote"
                      : "Save Supplier Quote"}
                  </button>
                </div>
              </form>
            </Modal>
          );
        })()}



        {/* Product Detail Drawer */}
        <SideDrawer
          open={drawerLoading || Boolean(drawerProduct)}
          title={
            drawerProduct
              ? `Product Detail #${drawerProduct.product_code || drawerProduct.id.slice(0, 6)}`
              : "Product Detail"
          }
          subtitle={drawerProduct ? drawerProduct.product_name_tally || drawerProduct.product_name || "" : ""}
          onClose={closeProductDrawer}
        >
          {drawerLoading || !drawerProduct ? (
            <DetailSkeleton stripCount={4} rows={5} />
          ) : (
            <>
              {/* Product Photo */}
              {(drawerProduct.image_url || (drawerProduct.images && drawerProduct.images.length > 0)) && (
                <div
                  style={{
                    marginBottom: "20px",
                    textAlign: "center",
                    background: "#f8fafc",
                    padding: "16px",
                    borderRadius: "8px",
                    border: "1px solid #e2e8f0",
                  }}
                >
                  <img
                    src={resolveImageUrl(drawerProduct.image_url || drawerProduct.images?.[0])}
                    alt="Product Photo"
                    style={{
                      maxHeight: "220px",
                      maxWidth: "100%",
                      borderRadius: "8px",
                      objectFit: "contain",
                      boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.1)",
                    }}
                  />
                </div>
              )}

              {/* Primary Specs */}
              <DetailFieldGrid
                fields={[
                  {
                    label: "Product Name (As Per Tally)",
                    value: drawerProduct.product_name_tally || drawerProduct.product_name || "—",
                    fullWidth: true,
                  },
                  {
                    label: "Brand",
                    value: brands.items.find((b) => b.id === drawerProduct.brand_id)?.name || "—",
                  },
                  {
                    label: "Category",
                    value: categories.items.find((c) => c.id === drawerProduct.category_id)?.name || "—",
                  },
                  {
                    label: "Sub Category",
                    value: subCategories.items.find((sc) => sc.id === drawerProduct.sub_category_id)?.name || "—",
                  },
                  {
                    label: "HSN Code",
                    value: hsnCodes.items.find((h) => h.id === drawerProduct.hsn_id)?.code || "—",
                  },
                  {
                    label: "UOM",
                    value: uoms.items.find((u) => u.id === drawerProduct.uom_id)?.code || "—",
                  },
                  {
                    label: "Packaging Quantity",
                    value: drawerProduct.packaging_quantity != null ? drawerProduct.packaging_quantity : "—",
                  },
                  {
                    label: "Refund VAT %",
                    value: (
                      <span style={{ color: "#16a34a", fontWeight: 700 }}>
                        {drawerProduct.refund_vat_percent != null ? `${drawerProduct.refund_vat_percent}%` : "0%"}
                      </span>
                    ),
                  },
                ]}
              />

              {/* Dimensions & CBM */}
              <div style={{ marginTop: "16px" }}>
                <DetailFieldGrid
                  fields={[
                    {
                      label: "Dimensions (L x W x H cm)",
                      value:
                        drawerProduct.length_cm || drawerProduct.width_cm || drawerProduct.height_cm
                          ? `${drawerProduct.length_cm || 0} x ${drawerProduct.width_cm || 0} x ${drawerProduct.height_cm || 0} cm`
                          : "—",
                    },
                    {
                      label: "Packaging Unit CBM",
                      value: (
                        <span style={{ color: "var(--color-primary, #2563eb)", fontWeight: 700 }}>
                          {drawerProduct.packaging_unit_cbm != null
                            ? Number(drawerProduct.packaging_unit_cbm).toFixed(6)
                            : "—"}
                        </span>
                      ),
                    },
                    {
                      label: "Pkg Net Wt (kg)",
                      value: drawerProduct.packaging_net_weight != null ? drawerProduct.packaging_net_weight : "—",
                    },
                    {
                      label: "Pkg Gross Wt (kg)",
                      value: drawerProduct.packaging_gross_weight != null ? drawerProduct.packaging_gross_weight : "—",
                    },
                  ]}
                />
              </div>

              {/* License Warning */}
              {drawerProduct.license_certificate_required && (
                <div
                  style={{
                    marginTop: "16px",
                    padding: "12px 14px",
                    background: "#fff1f2",
                    border: "1px solid #fecdd3",
                    borderRadius: "6px",
                    color: "#9f1239",
                    fontSize: "13px",
                  }}
                >
                  <strong style={{ display: "block", marginBottom: "2px" }}>
                    ⚠️ Required License / Certificate:
                  </strong>
                  <span>{drawerProduct.license_certificate_required}</span>
                </div>
              )}

              {/* Specification description */}
              {drawerProduct.specification && (
                <div
                  style={{
                    marginTop: "16px",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "8px",
                    padding: "16px",
                  }}
                >
                  <span style={{ fontSize: "12px", fontWeight: 700, color: "#64748b", display: "block", marginBottom: "6px" }}>
                    Technical Specifications:
                  </span>
                  <p style={{ margin: 0, fontSize: "13px", color: "#0f172a", whiteSpace: "pre-wrap" }}>
                    {drawerProduct.specification}
                  </p>
                </div>
              )}

              {/* View History Button */}
              {hasPermission("product_price.trade_history") && (
                <div style={{ marginTop: "20px", display: "flex", gap: "10px" }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      openHistoryDrawer({
                        product_id: drawerProduct.id,
                        product_name: drawerProduct.product_name_tally || drawerProduct.product_name || "Product",
                        product_code: drawerProduct.product_code || null,
                      });
                    }}
                    style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
                  >
                    📜 View Trade &amp; Price History
                  </button>
                </div>
              )}
            </>
          )}
        </SideDrawer>

        {/* Full 360-Degree Trade & Price History Drawer */}
        <ProductTradeHistoryDrawer
          productId={historyProduct?.id || null}
          productName={historyProduct?.name}
          productCode={historyProduct?.code}
          open={historyDrawerOpen}
          onClose={() => setHistoryDrawerOpen(false)}
        />
      </main>
    </AppShell>
  );
}
export default ProductPricesPage;
