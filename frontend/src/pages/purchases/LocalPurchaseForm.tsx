/**
 * Local Purchase Add / Edit Form Page.
 *
 * Features:
 * - Cascading Organization & Branch dropdowns (replaces plain Warehouse)
 * - Single "Invoice Total Value with VAT" in RMB (¥) default
 * - Automated Bill Data Extraction for PDF and Excel (.xlsx, .csv)
 * - Value-Based (VB) proportional landing expense engine
 * - Product Master autocomplete search & HSN/VAT auto-inheritance
 * - Real-time reconciliation banner (compares entered invoice total vs item lines)
 * - Fully styled with ERP native design tokens & vanilla CSS (zero unstyled Tailwind dependencies)
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { AppShell } from "@/components/AppShell";
import { useAuth } from "@/lib/auth";
import { apiGet, apiPatch, apiPost, apiPostMultipart, errorMessage } from "@/lib/api";
import { useLookup } from "@/lib/lookups";
import { useToast } from "@/lib/toast";
import { SearchableDropdown } from "@/components/SearchableDropdown";
import { SelectField } from "@/components/fields";
import { ProductTradeHistoryDrawer } from "@/components/ProductTradeHistoryDrawer";
import { DetailSkeleton, InlineTextSkeleton } from "@/components/Skeleton";
import type {
  ConsignmentProductItem,
  LocalPurchaseDetail,
  LocalPurchaseItem,
  LocalPurchasePayload,
  SheetConsignmentLookup,
} from "@/types/localPurchase";
import {
  getLocalPurchaseDetailCache,
  updateLocalPurchaseInCache,
  openFreshLocalPurchaseBill,
} from "@/lib/localPurchaseCache";

// Fast in-memory cache across navigation for instant 0ms dropdown render
let cachedCompaniesList: Array<{ id: string; name: string; branches?: any[] }> | null = null;
let cachedConsignmentsLookup: SheetConsignmentLookup[] | null = null;

export function LocalPurchaseFormPage() {
  const navigate = useNavigate();
  const { hasPermission } = useAuth();
  const canViewPriceHistory = hasPermission("local_purchase.price_history") || hasPermission("product_price.view");
  const { id } = useParams<{ id: string }>();
  const isEdit = Boolean(id);
  const toast = useToast();

  // Cascading Sourcing (Organization -> Branch -> Group Label -> Consignment)
  const [consignmentsLookup, setConsignmentsLookup] = useState<SheetConsignmentLookup[]>(
    () => cachedConsignmentsLookup || []
  );
  const [companies, setCompanies] = useState<Array<{ id: string; name: string; branches?: any[] }>>(
    () => cachedCompaniesList || []
  );

  const [organizationId, setOrganizationId] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [branchId, setBranchId] = useState("");
  const [branchName, setBranchName] = useState("");
  const [groupLabel, setGroupLabel] = useState("");
  const [consignmentCode, setConsignmentCode] = useState("");
  const [planningSheetId, setPlanningSheetId] = useState("");
  const [planningColumnId, setPlanningColumnId] = useState("");

  // Form Fields
  const [supplierId, setSupplierId] = useState("");
  const [supplierName, setSupplierName] = useState("");
  const [invoiceNo, setInvoiceNo] = useState("");
  const [invoiceDate, setInvoiceDate] = useState(new Date().toISOString().slice(0, 10));
  const [currency, setCurrency] = useState("RMB");
  const currencySymbol = currency === "RMB" ? "¥" : currency === "INR" ? "₹" : "$";
  const [invoiceTotalValue, setInvoiceTotalValue] = useState<number | "">("");

  // Quick Fill & Bulk Rates Tool
  const [showQuickFillModal, setShowQuickFillModal] = useState(false);
  const [quickFillRate, setQuickFillRate] = useState<string>("");
  const [quickFillOnlyEmpty, setQuickFillOnlyEmpty] = useState(true);

  // Custom In-App Confirmation Modal for Consignment/Branch/Org switches
  const [switchModal, setSwitchModal] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    onConfirm: () => void | Promise<void>;
  } | null>(null);

  // Expenses
  const [packingForwarding, setPackingForwarding] = useState<number | "">("");
  const [transportExpense, setTransportExpense] = useState<number | "">("");
  const [offloadingExpense, setOffloadingExpense] = useState<number | "">("");
  const [otherExpense, setOtherExpense] = useState<number | "">("");

  // Remarks & Status (Confirmed / Inwarded)
  const [remarks, setRemarks] = useState("");
  const [status, setStatus] = useState<string>("Pending");
  const [showVatColumn, setShowVatColumn] = useState(true);
  const [historyProduct, setHistoryProduct] = useState<{ id: string; name: string; code?: string | null } | null>(null);


  // Inward details (visible and configurable when status === "Inwarded")






  // Validation state (Product Master visual styling)
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitAttempted, setSubmitAttempted] = useState(false);

  // Line items
  const [items, setItems] = useState<LocalPurchaseItem[]>([]);

  // Shipment Planning Auto-Fetch State
  const [planningLoading, setPlanningLoading] = useState(false);
  const [planningInfo, setPlanningInfo] = useState<{
    sheetName: string;
    count: number;
    items: LocalPurchaseItem[];
  } | null>(null);
  const lastFetchedPlanningKeyRef = useRef<string>("");

  // Bill file attachment
  const [billFile, setBillFile] = useState<File | null>(null);
  const [billFileUrl, setBillFileUrl] = useState<string | null>(null);
  const [billUploading, setBillUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleBillFileSelect = async (selectedFile: File) => {
    setBillFile(selectedFile);
    setBillUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", selectedFile);
      const uploadRes = await apiPostMultipart<{ bill_file_url?: string; url?: string }>(
        "/purchases/local/upload-bill",
        formData
      );
      const uploadedUrl = uploadRes.data?.bill_file_url || uploadRes.data?.url;
      if (uploadedUrl) {
        setBillFileUrl(uploadedUrl);
        setBillFile(null);
        if (isEdit && id) {
          try {
            const patchRes = await apiPatch<LocalPurchaseDetail>(`/purchases/local/${id}`, {
              bill_file_url: uploadedUrl,
            } as any);
            if (patchRes.data) {
              updateLocalPurchaseInCache(patchRes.data);
            }
          } catch (patchErr) {
            console.warn("Could not auto-persist bill_file_url on select:", patchErr);
          }
        }
        toast("Invoice PDF uploaded to Supabase Storage!", "success");
      } else {
        toast("Upload completed, will attach on save.", "info");
      }
    } catch (err) {
      toast(`Failed to upload bill to Supabase Storage: ${errorMessage(err)}`, "error");
    } finally {
      setBillUploading(false);
    }
  };

  // Product Search state
  const [productSearch, setProductSearch] = useState("");
  const [showSearchResults, setShowSearchResults] = useState(false);
  const searchContainerRef = useRef<HTMLDivElement | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [initialLoading, setInitialLoading] = useState(isEdit);

  // Lookups
  const supplierLookup = useLookup<{ id: string; company_name: string; supplier_type?: string; brand_description?: string }>(
    "/suppliers/lookup",
    1000
  );
  const hsnLookup = useLookup<{ id: string; code: string; purchase_vat_percent?: number }>("/masters/hsn", 500);

  // Type-ahead Supplier search & label fetchers
  const supplierFetcher = useCallback(
    async (term: string) => {
      let list = supplierLookup.items || [];
      if (!list || list.length === 0) {
        try {
          const res = await apiGet<any>("/suppliers/lookup");
          const items = Array.isArray(res.data) ? res.data : res.data?.items || [];
          list = items;
        } catch {
          list = [];
        }
      }
      const clean = term.trim().toLowerCase();
      const filtered = clean
        ? list.filter((s: { id: string; company_name: string; supplier_type?: string; brand_description?: string }) => {
            const name = (s.company_name || "").toLowerCase();
            const brand = (s.brand_description || "").toLowerCase();
            const type = (s.supplier_type || "").toLowerCase();
            return name.includes(clean) || brand.includes(clean) || type.includes(clean);
          })
        : list;
      return filtered.map((s: { id: string; company_name: string; supplier_type?: string; brand_description?: string }) => {
        const brand = s.brand_description?.trim();
        const comp = s.company_name?.trim();
        const hasBrand = Boolean(brand);
        const showComp = Boolean(hasBrand && comp && comp.toLowerCase() !== brand!.toLowerCase());
        const displayLabel = hasBrand ? (showComp ? `${brand} (${comp})` : brand!) : (comp || "");

        return {
          value: s.id,
          label: displayLabel,
          sublabel: s.supplier_type || undefined,
          renderLabel: () => (
            <span>
              {hasBrand ? (
                <>
                  <strong style={{ fontWeight: 700, color: "#0f172a" }}>{brand}</strong>
                  {showComp && <span style={{ color: "#64748b", marginLeft: "5px" }}>({comp})</span>}
                </>
              ) : (
                <span>{comp}</span>
              )}
            </span>
          ),
        };
      });
    },
    [supplierLookup.items]
  );

  const supplierLabelFetcher = useCallback(
    async (supId: string) => {
      if (!supId) return "";
      let list = supplierLookup.items || [];
      if (!list || list.length === 0) {
        try {
          const res = await apiGet<any>("/suppliers/lookup");
          const items = Array.isArray(res.data) ? res.data : res.data?.items || [];
          list = items;
        } catch {
          list = [];
        }
      }
      const match = list.find((s: { id: string; company_name: string; brand_description?: string }) => s.id === supId);
      if (!match) return supplierName || supId;
      const brand = match.brand_description?.trim();
      const comp = match.company_name?.trim();
      const hasBrand = Boolean(brand);
      const showComp = Boolean(hasBrand && comp && comp.toLowerCase() !== brand!.toLowerCase());
      return hasBrand ? (showComp ? `${brand} (${comp})` : brand!) : (comp || "");
    },
    [supplierLookup.items, supplierName]
  );

  const applyPurchaseToForm = useCallback((data: LocalPurchaseDetail) => {
    setOrganizationId(data.organization_id || "");
    setOrganizationName(data.organization_name || "");
    setBranchId(data.branch_id || "");
    setBranchName(data.branch_name || "");
    setGroupLabel(data.group_label || "");
    setConsignmentCode(data.consignment_code || "");
    setPlanningSheetId(data.planning_sheet_id || "");
    setPlanningColumnId(data.planning_column_id || "");
    setSupplierId(data.supplier_id);
    setSupplierName(data.supplier_name);
    setInvoiceNo(data.invoice_no);
    setInvoiceDate(data.invoice_date);
    setCurrency(data.currency || "RMB");
    setInvoiceTotalValue(data.invoice_total_value);
    setPackingForwarding(data.total_expenses ? (data as any).packing_forwarding || "" : "");
    setTransportExpense((data as any).transport_expense || "");
    setOffloadingExpense((data as any).offloading_expense || "");
    setOtherExpense((data as any).other_expense || "");
    setRemarks(data.remarks || "");

    setStatus((data as any).stock_movement_number ? "Inwarded" : (data.status || "Pending"));
    setBillFileUrl(data.bill_file_url || null);
    if (data.items && data.items.length > 0) {
      setItems(data.items);
    }
    if (data.planning_column_id) {
      void (async () => {
        try {
          const res = await apiGet<any>(`/purchases/local/consignments/${data.planning_column_id}/items`);
          const rawList = Array.isArray(res.data?.items)
            ? res.data.items
            : Array.isArray(res.data)
            ? res.data
            : [];
          setConsignmentRawItems(rawList);
        } catch {
          // ignore background consignment search hydration error
        }
      })();
    }
  }, []);

  // Load existing purchase for Edit mode (instant 0ms paint from cache + background revalidation)
  useEffect(() => {
    if (!isEdit || !id) return;
    const cached = getLocalPurchaseDetailCache(id);
    if (cached) {
      applyPurchaseToForm(cached);
      setInitialLoading(false);
    } else {
      setInitialLoading(true);
    }

    const loadPurchase = async () => {
      try {
        const { data } = await apiGet<LocalPurchaseDetail>(`/purchases/local/${id}`);
        if (data) {
          applyPurchaseToForm(data);
          updateLocalPurchaseInCache(data);
        }
      } catch (err) {
        if (!cached) {
          toast(errorMessage(err), "error");
        }
      } finally {
        setInitialLoading(false);
      }
    };
    loadPurchase();
  }, [id, isEdit, applyPurchaseToForm, toast]);

  // Fetch cascading sheets & consignments lookup + company master records on mount
  useEffect(() => {
    // 1. Fetch fresh organizations immediately and independently (instant ~15ms)
    apiGet<any>("/masters/company-list/lookup")
      .then((compRes) => {
        const compList = Array.isArray(compRes.data)
          ? compRes.data
          : Array.isArray(compRes.data?.items)
          ? compRes.data.items
          : [];
        cachedCompaniesList = compList;
        setCompanies(compList);
      })
      .catch((err) => {
        console.warn("Failed to load organizations lookup:", err);
      });

    // 2. Fetch fresh consignments in parallel without blocking Organization dropdown
    apiGet<SheetConsignmentLookup[]>("/purchases/local/consignments-lookup")
      .then((lookupRes) => {
        const lookupList = Array.isArray(lookupRes.data) ? lookupRes.data : [];
        cachedConsignmentsLookup = lookupList;
        setConsignmentsLookup(lookupList);
      })
      .catch((err) => {
        console.error("Failed to load consignments lookup:", err);
      });
  }, []);

  // Cascading helpers: Available Organizations
  const availableOrganizations = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of companies) {
      if (c.id && c.name) {
        map.set(c.id, c.name);
      }
    }
    for (const s of consignmentsLookup) {
      if (s.organization_id && s.organization_name) {
        map.set(s.organization_id, s.organization_name);
      }
    }
    if (organizationId && organizationName && !map.has(organizationId)) {
      map.set(organizationId, organizationName);
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [companies, consignmentsLookup, organizationId, organizationName]);

  // Cascading helpers: Available Branches for selected Organization
  const availableBranches = useMemo(() => {
    if (!organizationId) return [];
    const map = new Map<string, string>();
    const comp = companies.find((c) => c.id === organizationId);
    if (comp && Array.isArray(comp.branches)) {
      for (const b of comp.branches) {
        if (b.id) {
          const pfx = b.code_prefix ? ` (${b.code_prefix})` : "";
          map.set(b.id, `${b.name || b.id}${pfx}`);
        }
      }
    }
    for (const s of consignmentsLookup) {
      if (s.organization_id === organizationId && s.branch_id && s.branch_name) {
        map.set(s.branch_id, s.branch_name);
      }
    }
    if (branchId && branchName && !map.has(branchId)) {
      map.set(branchId, branchName);
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [companies, consignmentsLookup, organizationId, branchId, branchName]);

  // Searchable dropdown fetchers for Organization
  const organizationFetcher = useCallback(
    async (term: string) => {
      const clean = (term || "").trim().toLowerCase();
      const filtered = clean
        ? availableOrganizations.filter((o) => o.name.toLowerCase().includes(clean))
        : availableOrganizations;
      return filtered.map((o) => ({
        value: o.id,
        label: o.name,
        sublabel: "Entity",
      }));
    },
    [availableOrganizations]
  );

  const organizationLabelFetcher = useCallback(
    async (orgId: string) => {
      if (!orgId) return "";
      const match = availableOrganizations.find((o) => o.id === orgId);
      return match ? match.name : organizationName || orgId;
    },
    [availableOrganizations, organizationName]
  );

  // Searchable dropdown fetchers for Branch
  const branchFetcher = useCallback(
    async (term: string) => {
      if (!organizationId) return [];
      const clean = (term || "").trim().toLowerCase();
      const filtered = clean
        ? availableBranches.filter((b) => b.name.toLowerCase().includes(clean))
        : availableBranches;
      return filtered.map((b) => ({
        value: b.id,
        label: b.name,
        sublabel: "Branch",
      }));
    },
    [organizationId, availableBranches]
  );

  const branchLabelFetcher = useCallback(
    async (brId: string) => {
      if (!brId) return "";
      const match = availableBranches.find((b) => b.id === brId);
      return match ? match.name : branchName || brId;
    },
    [availableBranches, branchName]
  );

  // Cascading helpers: Matching Planning Sheet for selected Org & Branch
  const matchingSheet = useMemo(() => {
    if (!organizationId || !branchId) return null;
    return (
      consignmentsLookup.find(
        (s) => s.organization_id === organizationId && s.branch_id === branchId
      ) || null
    );
  }, [consignmentsLookup, organizationId, branchId]);

  // Cascading helpers: Available Consignments for selected Sheet
  const availableConsignments = useMemo(() => {
    const list = matchingSheet ? [...(matchingSheet.consignments || [])] : [];
    if (planningColumnId && consignmentCode && !list.some((c) => c.column_id === planningColumnId)) {
      list.unshift({
        column_id: planningColumnId,
        column_name: consignmentCode,
        consignment_code: consignmentCode,
        position: 0,
        planned_items_count: items.length,
      });
    }
    return list;
  }, [matchingSheet, planningColumnId, consignmentCode, items.length]);

  const [loadingConsignmentItems, setLoadingConsignmentItems] = useState(false);
  const [consignmentRawItems, setConsignmentRawItems] = useState<ConsignmentProductItem[]>([]);

  const mapConsignmentItemToLocal = (it: ConsignmentProductItem): LocalPurchaseItem => {
    const qty = it.quantity || 0;
    const rate: number | "" = it.unit_rate && Number(it.unit_rate) > 0 ? Number(it.unit_rate) : "";
    const itemTotal = typeof rate === "number" ? Number((qty * rate).toFixed(2)) : 0;
    const vat = it.vat_rate || 0;
    const vatAmt = Number(((itemTotal * vat) / 100).toFixed(2));
    return {
      product_id: it.product_id,
      product_name: it.product_name,
      product_code: it.product_code || undefined,
      hsn_code: it.hsn_code || undefined,
      quantity: it.quantity,
      unit_rate: rate,
      vat_rate: it.vat_rate,
      item_total: itemTotal,
      vat_amount: vatAmt,
      expense_per_unit: 0,
      unit_landing_rate: typeof rate === "number" ? rate : 0,
      total_landing_rate: itemTotal,
    };
  };

  const isItemForSupplier = (
    item: ConsignmentProductItem,
    targetSupId: string,
    targetSupName?: string
  ): boolean => {
    if (!targetSupId) return false;
    if (item.supplier_id && String(item.supplier_id).toLowerCase() === String(targetSupId).toLowerCase()) {
      return true;
    }
    if (item.linked_supplier_ids && item.linked_supplier_ids.some((id) => String(id).toLowerCase() === String(targetSupId).toLowerCase())) {
      return true;
    }
    if (targetSupName) {
      const cleanTarget = targetSupName.trim().toLowerCase();
      if (item.supplier_brand && (cleanTarget.includes(item.supplier_brand.toLowerCase()) || item.supplier_brand.toLowerCase().includes(cleanTarget))) {
        return true;
      }
      if (item.supplier_name && (cleanTarget.includes(item.supplier_name.toLowerCase()) || item.supplier_name.toLowerCase().includes(cleanTarget))) {
        return true;
      }
    }
    return false;
  };

  // Auto-populate line items from Shipment Planning Consignment column
  const loadConsignmentItems = async (
    colId: string,
    codeName: string,
    overrideSupId?: string,
    overrideSupName?: string
  ) => {
    if (!colId) return;
    setLoadingConsignmentItems(true);
    try {
      const res = await apiGet<ConsignmentProductItem[]>(
        `/purchases/local/consignments/${colId}/items`
      );
      const data = Array.isArray(res.data) ? res.data : [];
      setConsignmentRawItems(data);

      const targetSupId = overrideSupId !== undefined ? overrideSupId : supplierId;
      const targetSupName = overrideSupName !== undefined ? overrideSupName : supplierName;

      if (data.length === 0) {
        setItems([]);
        setPlanningInfo({ sheetName: `Consignment ${codeName}`, count: 0, items: [] });
        toast(`Consignment ${codeName} has no items with planned quantity > 0. Table cleared.`, "info");
        return;
      }

      if (targetSupId) {
        // Filter strictly to items belonging to this supplier
        const matching = data.filter((it) => isItemForSupplier(it, targetSupId, targetSupName));
        if (matching.length > 0) {
          const mapped = matching.map(mapConsignmentItemToLocal);
          setItems(mapped);
          setPlanningInfo({
            sheetName: `Consignment ${codeName}`,
            count: mapped.length,
            items: mapped,
          });
          setSubmitAttempted(false);
          setErrors((prev) => {
            const next = { ...prev };
            delete next.items;
            delete next.unit_rates;
            delete next.quantities;
            return next;
          });
          toast(
            `🚢 Auto-populated ${mapped.length} planned product(s) for ${targetSupName || "selected supplier"} from Consignment ${codeName}!`,
            "success"
          );
        } else {
          setItems([]);
          setPlanningInfo({
            sheetName: `Consignment ${codeName}`,
            count: 0,
            items: [],
          });
          toast(
            `Consignment ${codeName} has 0 planned products for ${targetSupName || "selected supplier"}. Table cleared.`,
            "info"
          );
        }
      } else {
        // No supplier selected yet: check if all items belong to a single supplier
        const withSup = data.filter((d) => d.supplier_id);
        if (withSup.length > 0) {
          const firstSupId = withSup[0].supplier_id!;
          const allSame = withSup.every((d) => d.supplier_id === firstSupId);
          if (allSame) {
            await handleSelectSupplier(firstSupId);
            return;
          }
        }
        // Consignment contains products from multiple suppliers: do not dump mixed products into a single vendor bill
        setItems([]);
        setPlanningInfo({
          sheetName: `Consignment ${codeName}`,
          count: data.length,
          items: [],
        });
        toast(
          `Consignment ${codeName} contains ${data.length} planned items across multiple suppliers. Please select a Supplier above to load their products.`,
          "info"
        );
      }
    } catch (err) {
      console.error("Failed to load consignment items:", err);
      toast(errorMessage(err), "error");
    } finally {
      setLoadingConsignmentItems(false);
    }
  };

  const handleSelectOrganization = (orgId: string) => {
    if (orgId === organizationId) return;

    const executeOrgChange = () => {
      setItems([]);
      setConsignmentRawItems([]);
      setPlanningInfo(null);
      setOrganizationId(orgId);
      const org = availableOrganizations.find((o) => o.id === orgId);
      setOrganizationName(org?.name || "");
      setBranchId("");
      setBranchName("");
      setGroupLabel("");
      setConsignmentCode("");
      setPlanningSheetId("");
      setPlanningColumnId("");

      if (errors.organization_id) {
        setErrors((prev) => {
          const next = { ...prev };
          delete next.organization_id;
          return next;
        });
      }
      setSwitchModal(null);
    };

    if (items.length > 0) {
      const org = availableOrganizations.find((o) => o.id === orgId);
      setSwitchModal({
        title: "Change Company Entity?",
        message: `Changing the organization to "${org?.name || "selected organization"}" will reset the destination branch, consignment, and the ${items.length} item(s) in this purchase.`,
        confirmLabel: "Yes, Change Organization",
        onConfirm: executeOrgChange,
      });
      return;
    }

    executeOrgChange();
  };

  const handleSelectBranch = (brId: string) => {
    if (brId === branchId) return;

    const executeBranchChange = () => {
      setItems([]);
      setConsignmentRawItems([]);
      setPlanningInfo(null);
      setBranchId(brId);
      const br = availableBranches.find((b) => b.id === brId);
      setBranchName(br?.name || "");

      const sheet = consignmentsLookup.find(
        (s) => s.organization_id === organizationId && s.branch_id === brId
      );
      if (sheet) {
        setGroupLabel(sheet.group_label || "");
        setPlanningSheetId(sheet.sheet_id);
      } else {
        setGroupLabel("");
        setPlanningSheetId("");
      }
      setConsignmentCode("");
      setPlanningColumnId("");

      if (errors.branch_id || errors.group_label) {
        setErrors((prev) => {
          const next = { ...prev };
          delete next.branch_id;
          delete next.group_label;
          return next;
        });
      }
      setSwitchModal(null);
    };

    if (items.length > 0) {
      const br = availableBranches.find((b) => b.id === brId);
      setSwitchModal({
        title: "Change Destination Branch?",
        message: `Changing the branch to "${br?.name || "selected branch"}" will reset the selected consignment and the ${items.length} item(s) in this purchase.`,
        confirmLabel: "Yes, Change Branch",
        onConfirm: executeBranchChange,
      });
      return;
    }

    executeBranchChange();
  };

  const handleSelectConsignment = async (colId: string) => {
    if (colId === planningColumnId) return;

    if (!colId) {
      if (items.length > 0) {
        setSwitchModal({
          title: "Clear Consignment?",
          message: `Clearing the consignment will remove the ${items.length} item(s) currently in the table. Do you want to proceed?`,
          confirmLabel: "Yes, Clear Consignment",
          onConfirm: () => {
            setItems([]);
            setPlanningColumnId("");
            setConsignmentCode("");
            setConsignmentRawItems([]);
            setPlanningInfo(null);
            setSwitchModal(null);
          },
        });
        return;
      }
      setPlanningColumnId("");
      setConsignmentCode("");
      setConsignmentRawItems([]);
      setPlanningInfo(null);
      return;
    }

    const found = matchingSheet?.consignments?.find((c) => c.column_id === colId);
    const code = found?.consignment_code || "";

    if (items.length > 0) {
      setSwitchModal({
        title: "Replace Consignment Items?",
        message: `Changing consignment to "${code || "selected consignment"}" will replace the ${items.length} item(s) currently in the table with items planned for ${code || "this consignment"}.`,
        confirmLabel: "Yes, Replace Items",
        onConfirm: async () => {
          setPlanningColumnId(colId);
          setConsignmentCode(code);
          if (errors.consignment_code) {
            setErrors((prev) => {
              const next = { ...prev };
              delete next.consignment_code;
              return next;
            });
          }
          await loadConsignmentItems(colId, code);
          setSwitchModal(null);
        },
      });
      return;
    }

    setPlanningColumnId(colId);
    setConsignmentCode(code);

    if (errors.consignment_code) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next.consignment_code;
        return next;
      });
    }

    await loadConsignmentItems(colId, code);
  };

  // Handle Supplier selection with error clearance and smart quote refresh
  const handleSelectSupplier = async (supId: string) => {
    setSupplierId(supId);
    const sup = supplierLookup.items?.find((s: { id: string; company_name: string; brand_description?: string }) => s.id === supId);
    const brand = sup?.brand_description?.trim();
    const comp = sup?.company_name?.trim();
    const hasBrand = Boolean(brand);
    const showComp = Boolean(hasBrand && comp && comp.toLowerCase() !== brand!.toLowerCase());
    const resolvedName = hasBrand ? (showComp ? `${brand} (${comp})` : brand!) : (comp || "");
    setSupplierName(resolvedName);
    if (errors.supplier_id) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next.supplier_id;
        return next;
      });
    }

    // IF A CONSIGNMENT IS SELECTED: Automatically load/filter products for this supplier from the consignment!
    if (planningColumnId && consignmentCode) {
      if (consignmentRawItems.length > 0) {
        const matching = consignmentRawItems.filter((it) => isItemForSupplier(it, supId, resolvedName));
        if (matching.length > 0) {
          const mapped = matching.map(mapConsignmentItemToLocal);
          setItems(mapped);
          setPlanningInfo({
            sheetName: `Consignment ${consignmentCode}`,
            count: mapped.length,
            items: mapped,
          });
          setSubmitAttempted(false);
          setErrors((prev) => {
            const next = { ...prev };
            delete next.items;
            delete next.unit_rates;
            delete next.quantities;
            return next;
          });
          toast(
            `🚢 Auto-populated ${mapped.length} planned product(s) for ${resolvedName} from Consignment ${consignmentCode}!`,
            "success"
          );
        } else {
          setItems([]);
          setPlanningInfo({
            sheetName: `Consignment ${consignmentCode}`,
            count: 0,
            items: [],
          });
          toast(
            `Consignment ${consignmentCode} has 0 planned products for ${resolvedName}. Table cleared.`,
            "info"
          );
        }
      } else {
        await loadConsignmentItems(planningColumnId, consignmentCode, supId, resolvedName);
      }
      return;
    }

    // Auto-update existing lines that have unit_rate === 0 if quotes exist for this supplier
    if (supId && items.length > 0) {
      const pendingIndices = items
        .map((it, idx) => ({ it, idx }))
        .filter(({ it }) => it.product_id && (!it.unit_rate || Number(it.unit_rate) <= 0));

      if (pendingIndices.length > 0) {
        // Fetch all quotes in parallel
        const quoteResults = await Promise.all(
          pendingIndices.map(async ({ it, idx }) => {
            try {
              const res = await apiGet<Array<{ supplier_id: string; unit_price?: number | null; moq?: number | null }>>(
                `/inventory/product-prices/${it.product_id}/suppliers`
              );
              const quotes = Array.isArray(res.data) ? res.data : [];
              const match = quotes.find((q) => q.supplier_id === supId);
              return { idx, match };
            } catch {
              return { idx, match: undefined };
            }
          })
        );

        setItems((prev) => {
          const next = [...prev];
          let changed = false;
          for (const { idx, match } of quoteResults) {
            if (match && match.unit_price != null && Number(match.unit_price) > 0 && next[idx]) {
              const current = next[idx];
              const newQty =
                (current.quantity === "" || !current.quantity || Number(current.quantity) <= 0) &&
                match.moq &&
                Number(match.moq) > 0
                  ? Number(match.moq)
                  : current.quantity;
              next[idx] = {
                ...current,
                unit_rate: Number(match.unit_price),
                quantity: newQty,
              };
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    }
  };

  // Auto-fetch planned items from Shipment Planning for selected Supplier
  useEffect(() => {
    if (isEdit) return;
    if (planningColumnId) return; // When a consignment column is active, consignment handles planned items
    if (!supplierId && !supplierName) {
      setPlanningInfo(null);
      return;
    }

    const key = `${supplierId || supplierName}`;
    if (key === lastFetchedPlanningKeyRef.current) return;
    lastFetchedPlanningKeyRef.current = key;

    const fetchPlanningItems = async () => {
      setPlanningLoading(true);
      try {
        const queryParams = new URLSearchParams({
          supplier_name: supplierName || "",
          supplier_id: supplierId || "",
        });
        const res = await apiGet<{
          items: LocalPurchaseItem[];
          sheet_name: string;
          count: number;
          message?: string;
        }>(`/purchases/local/planning-items?${queryParams.toString()}`);

        if (res.data && res.data.count > 0) {
          const plannedItems = res.data.items;
          const sheetName = res.data.sheet_name;
          const count = res.data.count;

          setPlanningInfo({ sheetName, count, items: plannedItems });
          // Only auto-fill if current items list is empty, preserving extracted bill items
          setItems((prev) => (prev.length === 0 ? plannedItems : prev));
          setSubmitAttempted(false);
          setErrors({});
          toast(`✨ Auto-populated ${count} planned product(s) for ${supplierName || "supplier"} from ${sheetName}`, "info");
        } else {
          setPlanningInfo({ sheetName: "Shipment Planning", count: 0, items: [] });
        }
      } catch (err) {
        console.error("Failed to fetch shipment planning items:", err);
        setPlanningInfo(null);
      } finally {
        setPlanningLoading(false);
      }
    };

    fetchPlanningItems();
  }, [supplierId, supplierName, isEdit, toast]);

  const handleLoadPlannedProducts = () => {
    if (!planningInfo || planningInfo.items.length === 0) return;
    setItems(planningInfo.items);
    setSubmitAttempted(false);
    setErrors({});
    toast(`Loaded ${planningInfo.count} planned items from ${planningInfo.sheetName}`, "success");
  };

  // Close search dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (searchContainerRef.current && !searchContainerRef.current.contains(event.target as Node)) {
        setShowSearchResults(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Products strictly scoped to selected Consignment and Branch (sourced from consignmentRawItems)
  const availableConsignmentProducts = useMemo<ConsignmentProductItem[]>(() => {
    if (!planningColumnId || !consignmentRawItems || consignmentRawItems.length === 0) {
      return [];
    }
    // Deduplicate by product_id if same product appears multiple times in planning
    const seen = new Set<string>();
    const uniqueList: ConsignmentProductItem[] = [];
    for (const it of consignmentRawItems) {
      if (!it.product_id) continue;
      if (!seen.has(it.product_id)) {
        seen.add(it.product_id);
        uniqueList.push(it);
      }
    }

    // Sort: if supplierId is selected, prioritize matching supplier items first
    if (supplierId) {
      return [...uniqueList].sort((a, b) => {
        const aMatch = isItemForSupplier(a, supplierId, supplierName) ? 1 : 0;
        const bMatch = isItemForSupplier(b, supplierId, supplierName) ? 1 : 0;
        return bMatch - aMatch;
      });
    }
    return uniqueList;
  }, [planningColumnId, consignmentRawItems, supplierId, supplierName]);

  // Instant client-side search across availableConsignmentProducts
  const displayedSearchResults = useMemo<ConsignmentProductItem[]>(() => {
    const q = productSearch.trim().toLowerCase();
    if (!q) {
      return availableConsignmentProducts.slice(0, 50);
    }
    return availableConsignmentProducts
      .filter((p) => {
        const name = (p.product_name || "").toLowerCase();
        const code = (p.product_code || "").toLowerCase();
        const sup = (p.supplier_name || p.supplier_brand || "").toLowerCase();
        return name.includes(q) || code.includes(q) || sup.includes(q);
      })
      .slice(0, 50);
  }, [availableConsignmentProducts, productSearch]);

  const finalSearchResults = displayedSearchResults;

  // Add Consignment Product to line items with planned quantity and blank unit rate
  const handleAddConsignmentProduct = (prod: ConsignmentProductItem | any) => {
    const pId = prod.product_id || prod.id;
    const existingIndex = items.findIndex((it) => it.product_id === pId);
    if (existingIndex !== -1) {
      toast(`"${prod.product_name}" is already in the items table (Row #${existingIndex + 1})`, "info");
      setShowSearchResults(false);
      setProductSearch("");
      return;
    }

    const resolvedHsnObj = prod.hsn_id ? hsnLookup.items?.find((h) => h.id === prod.hsn_id) : undefined;
    const resolvedHsn = prod.hsn_code || resolvedHsnObj?.code || null;
    const vatRate =
      prod.vat_rate != null
        ? Number(prod.vat_rate)
        : (prod.purchase_vat_percent != null
            ? Number(prod.purchase_vat_percent)
            : (resolvedHsnObj?.purchase_vat_percent != null
                ? Number(resolvedHsnObj.purchase_vat_percent)
                : 0));

    const plannedQty = prod.quantity && Number(prod.quantity) > 0 ? Number(prod.quantity) : "";
    const resolvedRate: number | "" = ""; // Left blank as requested for invoice entry

    const newItem: LocalPurchaseItem = {
      product_id: pId,
      product_name: prod.product_name,
      product_code: prod.product_code || undefined,
      hsn_code: resolvedHsn || undefined,
      quantity: plannedQty,
      unit_rate: resolvedRate,
      vat_rate: vatRate,
      item_total: 0,
      vat_amount: 0,
      expense_per_unit: 0,
      unit_landing_rate: 0,
      total_landing_rate: 0,
    };

    setItems((prev) => {
      // If there is currently only 1 row and it is completely blank, replace it
      if (prev.length === 1 && !prev[0].product_name && (!prev[0].unit_rate || prev[0].unit_rate === 0)) {
        return [newItem];
      }
      return [...prev, newItem];
    });

    setProductSearch("");
    setShowSearchResults(false);
    toast(`Added "${prod.product_name}" (Planned Qty: ${prod.quantity || 0})`, "success");
    if (errors.items) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next.items;
        return next;
      });
    }
  };

  // Remove Item Row
  const handleRemoveItem = (index: number) => {
    setItems((prev) => {
      const next = prev.filter((_, idx) => idx !== index);
      const invalid = next.filter((it) => !it.unit_rate || Number(it.unit_rate) <= 0);
      if (invalid.length === 0) {
        setErrors((errs) => {
          const e = { ...errs };
          delete e.unit_rates;
          delete e.discrepancy;
          return e;
        });
      }
      return next;
    });
  };

  // Item Field Change with Auto-strip leading zeros on direct typing
  const handleItemChange = (
    index: number,
    field: keyof LocalPurchaseItem,
    value: string | number | null | undefined
  ) => {
    let cleanVal = value;
    if (typeof value === "string" && (field === "unit_rate" || field === "quantity" || field === "vat_rate")) {
      // When typing over 0 (e.g. "05"), automatically strip leading zeros unless decimal (e.g. "0.5")
      if (value.length > 1 && value.startsWith("0") && !value.startsWith("0.")) {
        cleanVal = value.replace(/^0+/, "") || "0";
      }
    }
    setItems((prev) => {
      const next = [...prev];
      next[index] = {
        ...next[index],
        [field]: cleanVal,
      };

      // When unit_rate is updated, re-evaluate unit_rates error dynamically
      if (field === "unit_rate") {
        const anyInvalid = next.some((it) => !it.unit_rate || Number(it.unit_rate) <= 0);
        setErrors((errs) => {
          const e = { ...errs };
          if (!anyInvalid) {
            delete e.unit_rates;
          }
          delete e.discrepancy;
          return e;
        });
      }

      // When quantity is updated, re-evaluate quantities error dynamically
      if (field === "quantity") {
        const anyInvalidQty = next.some((it) => it.quantity === "" || it.quantity == null || Number(it.quantity) <= 0);
        setErrors((errs) => {
          const e = { ...errs };
          if (!anyInvalidQty) {
            delete e.quantities;
          }
          delete e.discrepancy;
          return e;
        });
      }

      return next;
    });
  };


  // ==========================================
  // Value-Based (VB) Landing Cost Calculations
  // ==========================================
  const calculations = useMemo(() => {
    const pack = Number(packingForwarding) || 0;
    const trans = Number(transportExpense) || 0;
    const offload = Number(offloadingExpense) || 0;
    const other = Number(otherExpense) || 0;
    const totalExpenses = pack + trans + offload + other;

    // 1. Calculate base item totals
    let itemsTotalBasic = 0;
    let itemsTotalVat = 0;
    let totalQuantity = 0;

    const baseCalculations = items.map((it) => {
      const qty = Number(it.quantity) || 0;
      const rate = Number(it.unit_rate) || 0;
      const vatRate = Number(it.vat_rate) || 0;

      const basicItemTotal = Number((qty * rate).toFixed(2));
      const vatAmount = Number(((basicItemTotal * vatRate) / 100).toFixed(2));
      const grossItemTotal = Number((basicItemTotal + vatAmount).toFixed(2));

      itemsTotalBasic += basicItemTotal;
      itemsTotalVat += vatAmount;
      totalQuantity += qty;

      return {
        ...it,
        quantity: it.quantity,
        unit_rate: it.unit_rate,
        vat_rate: it.vat_rate,
        item_total: basicItemTotal,
        vat_amount: vatAmount,
        gross_total: grossItemTotal,
      };
    });

    itemsTotalBasic = Number(itemsTotalBasic.toFixed(2));
    itemsTotalVat = Number(itemsTotalVat.toFixed(2));
    totalQuantity = Number(totalQuantity.toFixed(2));
    const itemsTotalGross = Number((itemsTotalBasic + itemsTotalVat).toFixed(2));

    // 2. Value-Based Expense Ratio
    const expenseRatio = itemsTotalBasic > 0 ? totalExpenses / itemsTotalBasic : 0;
    const loadingExpensePct = Number((expenseRatio * 100).toFixed(2));

    // 3. Distribute expenses proportionally
    let itemsTotalLanding = 0;
    const calculatedItems = baseCalculations.map((it) => {
      const rate = Number(it.unit_rate) || 0;
      const qty = Number(it.quantity) || 0;
      const expensePerUnit = Number((rate * expenseRatio).toFixed(2));
      const unitLandingRate = Number((rate + expensePerUnit).toFixed(2));
      const totalLandingRate = Number((qty * unitLandingRate).toFixed(2));

      itemsTotalLanding += totalLandingRate;

      return {
        ...it,
        expense_per_unit: expensePerUnit,
        unit_landing_rate: unitLandingRate,
        total_landing_rate: totalLandingRate,
      };
    });

    itemsTotalLanding = Number(itemsTotalLanding.toFixed(2));

    return {
      totalExpenses,
      itemsTotalBasic,
      itemsTotalVat,
      itemsTotalGross,
      loadingExpensePct,
      itemsTotalLanding,
      totalQuantity,
      calculatedItems,
    };
  }, [packingForwarding, transportExpense, offloadingExpense, otherExpense, items]);

  // Smart Reconciliation Check
  const invoiceDiff = useMemo(() => {
    if (invoiceTotalValue === "") return null;
    const invVal = Number(invoiceTotalValue);
    const diff = Number((invVal - calculations.itemsTotalGross).toFixed(2));
    return diff;
  }, [invoiceTotalValue, calculations.itemsTotalGross]);


  // Missing rates metrics & Auto-Suggested Rate for Quick Fill
  const missingRateCount = useMemo(() => {
    return items.filter((it) => !it.unit_rate || Number(it.unit_rate) <= 0).length;
  }, [items]);

  const missingQtyTotal = useMemo(() => {
    return items
      .filter((it) => !it.unit_rate || Number(it.unit_rate) <= 0)
      .reduce((sum, it) => sum + (Number(it.quantity) || 1), 0);
  }, [items]);

  const autoSuggestedRate = useMemo(() => {
    if (!invoiceTotalValue || Number(invoiceTotalValue) <= 0) return null;
    const qty = quickFillOnlyEmpty ? missingQtyTotal : (calculations.totalQuantity || items.length);
    if (qty <= 0) return null;
    return (Number(invoiceTotalValue) / qty).toFixed(2);
  }, [invoiceTotalValue, quickFillOnlyEmpty, missingQtyTotal, calculations.totalQuantity, items.length]);

  // Scroll & Highlight first invalid item row
  const scrollToFirstInvalidItem = () => {
    const firstInvalidIdx = items.findIndex((it) => !it.unit_rate || Number(it.unit_rate) <= 0);
    if (firstInvalidIdx !== -1) {
      const el = document.getElementById(`unit-rate-input-${firstInvalidIdx}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.focus();
        el.style.transition = "box-shadow 0.3s ease, border-color 0.3s ease";
        el.style.boxShadow = "0 0 0 4px rgba(239, 68, 68, 0.4)";
        el.style.borderColor = "#ef4444";
        setTimeout(() => {
          el.style.boxShadow = "";
          el.style.borderColor = "";
        }, 1800);
      }
    }
  };

  // Quick fill missing / all unit rates
  const handleApplyQuickFill = (overrideRate?: number) => {
    const rateNum = overrideRate !== undefined ? overrideRate : Number(quickFillRate);
    if (isNaN(rateNum) || rateNum <= 0) {
      toast("Please enter a valid Unit Rate greater than 0", "warning");
      return;
    }

    let updatedCount = 0;
    setItems((prev) =>
      prev.map((it) => {
        if (quickFillOnlyEmpty && it.unit_rate && Number(it.unit_rate) > 0) {
          return it;
        }
        updatedCount++;
        return {
          ...it,
          unit_rate: Number(rateNum.toFixed(2)),
        };
      })
    );

    setErrors((errs) => {
      const next = { ...errs };
      delete next.unit_rates;
      delete next.discrepancy;
      return next;
    });

    setShowQuickFillModal(false);
    toast(`Successfully updated unit rate for ${updatedCount} item(s) to ${currencySymbol} ${rateNum.toFixed(2)}`, "success");
  };

  // Comprehensive Form Validation (Product Master Visual Style)
  const validateForm = (): Record<string, string> => {
    const errs: Record<string, string> = {};
    if (!organizationId) {
      errs.organization_id = "Organization is required.";
    }
    if (!branchId) {
      errs.branch_id = "Branch is required.";
    }
    if (!consignmentCode.trim()) {
      errs.consignment_code = "Consignment is required.";
    }
    if (!supplierId) {
      errs.supplier_id = "Supplier is required.";
    }
    if (!invoiceNo.trim()) {
      errs.invoice_no = "Invoice Number is required.";
    }
    if (!invoiceDate) {
      errs.invoice_date = "Invoice Date is required.";
    }
    if (invoiceTotalValue === "" || Number(invoiceTotalValue) <= 0) {
      errs.invoice_total_value = "Invoice Total Value must be greater than 0.";
    }
    if (items.length === 0) {
      errs.items = "At least one product item is required.";
    } else {
      const invalidItems = items
        .map((it, idx) => ({ ...it, rowNum: idx + 1 }))
        .filter((it) => !it.unit_rate || Number(it.unit_rate) <= 0);
      if (invalidItems.length > 0) {
        if (invalidItems.length === 1) {
          errs.unit_rates = `Unit Rate must be greater than 0. Missing on Row #${invalidItems[0].rowNum} (${invalidItems[0].product_name || "Custom Product"}).`;
        } else if (invalidItems.length <= 3) {
          errs.unit_rates = `Unit Rate must be greater than 0. Missing on: ${invalidItems
            .map((inv) => `#${inv.rowNum} (${inv.product_name || "Custom Product"})`)
            .join(", ")}.`;
        } else {
          const sample = invalidItems.slice(0, 3).map((inv) => `#${inv.rowNum}`).join(", ");
          errs.unit_rates = `Unit Rate must be greater than 0 for all items. Missing on ${invalidItems.length} items (e.g., Rows ${sample}, and ${invalidItems.length - 3} more).`;
        }
      }

      const invalidQtyItems = items
        .map((it, idx) => ({ ...it, rowNum: idx + 1 }))
        .filter((it) => it.quantity === "" || it.quantity == null || Number(it.quantity) <= 0);
      if (invalidQtyItems.length > 0) {
        if (invalidQtyItems.length === 1) {
          errs.quantities = `Quantity must be greater than 0. Missing on Row #${invalidQtyItems[0].rowNum} (${invalidQtyItems[0].product_name || "Custom Product"}).`;
        } else {
          errs.quantities = `Quantity must be greater than 0 for all items. Missing on ${invalidQtyItems.length} items.`;
        }
      }
    }

    // Strict Invoice Reconciliation check: Block if any mismatch
    if (invoiceTotalValue !== "") {
      const diff = Math.abs(Number(invoiceTotalValue) - calculations.itemsTotalGross);
      if (diff > 0.05) {
        errs.discrepancy = `Invoice reconciliation discrepancy of ${currencySymbol} ${diff.toFixed(
          2
        )} detected. Entered Total (${currencySymbol} ${Number(invoiceTotalValue).toFixed(
          2
        )}) does not match Line Items Total with VAT (${currencySymbol} ${calculations.itemsTotalGross.toFixed(
          2
        )}). Please balance the line items before submitting.`;
      }
    }

    return errs;
  };

  // Form Submit
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitAttempted(true);

    const validationErrors = validateForm();
    setErrors(validationErrors);

    if (Object.keys(validationErrors).length > 0) {
      window.scrollTo({ top: 0, behavior: "smooth" });
      let toastMsg = Object.values(validationErrors)[0];
      if (validationErrors.unit_rates) {
        const invalidCount = items.filter((it) => !it.unit_rate || Number(it.unit_rate) <= 0).length;
        toastMsg = `Unit Rate (> 0) is required for ${invalidCount} item${invalidCount > 1 ? "s" : ""}. Please check highlighted rows below.`;
      } else if (validationErrors.quantities) {
        const invalidQtyCount = items.filter((it) => it.quantity === "" || it.quantity == null || Number(it.quantity) <= 0).length;
        toastMsg = `Quantity (> 0) is required for ${invalidQtyCount} item${invalidQtyCount > 1 ? "s" : ""}. Please enter your required quantities.`;
      } else if (toastMsg.length > 120) {
        toastMsg = toastMsg.substring(0, 117) + "...";
      }
      toast(toastMsg, "warning");
      return;
    }

    setSubmitting(true);
    try {
      let finalBillUrl = billFileUrl;
      if (billFile) {
        const formData = new FormData();
        formData.append("file", billFile);
        const uploadRes = await apiPostMultipart<{ bill_file_url?: string; url?: string }>(
          "/purchases/local/upload-bill",
          formData
        );
        const uploadedUrl = uploadRes.data?.bill_file_url || uploadRes.data?.url;
        if (!uploadedUrl) {
          throw new Error("Failed to upload bill document to Supabase Storage.");
        }
        finalBillUrl = uploadedUrl;
        setBillFileUrl(finalBillUrl);
        setBillFile(null);
      }

      const payload: LocalPurchasePayload = {
        organization_id: organizationId || null,
        organization_name: organizationName || null,
        branch_id: branchId || null,
        branch_name: branchName || null,
        group_label: groupLabel || null,
        consignment_code: consignmentCode || null,
        planning_sheet_id: planningSheetId || null,
        planning_column_id: planningColumnId || null,
        supplier_id: supplierId,
        supplier_name: supplierName,
        invoice_no: invoiceNo.trim(),
        invoice_date: invoiceDate,
        currency: currency,
        invoice_total_value: Number(invoiceTotalValue),
        bill_file_url: finalBillUrl || null,
        packing_forwarding: Number(packingForwarding) || 0,
        transport_expense: Number(transportExpense) || 0,
        offloading_expense: Number(offloadingExpense) || 0,
        other_expense: Number(otherExpense) || 0,
        remarks: remarks.trim() || null,
        status: status,
        items: calculations.calculatedItems.map((it) => ({
          id: it.id,
          product_id: it.product_id,
          product_name: it.product_name,
          product_code: it.product_code,
          hsn_code: it.hsn_code,
          quantity: Number(it.quantity) || 0,
          unit_rate: Number(it.unit_rate) || 0,
          vat_rate: Number(it.vat_rate) || 0,
        })),
      };

      const _savedPurchaseId: string = id || "";
      void _savedPurchaseId;
      let savedDetail: LocalPurchaseDetail | null = null;
      if (isEdit && id) {
        const patchRes = await apiPatch<LocalPurchaseDetail>(`/purchases/local/${id}`, payload);

        savedDetail = patchRes.data || null;
      } else {
        const createRes = await apiPost<LocalPurchaseDetail>("/purchases/local", payload);

        savedDetail = createRes.data || null;
      }

      // If status is Inwarded, automatically execute warehouse stock inward
      /* Status & warehouse inward moved to 3-dot action menu on list page
        try {
          const inwardPayload = {
            movement_date: inwardDate || invoiceDate,
            warehouse_location: inwardWarehouse.trim() || "Main Godown",
            vehicle_no: inwardVehicleNo.trim() || null,
            transporter_name: inwardTransporter.trim() || null,
            remarks: inwardRemarks.trim() || `Auto-inwarded on purchase save (${invoiceNo})`,
            items: calculations.calculatedItems.map((it) => {
              const expected = Number(it.quantity) || 0;
              return {
                product_id: it.product_id || null,
                product_name: it.product_name,
                product_code: it.product_code || null,
                expected_quantity: expected,
                quantity: expected,
                damaged_quantity: 0,
                unit_rate: Number(it.unit_rate) || 0,
              };
            }),
          };

          const inwRes = await apiPost<{ stock_movement_number?: string }>(
            `/purchases/local/${savedPurchaseId}/inward`,
            inwardPayload
          );
          if (savedDetail) {
            savedDetail.status = "Inwarded";
            savedDetail.stock_movement_number = inwRes.data?.stock_movement_number;
          }
          toast(
            `Purchase saved & inwarded into warehouse (${inwRes.data?.stock_movement_number || "INW"})!`,
            "success"
          );
        } catch (inwErr: any) {
          if (String(inwErr?.message || "").includes("already been inwarded")) {
            toast(isEdit ? "Local purchase updated successfully!" : "Local purchase created successfully!", "success");
          } else {
            toast(`Purchase saved, but warehouse inward receipt failed: ${errorMessage(inwErr)}`, "error");
          }
        }
      } else {
        toast(isEdit ? "Local purchase updated successfully!" : "Local purchase created successfully!", "success");
      }

      */
      toast(isEdit ? "Local purchase updated successfully!" : "Local purchase created successfully!", "success");
      // CRITICAL: Immediately update in-memory cache so navigating back to list
      // and clicking the blue link shows the freshly updated data at 0ms!
      if (savedDetail) {
        updateLocalPurchaseInCache(savedDetail);
      }

      navigate("/purchase/local");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setSubmitting(false);
    }
  };

  if (initialLoading) {
    return (
      <AppShell activeKey="local-purchases">
        <main className="page" style={{ width: "100%", padding: "24px", boxSizing: "border-box" }}>
          <DetailSkeleton stripCount={4} rows={6} />
          <ProductTradeHistoryDrawer
          productId={historyProduct?.id || null}
          productName={historyProduct?.name}
          productCode={historyProduct?.code}
          open={Boolean(historyProduct?.id)}
          onClose={() => setHistoryProduct(null)}
        />
      </main>
      </AppShell>
    );
  }

  return (
    <AppShell activeKey="local-purchases">
      <main className="page" style={{ width: "100%", padding: "16px 24px", boxSizing: "border-box" }}>
        <form onSubmit={handleSubmit} noValidate>
          {/* Header & Back Navigation */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px" }}>
            <div>
              <h1 className="page-title">
                {isEdit ? `Edit Local Purchase: ${invoiceNo || "Invoice"}` : "New Local Purchase Order"}
              </h1>
            </div>
            <Link
              to="/purchase/local"
              className="btn btn-secondary"
              style={{
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                padding: "8px 16px",
                borderRadius: "6px",
                fontWeight: 600,
                fontSize: "13px",
                color: "#475569",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                textDecoration: "none",
              }}
            >
              ← BACK TO LIST
            </Link>
          </div>

          {/* Top Validation Error Banner (Product Master visual styling) */}
          {submitAttempted && Object.keys(errors).length > 0 && (
            <div
              style={{
                background: "#fef2f2",
                border: "1.5px solid #ef4444",
                borderRadius: "8px",
                padding: "14px 18px",
                marginBottom: "16px",
                color: "#991b1b",
                boxShadow: "0 2px 6px rgba(239, 68, 68, 0.12)",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "10px",
                  marginBottom: "8px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "8px", fontWeight: 700, fontSize: "14px" }}>
                  <span>⚠️</span> Please fix the required field errors before saving:
                </div>
                {errors.unit_rates && (
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <button
                      type="button"
                      onClick={scrollToFirstInvalidItem}
                      style={{
                        background: "#ffffff",
                        border: "1px solid #f87171",
                        color: "#b91c1c",
                        padding: "4px 10px",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                      }}
                    >
                      <span>🎯</span> Jump to Row
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowQuickFillModal(true)}
                      style={{
                        background: "#dc2626",
                        border: "none",
                        color: "#ffffff",
                        padding: "4px 12px",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: 700,
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                        boxShadow: "0 1px 3px rgba(0,0,0,0.1)",
                      }}
                    >
                      <span>⚡</span> Quick Fill Rates
                    </button>
                  </div>
                )}
              </div>
              <ul style={{ margin: "4px 0 0 20px", padding: 0, fontSize: "12.5px", lineHeight: "1.6" }}>
                {Object.entries(errors).map(([key, msg]) => (
                  <li key={key}>{msg}</li>
                ))}
              </ul>
            </div>
          )}

          {/* CARD 1: Procurement & Billing Essentials */}
          <div
            className="card"
            style={{
              background: "#ffffff",
              padding: "24px",
              borderRadius: "10px",
              border: "1px solid #cbd5e1",
              marginBottom: "16px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
              overflow: "visible",
            }}
          >
            <div style={{ fontSize: "14px", fontWeight: 700, color: "#0f172a", marginBottom: "16px", borderBottom: "1px solid #e2e8f0", paddingBottom: "8px", display: "flex", alignItems: "center", gap: "8px" }}>
              <span style={{ color: "#0061f2" }}>📄</span> Procurement & Invoice Essentials
            </div>

            {/* ROW 1: Cascading Sourcing (Organization -> Branch -> Consignment) */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
                gap: "16px",
                marginBottom: "16px",
                paddingBottom: "16px",
                borderBottom: "1px dashed #e2e8f0",
                overflow: "visible",
              }}
            >
              {/* 1. Organization */}
              <div style={{ position: "relative", zIndex: 60 }}>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px", display: "block" }}>
                  Organization <span style={{ color: "#ef4444" }}>*</span>
                </label>
                <SearchableDropdown
                  value={organizationId || null}
                  onChange={(val) => handleSelectOrganization(val || "")}
                  placeholder="Type to search organization..."
                  fetchOptions={organizationFetcher}
                  fetchLabelForValue={organizationLabelFetcher}
                  hasError={Boolean(errors.organization_id)}
                  inputStyle={{
                    border: errors.organization_id ? "1.5px solid #ef4444" : "1.5px solid #94a3b8",
                    boxShadow: errors.organization_id ? "0 0 0 3px rgba(239, 68, 68, 0.15)" : undefined,
                    borderRadius: "6px",
                    padding: "8px 12px",
                    fontSize: "13px",
                    background: errors.organization_id ? "#fff5f5" : "#ffffff",
                    fontWeight: 500,
                  }}
                />
                {errors.organization_id ? (
                  <div style={{ color: "#dc2626", fontSize: "11.5px", fontWeight: 600, marginTop: "4px", display: "flex", alignItems: "center", gap: "4px" }}>
                    <span>▲</span> {errors.organization_id}
                  </div>
                ) : (
                  <span style={{ fontSize: "11px", color: "#94a3b8", marginTop: "4px", display: "block" }}>
                    Company entity
                  </span>
                )}
              </div>

              {/* 2. Branch */}
              <div style={{ position: "relative", zIndex: 55 }}>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px", display: "block" }}>
                  Branch <span style={{ color: "#ef4444" }}>*</span>
                </label>
                <SearchableDropdown
                  value={branchId || null}
                  onChange={(val) => handleSelectBranch(val || "")}
                  placeholder={!organizationId ? "Select Organization first" : availableBranches.length === 0 ? "No branches available" : "Type to search branch..."}
                  fetchOptions={branchFetcher}
                  fetchLabelForValue={branchLabelFetcher}
                  disabled={!organizationId || availableBranches.length === 0}
                  hasError={Boolean(errors.branch_id)}
                  inputStyle={{
                    border: errors.branch_id ? "1.5px solid #ef4444" : "1.5px solid #94a3b8",
                    boxShadow: errors.branch_id ? "0 0 0 3px rgba(239, 68, 68, 0.15)" : undefined,
                    borderRadius: "6px",
                    padding: "8px 12px",
                    fontSize: "13px",
                    background: !organizationId ? "#f8fafc" : errors.branch_id ? "#fff5f5" : "#ffffff",
                    fontWeight: 500,
                  }}
                />
                {errors.branch_id ? (
                  <div style={{ color: "#dc2626", fontSize: "11.5px", fontWeight: 600, marginTop: "4px", display: "flex", alignItems: "center", gap: "4px" }}>
                    <span>▲</span> {errors.branch_id}
                  </div>
                ) : (
                  <span style={{ fontSize: "11px", color: "#94a3b8", marginTop: "4px", display: "block" }}>
                    Target destination branch
                  </span>
                )}
              </div>

              {/* 3. Consignment */}
              <div style={{ position: "relative", zIndex: 50 }}>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px", display: "block" }}>
                  Consignment <span style={{ color: "#ef4444" }}>*</span>
                  {loadingConsignmentItems && (
                    <span style={{ marginLeft: "6px", verticalAlign: "middle", display: "inline-flex" }}>
                      <InlineTextSkeleton width={68} height={11} />
                    </span>
                  )}
                </label>
                <SelectField
                  value={planningColumnId}
                  onChange={(val) => handleSelectConsignment(val)}
                  disabled={!branchId || !matchingSheet || availableConsignments.length === 0}
                  required
                  hasError={Boolean(errors.consignment_code)}
                  triggerStyle={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    border: errors.consignment_code ? "1.5px solid #ef4444" : "1.5px solid #94a3b8",
                    boxShadow: errors.consignment_code ? "0 0 0 3px rgba(239, 68, 68, 0.15)" : undefined,
                    background: (!branchId || !matchingSheet) ? "#f8fafc" : errors.consignment_code ? "#fff5f5" : "#ffffff",
                    fontSize: "13px",
                    color: (!branchId || !matchingSheet) ? "#94a3b8" : "#0f172a",
                    fontWeight: 600,
                    boxSizing: "border-box",
                  }}
                >
                  <option value="">
                    {!branchId
                      ? "Select Branch first"
                      : !matchingSheet
                      ? "No planning sheet found"
                      : availableConsignments.length === 0
                      ? "No consignments found"
                      : "Select Consignment..."}
                  </option>
                  {availableConsignments.map((c) => (
                    <option key={c.column_id} value={c.column_id}>
                      {c.consignment_code} ({c.planned_items_count} planned items)
                    </option>
                  ))}
                </SelectField>
                {errors.consignment_code ? (
                  <div style={{ color: "#dc2626", fontSize: "11.5px", fontWeight: 600, marginTop: "4px", display: "flex", alignItems: "center", gap: "4px" }}>
                    <span>▲</span> {errors.consignment_code}
                  </div>
                ) : (
                  <span style={{ fontSize: "11px", color: "#0284c7", fontWeight: 600, marginTop: "4px", display: "block" }}>
                    🚢 Auto-loads planned products into table
                  </span>
                )}
              </div>
            </div>

            {/* ROW 2: Supplier (Prominent Width & High Border), Invoice No, Invoice Date */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(280px, 1.6fr) minmax(180px, 1fr) minmax(160px, 1fr)",
                gap: "16px",
                marginBottom: "16px",
                alignItems: "flex-start",
                overflow: "visible",
              }}
            >
              {/* 1. Supplier */}
              <div style={{ position: "relative", zIndex: 50 }}>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px", display: "block" }}>
                  Supplier <span style={{ color: "#ef4444" }}>*</span>
                </label>
                <SearchableDropdown
                  value={supplierId || null}
                  onChange={(val) => handleSelectSupplier(val || "")}
                  placeholder="Type to search supplier brand or name..."
                  fetchOptions={supplierFetcher}
                  fetchLabelForValue={supplierLabelFetcher}
                  hasError={Boolean(errors.supplier_id)}
                  inputStyle={{
                    border: errors.supplier_id ? "1.5px solid #ef4444" : "1.5px solid #94a3b8",
                    boxShadow: errors.supplier_id ? "0 0 0 3px rgba(239, 68, 68, 0.15)" : undefined,
                    borderRadius: "6px",
                    padding: "8px 12px",
                    fontSize: "13px",
                    background: errors.supplier_id ? "#fff5f5" : "#ffffff",
                    fontWeight: 500,
                  }}
                />
                {errors.supplier_id ? (
                  <div style={{ color: "#dc2626", fontSize: "11.5px", fontWeight: 600, marginTop: "4px", display: "flex", alignItems: "center", gap: "4px" }}>
                    <span>▲</span> {errors.supplier_id}
                  </div>
                ) : (
                  <span style={{ fontSize: "11px", color: "#94a3b8", marginTop: "4px", display: "block" }}>
                    Brand in <strong>bold</strong>, company in (parentheses)
                  </span>
                )}
              </div>

              {/* 2. Invoice No */}
              <div>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px", display: "block" }}>
                  Invoice No <span style={{ color: "#ef4444" }}>*</span>
                </label>
                <input
                  type="text"
                  placeholder="e.g. INV-2026/089"
                  value={invoiceNo}
                  onChange={(e) => {
                    setInvoiceNo(e.target.value);
                    if (e.target.value.trim() && errors.invoice_no) {
                      setErrors((prev) => {
                        const next = { ...prev };
                        delete next.invoice_no;
                        return next;
                      });
                    }
                  }}
                  required
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    borderRadius: "6px",
                    border: errors.invoice_no ? "1.5px solid #ef4444" : "1.5px solid #94a3b8",
                    boxShadow: errors.invoice_no ? "0 0 0 3px rgba(239, 68, 68, 0.15)" : undefined,
                    background: errors.invoice_no ? "#fff5f5" : "#ffffff",
                    fontSize: "13px",
                    boxSizing: "border-box",
                  }}
                />
                {errors.invoice_no && (
                  <div style={{ color: "#dc2626", fontSize: "11.5px", fontWeight: 600, marginTop: "4px", display: "flex", alignItems: "center", gap: "4px" }}>
                    <span>▲</span> {errors.invoice_no}
                  </div>
                )}
              </div>

              {/* 3. Invoice Date */}
              <div>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px", display: "block" }}>
                  Invoice Date <span style={{ color: "#ef4444" }}>*</span>
                </label>
                <input
                  type="date"
                  value={invoiceDate}
                  onChange={(e) => {
                    setInvoiceDate(e.target.value);
                    if (e.target.value && errors.invoice_date) {
                      setErrors((prev) => {
                        const next = { ...prev };
                        delete next.invoice_date;
                        return next;
                      });
                    }
                  }}
                  required
                  style={{
                    width: "100%",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: errors.invoice_date ? "1.5px solid #ef4444" : "1.5px solid #94a3b8",
                    boxShadow: errors.invoice_date ? "0 0 0 3px rgba(239, 68, 68, 0.15)" : undefined,
                    background: errors.invoice_date ? "#fff5f5" : "#ffffff",
                    fontSize: "13px",
                    boxSizing: "border-box",
                  }}
                />
                {errors.invoice_date && (
                  <div style={{ color: "#dc2626", fontSize: "11.5px", fontWeight: 600, marginTop: "4px", display: "flex", alignItems: "center", gap: "4px" }}>
                    <span>▲</span> {errors.invoice_date}
                  </div>
                )}
              </div>
            </div>

            {/* ROW 3: Currency, Status, Invoice Total Value with VAT, Bill Document Attachment */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(130px, 0.8fr) minmax(200px, 1.2fr) minmax(240px, 1.5fr)",
                gap: "16px",
                paddingTop: "14px",
                borderTop: "1px dashed #e2e8f0",
                alignItems: "flex-start",
              }}
            >
              {/* 1. Currency */}
              <div>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px", display: "block" }}>
                  Currency
                </label>
                <select
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    borderRadius: "6px",
                    border: "1.5px solid #94a3b8",
                    background: "#ffffff",
                    fontSize: "13px",
                    fontWeight: 600,
                    boxSizing: "border-box",
                    cursor: "pointer",
                  }}
                >
                  <option value="RMB">RMB (¥)</option>
                  <option value="INR">INR (₹)</option>
                  <option value="USD">USD ($)</option>
                </select>
                <span style={{ fontSize: "11px", color: "#94a3b8", marginTop: "4px", display: "block" }}>
                  Billing currency
                </span>
              </div>

              {/* Status field moved to list 3-dot action menu
              <div>
              <div>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px", display: "block" }}>
                  Status <span style={{ color: "#ef4444" }}>*</span>
                </label>
                <select
                  value={status}
                  onChange={(e) => setStatus(e.target.value as "Confirmed" | "Inwarded")}
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    borderRadius: "6px",
                    border: status === "Inwarded" ? "1.5px solid #16a34a" : "1.5px solid #2563eb",
                    background: status === "Inwarded" ? "#f0fdf4" : "#eff6ff",
                    color: status === "Inwarded" ? "#166534" : "#1e40af",
                    fontSize: "13px",
                    fontWeight: 700,
                    boxSizing: "border-box",
                    cursor: "pointer",
                  }}
                >
                  <option value="Confirmed">● Confirmed</option>
                  <option value="Inwarded">● Inwarded (Stock In)</option>
                </select>
                <span style={{ fontSize: "11px", color: status === "Inwarded" ? "#15803d" : "#64748b", marginTop: "4px", display: "block", fontWeight: 500 }}>
                  {status === "Inwarded" ? "📦 Inward details active" : "Default order status"}
                </span>
              </div>

              </div>
              */}
              {/* 2. Invoice Total Value with VAT */}
              <div>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#0f172a", marginBottom: "6px", display: "block" }}>
                  Invoice Total ({currencySymbol}) <span style={{ color: "#ef4444" }}>*</span>
                </label>
                <div style={{ position: "relative" }}>
                  <span style={{ position: "absolute", left: "10px", top: "50%", transform: "translateY(-50%)", fontWeight: 700, color: "#64748b", fontSize: "13px" }}>
                    {currencySymbol}
                  </span>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="0.00"
                    value={invoiceTotalValue}
                    onChange={(e) => {
                      let v = e.target.value;
                      if (v.length > 1 && v.startsWith("0") && !v.startsWith("0.")) {
                        v = v.replace(/^0+/, "") || "0";
                      }
                      setInvoiceTotalValue(v === "" ? "" : Number(v));
                      if (Number(v) > 0 && errors.invoice_total_value) {
                        setErrors((prev) => {
                          const next = { ...prev };
                          delete next.invoice_total_value;
                          return next;
                        });
                      }
                    }}
                    onFocus={(e) => e.currentTarget.select()}
                    onWheel={(e) => e.currentTarget.blur()}
                    required
                    style={{
                      width: "100%",
                      padding: "8px 10px 8px 24px",
                      borderRadius: "6px",
                      border: errors.invoice_total_value ? "2px solid #ef4444" : "1.5px solid #94a3b8",
                      boxShadow: errors.invoice_total_value ? "0 0 0 3px rgba(239, 68, 68, 0.15)" : undefined,
                      background: errors.invoice_total_value ? "#fff5f5" : "#ffffff",
                      fontSize: "13.5px",
                      fontWeight: 700,
                      color: "#0f172a",
                      boxSizing: "border-box",
                    }}
                  />
                </div>
                {errors.invoice_total_value ? (
                  <div style={{ color: "#dc2626", fontSize: "11.5px", fontWeight: 600, marginTop: "4px", display: "flex", alignItems: "center", gap: "4px" }}>
                    <span>▲</span> {errors.invoice_total_value}
                  </div>
                ) : (
                  <span style={{ fontSize: "11px", color: "#64748b", marginTop: "4px", display: "block" }}>
                    Gross total incl. VAT
                  </span>
                )}
              </div>

              {/* 3. Bill Document File */}
              <div>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px", display: "block" }}>
                  Bill Document File <span style={{ fontWeight: 400, color: "#64748b" }}>(PDF, Image, Excel - Optional)</span>
                </label>
                <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                  <div style={{ position: "relative", flex: 1, minWidth: "180px" }}>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".pdf,.xlsx,.xls,.csv,.png,.jpg,.jpeg,.webp"
                      disabled={billUploading}
                      onChange={(e) => {
                        if (e.target.files && e.target.files[0]) {
                          void handleBillFileSelect(e.target.files[0]);
                        }
                      }}
                      style={{
                        width: "100%",
                        padding: "6px 10px",
                        fontSize: "12px",
                        border: billFileUrl ? "1.5px solid #10b981" : "1.5px solid #94a3b8",
                        borderRadius: "6px",
                        background: billFileUrl ? "#f0fdf4" : "#f8fafc",
                        boxSizing: "border-box",
                      }}
                    />
                    {billFile && (
                      <button
                        type="button"
                        onClick={() => {
                          setBillFile(null);
                          if (fileInputRef.current) fileInputRef.current.value = "";
                        }}
                        style={{
                          position: "absolute",
                          right: "6px",
                          top: "50%",
                          transform: "translateY(-50%)",
                          background: "none",
                          border: "none",
                          color: "#ef4444",
                          cursor: "pointer",
                          fontWeight: 700,
                          padding: "2px 4px",
                        }}
                        title="Clear selected file"
                      >
                        ✕
                      </button>
                    )}
                  </div>

                  {billUploading && (
                    <span
                      style={{
                        fontSize: "12px",
                        fontWeight: 600,
                        color: "#0284c7",
                        background: "#e0f2fe",
                        padding: "6px 10px",
                        borderRadius: "6px",
                        whiteSpace: "nowrap",
                      }}
                    >
                      ⏳ Uploading to Supabase...
                    </span>
                  )}

                  {billFileUrl && !billUploading && (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                      <button
                        type="button"
                        onClick={() => {
                          if (isEdit && id) {
                            void openFreshLocalPurchaseBill(id, billFileUrl);
                          } else {
                            window.open(billFileUrl, "_blank", "noopener,noreferrer");
                          }
                        }}
                        style={{
                          background: "#ecfdf5",
                          color: "#059669",
                          border: "1.5px solid #6ee7b7",
                          padding: "7px 12px",
                          borderRadius: "6px",
                          fontWeight: 700,
                          fontSize: "12px",
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                          whiteSpace: "nowrap",
                          boxSizing: "border-box",
                        }}
                        title="Open / Download Invoice PDF from Supabase Storage"
                      >
                        📄 View / Download Bill
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setBillFileUrl(null);
                          setBillFile(null);
                          if (fileInputRef.current) fileInputRef.current.value = "";
                        }}
                        style={{
                          background: "#fef2f2",
                          color: "#dc2626",
                          border: "1px solid #fecaca",
                          borderRadius: "6px",
                          padding: "6px 8px",
                          fontSize: "11px",
                          fontWeight: 700,
                          cursor: "pointer",
                        }}
                        title="Remove attached bill"
                      >
                        ✕
                      </button>
                    </div>
                  )}
                </div>
                {billFileUrl ? (
                  <span style={{ fontSize: "11px", color: "#059669", fontWeight: 600, marginTop: "4px", display: "block" }}>
                    ✓ Attached in Supabase Storage:{" "}
                    {decodeURIComponent((billFileUrl.split("?")[0] || "").split("/").pop() || "invoice.pdf").replace(/^[a-f0-9]{12,32}_/i, "")}
                  </span>
                ) : (
                  <span style={{ fontSize: "11px", color: "#64748b", marginTop: "4px", display: "block" }}>
                    Optional bill attachment stored in Supabase Storage
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* INWARD STOCK DETAILS CARD (Moved to 3-dot menu on list page)
          {status === "Inwarded" && (
          {status === "Inwarded" && (
            <div
              className="card"
              style={{
                background: "#f0fdf4",
                border: "1.5px solid #86efac",
                borderRadius: "10px",
                padding: "18px 22px",
                marginBottom: "16px",
                boxShadow: "0 2px 5px rgba(22, 101, 52, 0.08)",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: "14px",
                  borderBottom: "1px dashed #bbf7d0",
                  paddingBottom: "10px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <span style={{ fontSize: "20px" }}>📦</span>
                  <div>
                    <h4 style={{ margin: 0, fontSize: "14px", fontWeight: 700, color: "#166534" }}>
                      Warehouse Inward Stock Receipt
                    </h4>
                    <p style={{ margin: 0, fontSize: "12px", color: "#15803d" }}>
                      Goods will be automatically credited to warehouse stock ledger upon saving.
                    </p>
                  </div>
                </div>
                {existingSlipNumber && (
                  <span
                    style={{
                      background: "#dcfce7",
                      color: "#166534",
                      border: "1px solid #86efac",
                      fontSize: "11.5px",
                      fontWeight: 700,
                      padding: "3px 10px",
                      borderRadius: "12px",
                    }}
                  >
                    ✓ Linked Voucher: {existingSlipNumber}
                  </span>
                )}
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
                  gap: "14px",
                }}
              >
                <div>
                  <label
                    style={{
                      fontSize: "12px",
                      fontWeight: 700,
                      color: "#166534",
                      marginBottom: "4px",
                      display: "block",
                    }}
                  >
                    Receiving Warehouse <span style={{ color: "#ef4444" }}>*</span>
                  </label>
                  <input
                    type="text"
                    value={inwardWarehouse}
                    onChange={(e) => setInwardWarehouse(e.target.value)}
                    placeholder="e.g. Main Godown, Bay 3"
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #86efac",
                      fontSize: "13px",
                      background: "#ffffff",
                      boxSizing: "border-box",
                      fontWeight: 500,
                    }}
                  />
                </div>

                <div>
                  <label
                    style={{
                      fontSize: "12px",
                      fontWeight: 700,
                      color: "#166534",
                      marginBottom: "4px",
                      display: "block",
                    }}
                  >
                    Movement / Inward Date <span style={{ color: "#ef4444" }}>*</span>
                  </label>
                  <input
                    type="date"
                    value={inwardDate}
                    onChange={(e) => setInwardDate(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "6px 10px",
                      borderRadius: "6px",
                      border: "1px solid #86efac",
                      fontSize: "13px",
                      background: "#ffffff",
                      boxSizing: "border-box",
                    }}
                  />
                </div>

                <div>
                  <label
                    style={{
                      fontSize: "12px",
                      fontWeight: 700,
                      color: "#166534",
                      marginBottom: "4px",
                      display: "block",
                    }}
                  >
                    Transporter Name
                  </label>
                  <input
                    type="text"
                    value={inwardTransporter}
                    onChange={(e) => setInwardTransporter(e.target.value)}
                    placeholder="e.g. SF Express / Vendor Fleet"
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #86efac",
                      fontSize: "13px",
                      background: "#ffffff",
                      boxSizing: "border-box",
                    }}
                  />
                </div>

                <div>
                  <label
                    style={{
                      fontSize: "12px",
                      fontWeight: 700,
                      color: "#166534",
                      marginBottom: "4px",
                      display: "block",
                    }}
                  >
                    Vehicle Registration No
                  </label>
                  <input
                    type="text"
                    value={inwardVehicleNo}
                    onChange={(e) => setInwardVehicleNo(e.target.value)}
                    placeholder="e.g. 浙B-88888"
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #86efac",
                      fontSize: "13px",
                      background: "#ffffff",
                      boxSizing: "border-box",
                    }}
                  />
                </div>

                <div>
                  <label
                    style={{
                      fontSize: "12px",
                      fontWeight: 700,
                      color: "#166534",
                      marginBottom: "4px",
                      display: "block",
                    }}
                  >
                    Inward Delivery Remarks
                  </label>
                  <input
                    type="text"
                    value={inwardRemarks}
                    onChange={(e) => setInwardRemarks(e.target.value)}
                    placeholder="e.g. Received in good order at Godown"
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #86efac",
                      fontSize: "13px",
                      background: "#ffffff",
                      boxSizing: "border-box",
                    }}
                  />
                </div>
              </div>
            </div>
          )}

          */}
          {/* CARD 2: Value-Based (VB) Landing Expense Engine */}
          <div
            className="card"
            style={{
              background: "#ffffff",
              padding: "20px 24px",
              borderRadius: "10px",
              border: "1px solid #cbd5e1",
              marginBottom: "16px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px", borderBottom: "1px solid #e2e8f0", paddingBottom: "8px" }}>
              <div style={{ fontSize: "14px", fontWeight: 700, color: "#0f172a", display: "flex", alignItems: "center", gap: "8px" }}>
                <span style={{ color: "#0061f2" }}>⚓</span> EXPENSES (Value-Based Landing Cost Engine)
              </div>
              <div style={{ fontSize: "12px", color: "#64748b" }}>
                Expenses are allocated proportionally based on basic line item values
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "14px", alignItems: "flex-end" }}>
              {/* Packing */}
              <div>
                <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px", display: "block" }}>
                  Packing & Forwarding ({currencySymbol})
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="0.00"
                  value={packingForwarding}
                  onChange={(e) => {
                    let v = e.target.value;
                    if (v.length > 1 && v.startsWith("0") && !v.startsWith("0.")) {
                      v = v.replace(/^0+/, "") || "0";
                    }
                    setPackingForwarding(v === "" ? "" : Number(v));
                  }}
                  onFocus={(e) => e.currentTarget.select()}
                  onWheel={(e) => e.currentTarget.blur()}
                  style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", boxSizing: "border-box" }}
                />
              </div>

              {/* Transport */}
              <div>
                <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px", display: "block" }}>
                  Transport / Freight ({currencySymbol})
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="0.00"
                  value={transportExpense}
                  onChange={(e) => {
                    let v = e.target.value;
                    if (v.length > 1 && v.startsWith("0") && !v.startsWith("0.")) {
                      v = v.replace(/^0+/, "") || "0";
                    }
                    setTransportExpense(v === "" ? "" : Number(v));
                  }}
                  onFocus={(e) => e.currentTarget.select()}
                  onWheel={(e) => e.currentTarget.blur()}
                  style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", boxSizing: "border-box" }}
                />
              </div>

              {/* Offloading */}
              <div>
                <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px", display: "block" }}>
                  Offloading Charges ({currencySymbol})
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="0.00"
                  value={offloadingExpense}
                  onChange={(e) => {
                    let v = e.target.value;
                    if (v.length > 1 && v.startsWith("0") && !v.startsWith("0.")) {
                      v = v.replace(/^0+/, "") || "0";
                    }
                    setOffloadingExpense(v === "" ? "" : Number(v));
                  }}
                  onFocus={(e) => e.currentTarget.select()}
                  onWheel={(e) => e.currentTarget.blur()}
                  style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", boxSizing: "border-box" }}
                />
              </div>

              {/* Other */}
              <div>
                <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px", display: "block" }}>
                  Other Misc Charges ({currencySymbol})
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="0.00"
                  value={otherExpense}
                  onChange={(e) => {
                    let v = e.target.value;
                    if (v.length > 1 && v.startsWith("0") && !v.startsWith("0.")) {
                      v = v.replace(/^0+/, "") || "0";
                    }
                    setOtherExpense(v === "" ? "" : Number(v));
                  }}
                  onFocus={(e) => e.currentTarget.select()}
                  onWheel={(e) => e.currentTarget.blur()}
                  style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", boxSizing: "border-box" }}
                />
              </div>

              {/* Total Expenses Card */}
              <div style={{ background: "#f8fafc", padding: "10px 14px", borderRadius: "8px", border: "1.5px solid #cbd5e1" }}>
                <span style={{ display: "block", fontSize: "11px", fontWeight: 700, color: "#64748b", textTransform: "uppercase" }}>
                  Total All Expenses
                </span>
                <span style={{ fontSize: "16px", fontWeight: 800, color: "#0f172a" }}>
                  {currencySymbol} {calculations.totalExpenses.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </div>

              {/* % Loading Expense Card */}
              <div style={{ background: "#eff6ff", padding: "10px 14px", borderRadius: "8px", border: "1.5px solid #bfdbfe" }}>
                <span style={{ display: "block", fontSize: "11px", fontWeight: 700, color: "#1e40af", textTransform: "uppercase" }}>
                  % Loading Expense (VB)
                </span>
                <span style={{ fontSize: "16px", fontWeight: 800, color: "#1d4ed8" }}>
                  {calculations.loadingExpensePct.toFixed(2)} %
                </span>
              </div>
            </div>
          </div>

          {/* CARD 3: PRODUCT SEARCH (Strictly Scoped to Selected Branch & Consignment) */}
          <div
            className="card"
            style={{
              background: "#ffffff",
              padding: "16px 20px",
              borderRadius: "10px",
              border: "1.5px solid #cbd5e1",
              marginBottom: "16px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px", flexWrap: "wrap", gap: "6px" }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                PRODUCT SEARCH
              </div>
              <div style={{ fontSize: "12px", color: !planningColumnId ? "#e11d48" : "#0369a1", fontWeight: 600 }}>
                {!planningColumnId
                  ? "🔒 Please select Branch & Consignment in Card 1 first to search planned products"
                  : `📦 Showing planned products for Consignment "${consignmentCode}" (${availableConsignmentProducts.length} items)`}
              </div>
            </div>

            <div ref={searchContainerRef} style={{ position: "relative" }}>
              <div style={{ position: "relative" }}>
                <input
                  type="text"
                  disabled={!planningColumnId}
                  placeholder={
                    !planningColumnId
                      ? "🔒 Select Branch & Consignment in Card 1 above first to search planned container products..."
                      : `Search planned products in Consignment ${consignmentCode} (Name, Code, Supplier)...`
                  }
                  value={productSearch}
                  onFocus={() => {
                    if (planningColumnId) setShowSearchResults(true);
                  }}
                  onChange={(e) => {
                    setProductSearch(e.target.value);
                    if (planningColumnId) setShowSearchResults(true);
                  }}
                  style={{
                    width: "100%",
                    padding: "10px 38px 10px 14px",
                    borderRadius: "6px",
                    border: !planningColumnId
                      ? "1.5px dashed #cbd5e1"
                      : showSearchResults
                      ? "1.5px solid #0061f2"
                      : "1.5px solid #3b82f6",
                    fontSize: "13.5px",
                    fontWeight: 500,
                    boxSizing: "border-box",
                    outline: "none",
                    background: !planningColumnId ? "#f8fafc" : "#ffffff",
                    color: !planningColumnId ? "#94a3b8" : "#0f172a",
                    cursor: !planningColumnId ? "not-allowed" : "text",
                    boxShadow: showSearchResults && planningColumnId ? "0 0 0 3px rgba(59, 130, 246, 0.15)" : "none",
                  }}
                />
                {loadingConsignmentItems && (
                  <span style={{ position: "absolute", right: "12px", top: "50%", transform: "translateY(-50%)", fontSize: "14px" }}>
                    ⏳
                  </span>
                )}
              </div>

              {/* Autocomplete Results Dropdown Opening Strictly Below */}
              {showSearchResults && planningColumnId && (
                <div
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    top: "calc(100% + 4px)",
                    background: "#ffffff",
                    borderRadius: "8px",
                    boxShadow: "0 10px 25px rgba(0,0,0,0.18)",
                    border: "1.5px solid #cbd5e1",
                    zIndex: 1000,
                    maxHeight: "320px",
                    overflowY: "auto",
                  }}
                >
                  <div
                    style={{
                      padding: "8px 12px",
                      background: "#f8fafc",
                      borderBottom: "1px solid #e2e8f0",
                      fontSize: "11px",
                      fontWeight: 700,
                      color: "#64748b",
                      textTransform: "uppercase",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <span>
                      Planned Products in {consignmentCode} ({finalSearchResults.length} available)
                    </span>
                    {supplierName && (
                      <span style={{ color: "#059669", fontWeight: 700 }}>
                        Prioritizing: {supplierName}
                      </span>
                    )}
                  </div>

                  {finalSearchResults.length > 0 ? (
                    finalSearchResults.map((prod) => {
                      const isMatch = supplierId ? isItemForSupplier(prod, supplierId, supplierName) : false;
                      const isAlreadyAdded = items.some((it) => it.product_id === prod.product_id);
                      return (
                        <div
                          key={prod.product_id}
                          onClick={() => handleAddConsignmentProduct(prod)}
                          style={{
                            padding: "10px 14px",
                            borderBottom: "1px solid #f1f5f9",
                            cursor: "pointer",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            fontSize: "13px",
                            background: isMatch ? "#f0fdf4" : "#ffffff",
                            transition: "background 0.15s ease",
                          }}
                          onMouseEnter={(e) => (e.currentTarget.style.background = isMatch ? "#dcfce7" : "#eff6ff")}
                          onMouseLeave={(e) => (e.currentTarget.style.background = isMatch ? "#f0fdf4" : "#ffffff")}
                        >
                          <div>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                              <span style={{ fontWeight: 700, color: "#1e293b" }}>{prod.product_name}</span>
                              {prod.product_code && (
                                <span style={{ padding: "1px 6px", fontSize: "11px", fontWeight: 600, background: "#f1f5f9", color: "#475569", borderRadius: "4px", border: "1px solid #cbd5e1" }}>
                                  {prod.product_code}
                                </span>
                              )}
                              {isMatch && (
                                <span style={{ padding: "1px 6px", fontSize: "11px", fontWeight: 700, background: "#dcfce7", color: "#15803d", borderRadius: "4px", border: "1px solid #86efac" }}>
                                  ✓ Selected Supplier
                                </span>
                              )}
                              {isAlreadyAdded && (
                                <span style={{ padding: "1px 6px", fontSize: "11px", fontWeight: 600, background: "#fef3c7", color: "#92400e", borderRadius: "4px", border: "1px solid #fde68a" }}>
                                  In Table
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: "12px", color: "#64748b", marginTop: "3px", display: "flex", gap: "12px", flexWrap: "wrap" }}>
                              <span>📦 Planned Qty: <strong style={{ color: "#0f172a" }}>{prod.quantity || 0}</strong></span>
                              {(prod.supplier_name || prod.supplier_brand) && (
                                <span>🏭 Supplier: <strong>{prod.supplier_name || prod.supplier_brand}</strong></span>
                              )}
                              {prod.hsn_code && <span>HSN: {prod.hsn_code}</span>}
                            </div>
                          </div>
                          <div style={{ fontSize: "12px", color: "#64748b", whiteSpace: "nowrap", textAlign: "right" }}>
                            <div>
                              VAT: <strong>{prod.vat_rate != null ? `${prod.vat_rate}%` : "0%"}</strong>
                            </div>
                            <span style={{ fontSize: "11px", color: isAlreadyAdded ? "#92400e" : "#2563eb", fontWeight: 700 }}>
                              {isAlreadyAdded ? "Added" : "+ Add Item"}
                            </span>
                          </div>
                        </div>
                      );
                    })
                  ) : availableConsignmentProducts.length === 0 ? (
                    <div style={{ padding: "16px", color: "#64748b", fontSize: "13px", textAlign: "center" }}>
                      Consignment "{consignmentCode}" does not have any planned items with quantity &gt; 0.
                    </div>
                  ) : (
                    <div style={{ padding: "16px", color: "#64748b", fontSize: "13px", textAlign: "center" }}>
                      No planned products in Consignment "{consignmentCode}" match "<strong>{productSearch}</strong>".
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* CARD 4: PRODUCT ITEM (Inhyma ERP Style Table) */}
          <div
            className="card"
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              border: errors.items || errors.unit_rates ? "1.5px solid #ef4444" : "1.5px solid #cbd5e1",
              boxShadow: errors.items || errors.unit_rates ? "0 0 0 3px rgba(239, 68, 68, 0.12)" : "0 1px 3px rgba(0,0,0,0.05)",
              marginBottom: "16px",
              padding: 0,
              overflow: "visible",
            }}
          >
            {/* Header Bar */}
            <div style={{ padding: "14px 18px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                  PRODUCT ITEM ({items.length}) <span style={{ color: "#ef4444" }}>*</span>
                </span>
                <span style={{ fontSize: "12px", color: "#64748b" }}>
                  • Amounts in {currency} ({currencySymbol})
                </span>
                <button
                  type="button"
                  onClick={() => setShowVatColumn((prev) => !prev)}
                  style={{
                    padding: "3px 10px",
                    fontSize: "11.5px",
                    fontWeight: 700,
                    color: showVatColumn ? "#1e40af" : "#475569",
                    background: showVatColumn ? "#eff6ff" : "#ffffff",
                    border: showVatColumn ? "1px solid #93c5fd" : "1px solid #cbd5e1",
                    borderRadius: "6px",
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                  }}
                  title={showVatColumn ? "Hide VAT % column" : "Show VAT % column"}
                >
                  {showVatColumn ? "🙈 Hide VAT % Column" : "👁️ Show VAT % Column"}
                </button>
                <span>
                </span>
                {planningLoading && (
                  <InlineTextSkeleton width={130} height={14} />
                )}
              </div>

              {planningInfo && planningInfo.count > 0 && (
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <span style={{ fontSize: "12px", color: "#0369a1", background: "#f0f9ff", border: "1px solid #bae6fd", padding: "3px 10px", borderRadius: "6px", fontWeight: 600 }}>
                    📦 {planningInfo.count} planned item(s) {supplierName ? `for ${supplierName}` : ""} from <strong>{planningInfo.sheetName}</strong>
                  </span>
                  <button
                    type="button"
                    onClick={handleLoadPlannedProducts}
                    style={{
                      padding: "4px 10px",
                      fontSize: "12px",
                      fontWeight: 700,
                      color: "#ffffff",
                      background: "#0284c7",
                      border: "none",
                      borderRadius: "5px",
                      cursor: "pointer",
                    }}
                    title="Reload planned products into table"
                  >
                    Load Planned Items
                  </button>
                </div>
              )}
              {planningInfo && planningInfo.count === 0 && supplierName && (
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <span style={{ fontSize: "12px", color: "#64748b", background: "#f8fafc", border: "1px solid #e2e8f0", padding: "3px 10px", borderRadius: "6px", fontWeight: 500 }}>
                    ℹ️ 0 planned items for <strong>{supplierName}</strong> in {planningInfo.sheetName || "consignment / sheet"}
                  </span>
                </div>
              )}
              {planningColumnId && !supplierId && consignmentCode && (
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <span style={{ fontSize: "12px", color: "#b45309", background: "#fef3c7", border: "1px solid #fde68a", padding: "3px 10px", borderRadius: "6px", fontWeight: 600 }}>
                    ⚠️ Consignment <strong>{consignmentCode}</strong> selected. Please select a Supplier above to load their products.
                  </span>
                </div>
              )}
              {items.length > 0 && items.some((it) => !it.unit_rate || Number(it.unit_rate) <= 0) && (
                <button
                  type="button"
                  onClick={() => setShowQuickFillModal(true)}
                  style={{
                    padding: "4px 12px",
                    fontSize: "12px",
                    fontWeight: 700,
                    color: "#92400e",
                    background: "#fef3c7",
                    border: "1px solid #fde68a",
                    borderRadius: "6px",
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                  }}
                  title="Quickly fill missing unit rates"
                >
                  ⚡ Quick Fill Rates ({items.filter((it) => !it.unit_rate || Number(it.unit_rate) <= 0).length} missing)
                </button>
              )}
            </div>

            {/* Error alerts if items are empty or have 0 rate */}
            {errors.items && (
              <div style={{ padding: "10px 18px", background: "#fef2f2", borderBottom: "1px solid #fecaca", color: "#dc2626", fontSize: "12.5px", fontWeight: 600, display: "flex", alignItems: "center", gap: "6px" }}>
                <span>▲</span> {errors.items}
              </div>
            )}
            {errors.unit_rates && (
              <div
                style={{
                  padding: "10px 18px",
                  background: "#fef2f2",
                  borderBottom: "1px solid #fecaca",
                  color: "#dc2626",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "10px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <span>▲</span> {errors.unit_rates}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <button
                    type="button"
                    onClick={scrollToFirstInvalidItem}
                    style={{
                      background: "#ffffff",
                      border: "1px solid #f87171",
                      color: "#b91c1c",
                      padding: "4px 10px",
                      borderRadius: "6px",
                      fontSize: "11.5px",
                      fontWeight: 600,
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                    }}
                  >
                    🎯 Jump to First Missing
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowQuickFillModal(true)}
                    style={{
                      background: "#dc2626",
                      border: "none",
                      color: "#ffffff",
                      padding: "4px 12px",
                      borderRadius: "6px",
                      fontSize: "11.5px",
                      fontWeight: 700,
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                    }}
                  >
                    ⚡ Quick Fill Rates
                  </button>
                </div>
              </div>
            )}

            {errors.quantities && (
              <div style={{ padding: "10px 18px", background: "#fef2f2", borderBottom: "1px solid #fecaca", color: "#dc2626", fontSize: "12.5px", fontWeight: 600, display: "flex", alignItems: "center", gap: "6px" }}>
                <span>▲</span> {errors.quantities}
              </div>
            )}

            {/* Unregistered Products Notice Banner (Consolidated) */}
            {items.length > 0 && items.some((it) => !it.product_id) && (
              <div
                style={{
                  padding: "10px 18px",
                  background: "#fffbeb",
                  borderBottom: "1px solid #fde68a",
                  color: "#92400e",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "10px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <span style={{ fontSize: "14px" }}>⚠️</span>
                  <span>
                    <strong>
                      {items.filter((it) => !it.product_id).length === 1
                        ? "1 Product in this bill is not registered in Product Master:"
                        : `${items.filter((it) => !it.product_id).length} Products in this bill are not registered in Product Master:`}
                    </strong>{" "}
                    {items.filter((it) => !it.product_id).length === 1
                      ? `"${items.find((it) => !it.product_id)?.product_name}"`
                      : `(Rows #${items.map((it, i) => (!it.product_id ? i + 1 : null)).filter(Boolean).join(", #")})`}
                    <span style={{ color: "#78350f", fontWeight: 400, marginLeft: "6px" }}>
                      — Marked with <span style={{ padding: "1px 5px", fontSize: "11px", fontWeight: 700, background: "#fef2f2", color: "#dc2626", border: "1px solid #fecaca", borderRadius: "3px" }}>⚠️ Not in Master</span>. These will be recorded as one-time purchase items.
                    </span>
                  </span>
                </div>
              </div>
            )}

            {/* Items Table */}
            <div className="table-scroll" style={{ maxHeight: "calc(100vh - 350px)", minHeight: "220px", border: "none", borderRadius: 0, overflowX: "auto", overflowY: "visible" }}>
              <table style={{ width: "100%", minWidth: "1280px", borderCollapse: "collapse" }}>
                <thead>
                  <tr>
                    <th style={{ width: "40px", minWidth: "40px", textAlign: "center" }}>#</th>
                    <th style={{ minWidth: "250px" }}>Product Name</th>
                    <th style={{ width: "115px", minWidth: "105px", textAlign: "center" }}>HSN Code</th>
                    <th style={{ width: "125px", minWidth: "115px", textAlign: "center" }}>Qty</th>
                    <th style={{ width: "125px", minWidth: "115px", textAlign: "right" }}>Unit Rate</th>
                    {showVatColumn && <th style={{ width: "85px", minWidth: "80px", textAlign: "right" }}>VAT %</th>}
                    <th style={{ width: "135px", minWidth: "125px", textAlign: "right" }}>Item Total (Without VAT)</th>
                    <th style={{ width: "135px", minWidth: "125px", textAlign: "right" }}>Item Total (With VAT)</th>
                    <th style={{ width: "110px", minWidth: "100px", textAlign: "right", background: "#eff6ff" }}>Expense Per Unit</th>
                    <th style={{ width: "135px", minWidth: "125px", textAlign: "right", background: "#eff6ff" }}>Unit Landing Rate (VB)</th>
                    <th style={{ width: "140px", minWidth: "130px", textAlign: "right", background: "#eff6ff" }}>Total Landing Rate (VB)</th>
                    <th style={{ width: "45px", minWidth: "45px", textAlign: "center" }}></th>
                  </tr>
                </thead>
                <tbody>
                  {calculations.calculatedItems.length === 0 ? (
                    <tr>
                      <td colSpan={showVatColumn ? 12 : 11} style={{ padding: "35px 20px", textAlign: "center", color: "#64748b" }}>
                        <div style={{ fontSize: "14px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                          No items in this purchase
                        </div>
                        <div style={{ fontSize: "12.5px" }}>
                          {planningInfo && planningInfo.count === 0 && supplierName ? (
                            <span>
                              No planned products found for <strong>{supplierName}</strong> in <strong>{planningInfo.sheetName || "Shipment Planning"}</strong>. You can use the <strong>PRODUCT SEARCH</strong> bar above to add products manually.
                            </span>
                          ) : (
                            <span>
                              Use the <strong>PRODUCT SEARCH</strong> bar above to search and add products to this purchase.
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  ) : (
                    calculations.calculatedItems.map((item, idx) => (
                      <tr key={idx} id={`item-row-${idx}`}>
                        {/* Index */}
                        <td style={{ textAlign: "center", color: "#94a3b8", fontWeight: 600 }}>
                          {idx + 1}
                        </td>

                        {/* Product Name */}
                        <td>
                          {item.product_id ? (
                            <div>
                              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                {canViewPriceHistory ? (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setHistoryProduct({
                                          id: item.product_id!,
                                          name: item.product_name,
                                          code: item.product_code,
                                        })
                                      }
                                      style={{
                                        background: "none",
                                        border: "none",
                                        padding: 0,
                                        fontWeight: 700,
                                        color: "#2563eb",
                                        fontSize: "13px",
                                        cursor: "pointer",
                                        textAlign: "left",
                                        textDecoration: "underline",
                                      }}
                                      title="Click to view Local Purchase history & past purchase prices for this product"
                                    >
                                      {item.product_name}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setHistoryProduct({
                                          id: item.product_id!,
                                          name: item.product_name,
                                          code: item.product_code,
                                        })
                                      }
                                      style={{
                                        padding: "1px 6px",
                                        fontSize: "10.5px",
                                        fontWeight: 700,
                                        background: "#eff6ff",
                                        color: "#1d4ed8",
                                        borderRadius: "4px",
                                        border: "1px solid #bfdbfe",
                                        cursor: "pointer",
                                      }}
                                      title="View purchase count & historical rates"
                                    >
                                      📜 History
                                    </button>
                                  </>
                                ) : (
                                  <span style={{ fontWeight: 700, color: "#0f172a", fontSize: "13px" }}>
                                    {item.product_name}
                                  </span>
                                )}
                              </div>
                              <div style={{ display: "none" }}>
                                {item.product_name}
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginTop: "2px" }}>
                                {item.product_code && (
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      fontSize: "11px",
                                      fontWeight: 600,
                                      background: "#f1f5f9",
                                      color: "#475569",
                                      borderRadius: "4px",
                                      border: "1px solid #cbd5e1",
                                    }}
                                  >
                                    {item.product_code}
                                  </span>
                                )}
                                {item.planning_sheet_name && (
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      fontSize: "10.5px",
                                      fontWeight: 700,
                                      background: "#e0f2fe",
                                      color: "#0369a1",
                                      borderRadius: "4px",
                                      border: "1px solid #bae6fd",
                                    }}
                                    title={`Planned from ${item.planning_sheet_name}`}
                                  >
                                    📦 Planned
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : (
                            <div>
                              <input
                                type="text"
                                placeholder="Enter custom product name..."
                                value={item.product_name}
                                onChange={(e) => handleItemChange(idx, "product_name", e.target.value)}
                                required
                                style={{
                                  width: "100%",
                                  padding: "6px 8px",
                                  borderRadius: "4px",
                                  border: "1px solid #fca5a5",
                                  background: "#fffdfb",
                                  fontSize: "12.5px",
                                  fontWeight: 600,
                                  boxSizing: "border-box",
                                }}
                              />
                              <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap", marginTop: "3px" }}>
                                <span
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "3px",
                                    padding: "1px 6px",
                                    fontSize: "10.5px",
                                    fontWeight: 700,
                                    background: "#fef2f2",
                                    color: "#dc2626",
                                    borderRadius: "4px",
                                    border: "1px solid #fecaca",
                                  }}
                                  title="This product was not found in Product Master catalog and will be saved as a custom / one-time purchase item."
                                >
                                  ⚠️ Not in Master
                                </span>
                                {item.product_code && (
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      fontSize: "10.5px",
                                      fontWeight: 600,
                                      background: "#f8fafc",
                                      color: "#64748b",
                                      borderRadius: "4px",
                                      border: "1px solid #e2e8f0",
                                    }}
                                    title={`Bill Product Code: ${item.product_code}`}
                                  >
                                    Code: {item.product_code}
                                  </span>
                                )}
                                {item.planning_sheet_name && (
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      fontSize: "10.5px",
                                      fontWeight: 700,
                                      background: "#e0f2fe",
                                      color: "#0369a1",
                                      borderRadius: "4px",
                                      border: "1px solid #bae6fd",
                                    }}
                                    title={`Planned from ${item.planning_sheet_name}`}
                                  >
                                    📦 Planned
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                        </td>

                        {/* HSN */}
                        <td style={{ width: "115px", minWidth: "105px" }}>
                          <input
                            type="text"
                            value={item.hsn_code || ""}
                            onChange={(e) => handleItemChange(idx, "hsn_code", e.target.value)}
                            placeholder="HSN"
                            style={{
                              width: "100%",
                              padding: "6px 8px",
                              borderRadius: "6px",
                              border: "1.5px solid #cbd5e1",
                              fontSize: "12.5px",
                              textAlign: "center",
                              boxSizing: "border-box",
                              color: "#334155",
                            }}
                          />
                        </td>

                        {/* Qty */}
                        <td style={{ width: "125px", minWidth: "115px", textAlign: "center" }}>
                          <input
                            type="number"
                            step="any"
                            min="0.01"
                            value={item.quantity === "" ? "" : item.quantity}
                            onChange={(e) => handleItemChange(idx, "quantity", e.target.value)}
                            onFocus={(e) => e.currentTarget.select()}
                            onWheel={(e) => e.currentTarget.blur()}
                            placeholder="0"
                            required
                            style={{
                              width: "100%",
                              minWidth: "90px",
                              padding: "6px 8px",
                              borderRadius: "6px",
                              border:
                                submitAttempted && (item.quantity === "" || Number(item.quantity) <= 0)
                                  ? "1.5px solid #ef4444"
                                  : "1.5px solid #94a3b8",
                              boxShadow:
                                submitAttempted && (item.quantity === "" || Number(item.quantity) <= 0)
                                  ? "0 0 0 2px rgba(239, 68, 68, 0.15)"
                                  : undefined,
                              background:
                                submitAttempted && (item.quantity === "" || Number(item.quantity) <= 0)
                                  ? "#fff5f5"
                                  : "#ffffff",
                              fontSize: "13.5px",
                              fontWeight: 700,
                              textAlign: "center",
                              color: "#0f172a",
                              boxSizing: "border-box",
                            }}
                          />
                          {submitAttempted && (item.quantity === "" || Number(item.quantity) <= 0) && (
                            <div style={{ color: "#dc2626", fontSize: "10.5px", fontWeight: 700, marginTop: "2px", textAlign: "center" }}>
                              ▲ Qty &gt; 0 req.
                            </div>
                          )}
                        </td>

                        {/* Unit Rate */}
                        <td style={{ width: "125px", minWidth: "115px" }}>
                          <input
                            id={`unit-rate-input-${idx}`}
                            type="number"
                            step="0.01"
                            min="0.01"
                            value={item.unit_rate === "" ? "" : item.unit_rate}
                            onChange={(e) => handleItemChange(idx, "unit_rate", e.target.value)}
                            onFocus={(e) => e.currentTarget.select()}
                            onWheel={(e) => e.currentTarget.blur()}
                            placeholder="0.00"
                            required
                            style={{
                              width: "100%",
                              minWidth: "90px",
                              padding: "6px 8px",
                              borderRadius: "6px",
                              border:
                                submitAttempted && (!item.unit_rate || Number(item.unit_rate) <= 0)
                                  ? "1.5px solid #ef4444"
                                  : "1.5px solid #94a3b8",
                              boxShadow:
                                submitAttempted && (!item.unit_rate || Number(item.unit_rate) <= 0)
                                  ? "0 0 0 2px rgba(239, 68, 68, 0.15)"
                                  : undefined,
                              background:
                                submitAttempted && (!item.unit_rate || Number(item.unit_rate) <= 0)
                                  ? "#fff5f5"
                                  : "#ffffff",
                              fontSize: "13.5px",
                              fontWeight: 700,
                              textAlign: "right",
                              boxSizing: "border-box",
                            }}
                          />
                          {submitAttempted && (!item.unit_rate || Number(item.unit_rate) <= 0) && (
                            <div style={{ color: "#dc2626", fontSize: "10.5px", fontWeight: 700, marginTop: "2px", textAlign: "right" }}>
                              ▲ Rate &gt; 0 req.
                            </div>
                          )}
                        </td>

                        {/* VAT % */}
                        {showVatColumn && (
                        <td>
                          <input
                            type="number"
                            step="0.1"
                            min="0"
                            max="100"
                            value={item.vat_rate}
                            onChange={(e) => handleItemChange(idx, "vat_rate", e.target.value)}
                            onFocus={(e) => e.currentTarget.select()}
                            onWheel={(e) => e.currentTarget.blur()}
                            onBlur={(e) => {
                              if (e.target.value === "") {
                                handleItemChange(idx, "vat_rate", 0);
                              }
                            }}
                            placeholder="0"
                            style={{ width: "100%", padding: "5px 4px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "12px", textAlign: "right", boxSizing: "border-box" }}
                          />
                        </td>

                        )}
                        {/* Item Total (Without VAT) & Item Total (With VAT) */}
                        <td style={{ textAlign: "right", fontWeight: 700, color: "#0f172a" }}>
                          {currencySymbol} {item.item_total.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                        <td style={{ textAlign: "right", fontWeight: 700, color: "#0f172a" }}>
                          {currencySymbol} {item.gross_total.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          <div style={{ display: "none" }}>


                          </div>
                        </td>

                        {/* Expense per Unit */}
                        <td style={{ textAlign: "right", color: "#475569", background: "#f8fafc" }}>
                          {currencySymbol} {item.expense_per_unit.toFixed(2)}
                        </td>

                        {/* Unit Landing Rate (VB) */}
                        <td style={{ textAlign: "right", fontWeight: 700, color: "#1e40af", background: "#f8fafc" }}>
                          {currencySymbol} {item.unit_landing_rate.toFixed(2)}
                        </td>

                        {/* Total Landing Cost (VB) */}
                        <td style={{ textAlign: "right", fontWeight: 800, color: "#059669", background: "#f8fafc" }}>
                          {currencySymbol} {item.total_landing_rate.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>

                        {/* Action: Delete */}
                        <td style={{ textAlign: "center" }}>
                          <button
                            type="button"
                            onClick={() => handleRemoveItem(idx)}
                            style={{
                              background: "none",
                              border: "none",
                              color: "#ef4444",
                              cursor: "pointer",
                              fontSize: "15px",
                              padding: "4px",
                            }}
                            title="Remove row"
                          >
                            🗑️
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>

                {/* Grand Totals Footer */}
                {calculations.calculatedItems.length > 0 && (
                  <tfoot>
                    <tr style={{ background: "#f1f5f9", fontWeight: 700 }}>
                      <td colSpan={3} style={{ textAlign: "right", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                        Grand Total:
                      </td>
                      <td style={{ textAlign: "center", fontSize: "13.5px", fontWeight: 800, color: "#0f172a" }}>
                        {Number(calculations.totalQuantity).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
                      </td>
                      <td colSpan={showVatColumn ? 2 : 1}></td>
                      <td style={{ textAlign: "right", color: "#0f172a", fontSize: "13.5px" }}>
                        {currencySymbol} {calculations.itemsTotalBasic.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </td>
                      <td style={{ textAlign: "right", color: "#0f172a", fontSize: "13.5px" }}>
                        {currencySymbol} {calculations.itemsTotalGross.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </td>
                      <td style={{ textAlign: "right", color: "#475569", background: "#e0edff" }}>
                        {currencySymbol} {calculations.totalExpenses.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </td>
                      <td style={{ textAlign: "right", color: "#1e40af", background: "#e0edff", fontSize: "11px", textTransform: "uppercase" }}>
                        Total Landing:
                      </td>
                      <td style={{ textAlign: "right", color: "#059669", background: "#e0edff", fontSize: "14px", fontWeight: 800 }}>
                        {currencySymbol} {calculations.itemsTotalLanding.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </td>
                      <td></td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>

          {/* CARD 4: Smart Financial Reconciliation Banner */}
          {invoiceTotalValue !== "" && (
            <div
              style={{
                padding: "16px 20px",
                borderRadius: "10px",
                border:
                  invoiceDiff === 0 || Math.abs(invoiceDiff || 0) <= 0.05
                    ? "1.5px solid #86efac"
                    : "2px solid #ef4444",
                background:
                  invoiceDiff === 0 || Math.abs(invoiceDiff || 0) <= 0.05
                    ? "#f0fdf4"
                    : "#fef2f2",
                marginBottom: "16px",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <span style={{ fontSize: "20px" }}>
                  {invoiceDiff === 0 || Math.abs(invoiceDiff || 0) <= 0.05 ? "✅" : "⛔"}
                </span>
                <div>
                  <div
                    style={{
                      fontSize: "14px",
                      fontWeight: 700,
                      color:
                        invoiceDiff === 0 || Math.abs(invoiceDiff || 0) <= 0.05
                          ? "#15803d"
                          : "#b91c1c",
                    }}
                  >
                    {invoiceDiff === 0 || Math.abs(invoiceDiff || 0) <= 0.05
                      ? `Invoice Total Matches Line Items Perfectly (${currencySymbol} ${Number(invoiceTotalValue).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`
                      : submitAttempted
                      ? `Submission Blocked: Invoice Discrepancy of ${currencySymbol} ${Math.abs(invoiceDiff || 0).toFixed(2)} must be reconciled before saving!`
                      : `Invoice Discrepancy Detected: Entered Total ${currencySymbol} ${Number(invoiceTotalValue).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} vs Items Sum with VAT ${currencySymbol} ${calculations.itemsTotalGross.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                  </div>
                  {invoiceDiff !== 0 && Math.abs(invoiceDiff || 0) > 0.05 && (
                    <div style={{ fontSize: "12px", color: "#991b1b", marginTop: "2px" }}>
                      Difference: <strong>{currencySymbol} {Math.abs(invoiceDiff || 0).toFixed(2)}</strong> ({invoiceDiff! > 0 ? "entered invoice total is higher" : "calculated items total is higher"}. Submission is blocked until line items match the invoice total).
                      {items.some((it) => !it.unit_rate || Number(it.unit_rate) <= 0) && (
                        <div style={{ marginTop: "6px" }}>
                          <button
                            type="button"
                            onClick={() => setShowQuickFillModal(true)}
                            style={{
                              background: "#fee2e2",
                              border: "1px solid #fca5a5",
                              color: "#991b1b",
                              padding: "3px 10px",
                              borderRadius: "5px",
                              fontSize: "11.5px",
                              fontWeight: 700,
                              cursor: "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                            }}
                          >
                            ⚡ Auto-Distribute or Set Rates to Reconcile
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div style={{ textAlign: "right", fontSize: "12px", color: "#475569" }}>
                <div style={{ fontWeight: 700, textTransform: "uppercase", fontSize: "11px", color: "#64748b" }}>
                  Basic + VAT Breakdown
                </div>
                <div>
                  Basic: <strong>{currencySymbol} {calculations.itemsTotalBasic.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong> + VAT: <strong>{currencySymbol} {calculations.itemsTotalVat.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                </div>
              </div>
            </div>
          )}

          {/* CARD 5: Remarks & Notes */}
          <div
            className="card"
            style={{
              background: "#ffffff",
              padding: "18px 24px",
              borderRadius: "10px",
              border: "1px solid #cbd5e1",
              marginBottom: "16px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
            }}
          >
            <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px", display: "block" }}>
              Remarks / Factory Delivery Notes
            </label>
            <textarea
              rows={2}
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              placeholder="e.g. Supplier payment terms, delivery instructions, or factory inspection notes..."
              style={{
                width: "100%",
                padding: "8px 12px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                fontSize: "13px",
                boxSizing: "border-box",
              }}
            />
          </div>

          {/* Form Submit & Cancel Actions Bar */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: "8px" }}>
            <button
              type="button"
              onClick={() => navigate("/purchase/local")}
              style={{
                padding: "10px 20px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#475569",
                fontWeight: 600,
                fontSize: "13.5px",
                cursor: "pointer",
              }}
            >
              Cancel
            </button>

            {(isEdit ? hasPermission("local_purchase.update") : hasPermission("local_purchase.create")) && (
            <button
              type="submit"
              disabled={submitting}
              style={{
                padding: "10px 32px",
                borderRadius: "6px",
                border: "none",
                background: submitting ? "#94a3b8" : "#0061f2",
                color: "#ffffff",
                fontWeight: 700,
                fontSize: "14px",
                cursor: submitting ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                boxShadow: submitting ? "none" : "0 2px 6px rgba(0,97,242,0.3)",
              }}
            >
              {submitting ? "Saving Local Purchase..." : isEdit ? "Save Changes" : "Submit Local Purchase"}
            </button>
            )}
          </div>
        </form>

        {/* QUICK FILL UNIT RATES MODAL */}
        {showQuickFillModal && (
          <div
            style={{
              position: "fixed",
              inset: 0,
              zIndex: 100020,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "16px",
              boxSizing: "border-box",
            }}
          >
            {/* Backdrop */}
            <div
              onClick={() => setShowQuickFillModal(false)}
              style={{
                position: "absolute",
                inset: 0,
                background: "rgba(15, 23, 42, 0.55)",
                backdropFilter: "blur(3px)",
              }}
            />

            {/* Dialog Card */}
            <div
              style={{
                position: "relative",
                width: "540px",
                maxWidth: "95vw",
                background: "#ffffff",
                borderRadius: "12px",
                boxShadow: "0 20px 40px -15px rgba(0,0,0,0.3)",
                border: "1px solid #cbd5e1",
                overflow: "hidden",
                display: "flex",
                flexDirection: "column",
              }}
            >
              {/* Modal Header */}
              <div
                style={{
                  padding: "16px 20px",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  background: "#f8fafc",
                }}
              >
                <div>
                  <div style={{ fontSize: "16px", fontWeight: 700, color: "#0f172a", display: "flex", alignItems: "center", gap: "8px" }}>
                    <span>⚡</span> Quick Fill Unit Rates
                  </div>
                  <div style={{ fontSize: "12px", color: "#64748b", marginTop: "2px" }}>
                    Quickly populate unit rates for multiple items in bulk.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowQuickFillModal(false)}
                  style={{
                    background: "transparent",
                    border: "none",
                    fontSize: "18px",
                    color: "#64748b",
                    cursor: "pointer",
                    padding: "4px 8px",
                    borderRadius: "4px",
                  }}
                >
                  ✕
                </button>
              </div>

              {/* Modal Body */}
              <div style={{ padding: "20px", display: "flex", flexDirection: "column", gap: "16px" }}>
                {/* Context Status */}
                <div
                  style={{
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    padding: "10px 14px",
                    borderRadius: "8px",
                    fontSize: "12.5px",
                    color: "#334155",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <span>Items missing unit rate:</span>
                  <strong style={{ color: "#dc2626", fontSize: "13px" }}>
                    {missingRateCount} of {items.length} items
                  </strong>
                </div>

                {/* Option A: Auto-Distribution from Invoice Total if available */}
                {invoiceTotalValue !== "" && Number(invoiceTotalValue) > 0 && autoSuggestedRate && (
                  <div
                    style={{
                      background: "#f0fdf4",
                      border: "1.5px solid #86efac",
                      borderRadius: "8px",
                      padding: "14px",
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "#166534", fontSize: "13.5px", marginBottom: "4px" }}>
                      🎯 Auto-Distribute from Invoice Total
                    </div>
                    <div style={{ fontSize: "12px", color: "#15803d", marginBottom: "10px", lineHeight: "1.5" }}>
                      Distribute entered Invoice Total (<strong>{currencySymbol} {Number(invoiceTotalValue).toFixed(2)}</strong>) across {quickFillOnlyEmpty ? missingQtyTotal : calculations.totalQuantity} total units:
                    </div>
                    <button
                      type="button"
                      onClick={() => handleApplyQuickFill(Number(autoSuggestedRate))}
                      style={{
                        width: "100%",
                        padding: "9px 16px",
                        borderRadius: "6px",
                        border: "none",
                        background: "#16a34a",
                        color: "#ffffff",
                        fontSize: "13px",
                        fontWeight: 700,
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: "6px",
                        boxShadow: "0 2px 4px rgba(22, 163, 74, 0.2)",
                      }}
                    >
                      ⚡ Auto-Apply Balanced Rate ({currencySymbol} {autoSuggestedRate} / unit)
                    </button>
                  </div>
                )}

                {/* Option B: Set Custom Fixed Rate */}
                <div
                  style={{
                    background: "#ffffff",
                    border: "1px solid #e2e8f0",
                    borderRadius: "8px",
                    padding: "14px",
                  }}
                >
                  <label style={{ fontWeight: 700, color: "#1e293b", fontSize: "13px", display: "block", marginBottom: "8px" }}>
                    Set Custom Unit Rate
                  </label>
                  <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                    <div style={{ position: "relative", flex: 1 }}>
                      <span
                        style={{
                          position: "absolute",
                          left: "10px",
                          top: "50%",
                          transform: "translateY(-50%)",
                          fontWeight: 700,
                          color: "#64748b",
                          fontSize: "13px",
                        }}
                      >
                        {currencySymbol}
                      </span>
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        value={quickFillRate}
                        onChange={(e) => setQuickFillRate(e.target.value)}
                        placeholder="e.g. 50.00"
                        style={{
                          width: "100%",
                          padding: "8px 12px 8px 28px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          fontSize: "13px",
                          fontWeight: 600,
                          boxSizing: "border-box",
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => handleApplyQuickFill()}
                      disabled={!quickFillRate || Number(quickFillRate) <= 0}
                      style={{
                        padding: "8px 16px",
                        borderRadius: "6px",
                        border: "none",
                        background: !quickFillRate || Number(quickFillRate) <= 0 ? "#cbd5e1" : "#0061f2",
                        color: "#ffffff",
                        fontSize: "13px",
                        fontWeight: 700,
                        cursor: !quickFillRate || Number(quickFillRate) <= 0 ? "not-allowed" : "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      Apply Rate
                    </button>
                  </div>
                </div>

                {/* Scope Toggle */}
                <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", color: "#475569", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={quickFillOnlyEmpty}
                    onChange={(e) => setQuickFillOnlyEmpty(e.target.checked)}
                  />
                  <span>Only fill items that currently have <strong>0 or missing rate</strong></span>
                </label>
              </div>

              {/* Modal Footer */}
              <div
                style={{
                  padding: "12px 20px",
                  borderTop: "1px solid #e2e8f0",
                  background: "#f8fafc",
                  display: "flex",
                  justifyContent: "flex-end",
                }}
              >
                <button
                  type="button"
                  onClick={() => setShowQuickFillModal(false)}
                  style={{
                    padding: "6px 16px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#475569",
                    fontSize: "12.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        )}

        {/* CUSTOM CONFIRM SWITCH MODAL */}
        {switchModal && (
          <div
            style={{
              position: "fixed",
              inset: 0,
              zIndex: 100050,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "16px",
              boxSizing: "border-box",
            }}
          >
            {/* Backdrop */}
            <div
              onClick={() => setSwitchModal(null)}
              style={{
                position: "absolute",
                inset: 0,
                background: "rgba(15, 23, 42, 0.55)",
                backdropFilter: "blur(3px)",
              }}
            />

            {/* Dialog Card */}
            <div
              style={{
                position: "relative",
                width: "480px",
                maxWidth: "95vw",
                background: "#ffffff",
                borderRadius: "12px",
                boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
                border: "1px solid #cbd5e1",
                overflow: "hidden",
                display: "flex",
                flexDirection: "column",
                zIndex: 100051,
              }}
            >
              {/* Header */}
              <div
                style={{
                  padding: "16px 20px",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  background: "#f8fafc",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <div
                    style={{
                      width: "36px",
                      height: "36px",
                      borderRadius: "8px",
                      background: "#eff6ff",
                      color: "#0284c7",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: "18px",
                      border: "1px solid #bae6fd",
                    }}
                  >
                    🚢
                  </div>
                  <div>
                    <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {switchModal.title}
                    </h3>
                    <p style={{ margin: 0, fontSize: "11.5px", color: "#64748b" }}>
                      Confirmation required before replacing table items
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSwitchModal(null)}
                  style={{
                    background: "none",
                    border: "none",
                    color: "#94a3b8",
                    fontSize: "18px",
                    cursor: "pointer",
                    padding: "4px",
                    lineHeight: 1,
                  }}
                  title="Close"
                >
                  ✕
                </button>
              </div>

              {/* Body */}
              <div style={{ padding: "20px", fontSize: "13.5px", color: "#334155", lineHeight: 1.55 }}>
                <p style={{ margin: 0, color: "#1e293b", fontWeight: 500 }}>{switchModal.message}</p>
                <div
                  style={{
                    marginTop: "14px",
                    padding: "10px 12px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    borderRadius: "6px",
                    fontSize: "12px",
                    color: "#92400e",
                    fontWeight: 500,
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                  }}
                >
                  <span style={{ fontSize: "14px" }}>⚠️</span>
                  <span>Any custom unit rates, discounts, or edits currently in the table will be discarded.</span>
                </div>
              </div>

              {/* Footer */}
              <div
                style={{
                  padding: "14px 20px",
                  background: "#f8fafc",
                  borderTop: "1px solid #e2e8f0",
                  display: "flex",
                  justifyContent: "flex-end",
                  gap: "10px",
                }}
              >
                <button
                  type="button"
                  onClick={() => setSwitchModal(null)}
                  style={{
                    padding: "8px 16px",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: "#475569",
                    background: "#ffffff",
                    border: "1.5px solid #cbd5e1",
                    borderRadius: "6px",
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void switchModal.onConfirm();
                  }}
                  style={{
                    padding: "8px 18px",
                    fontSize: "13px",
                    fontWeight: 700,
                    color: "#ffffff",
                    background: "#0284c7",
                    border: "none",
                    borderRadius: "6px",
                    cursor: "pointer",
                    boxShadow: "0 1px 2px rgba(2, 132, 199, 0.25)",
                  }}
                >
                  {switchModal.confirmLabel}
                </button>
              </div>
            </div>
          </div>
        )}
        <ProductTradeHistoryDrawer
          productId={historyProduct?.id || null}
          productName={historyProduct?.name}
          productCode={historyProduct?.code}
          open={Boolean(historyProduct?.id)}
          onClose={() => setHistoryProduct(null)}
        />
      </main>
    </AppShell>
  );
}
