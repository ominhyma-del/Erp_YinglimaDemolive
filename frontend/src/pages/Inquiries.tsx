/**
 * Inquiry (Requirement) workflow. Implements the document's two-layer
 * structure as three drill-down views within one page:
 *
 *   Layer 1 (company-wise)      -> Layer 1 inside a company (FB1, FB2...) -> Layer 2 (items in a consignment)
 *   CompaniesView                  ConsignmentsView                          ItemsView
 *
 * Navigation is local view-state, not separate routes, matching the
 * document's "Process Flow -- First we choose Buyer company ... Once we
 * click company, then it opens ... with all columns" description of one
 * continuous drill-down rather than distinct pages.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { AppShell } from "@/components/AppShell";
import { Banner, Can, TableMessageRow } from "@/components/ui";
import { InlineListSkeleton } from "@/components/Skeleton";
import { SearchableDropdown, SearchableDropdownMultiPanel, type DropdownOption, type FetchOptions } from "@/components/SearchableDropdown";
import { SelectField, TextAreaField, TextField } from "@/components/fields";
import { apiDelete, apiGet, apiPatch, apiPost, downloadExport, toQueryString } from "@/lib/api";
import { useConfirm } from "@/lib/confirm";
import { useLiveModule } from "@/lib/live/useLive";
import { useAuth, usePendingGuard } from "@/lib/hooks";
import { autoTitleCase } from "@/utils/text";
import { TrashConflictModal, type TrashConflictInfo } from "@/components/TrashConflictModal";
import {
  BulkActionsDropdown,
  ImpExpDropdown,
  ImportSummaryPanel,
  downloadSampleCsv,
  parseFile,
  WizardModal,
  type ImportHeader,
  type ImportSummary,
  type SheetRow,
} from "@/components/ImportWizard";
import type { Buyer } from "@/types/buyers";
import type { CompanySummary, ConsignmentCode, Inquiry, InquiryItem, InquiryListItem, Quotation } from "@/types/inquiries";

const INQUIRY_ITEM_IMPORT_HEADERS: ImportHeader[] = [
  { key: "Product Name", label: "Product Name", required: true },
  { key: "Product Code", label: "Product Code" },
  { key: "Quantity", label: "Quantity", required: true },
  { key: "UOM", label: "UOM" },
  { key: "Brand Preference", label: "Brand Preference" },
  { key: "Product Specs / Remarks", label: "Product Specs / Remarks" },
  { key: "Status", label: "Status" },
];

type View =
  | { layer: "companies" }
  | { layer: "consignments"; buyerId: string }
  | { layer: "items"; inquiryId: string; buyerId: string };

const EMPTY_ITEM_FORM = {
  buyer_id: "",
  consignment_code_id: "",
  product_id: "",
  quantity: "",
  brand_preference: "",
  product_specs_remarks: "",
};

function InquiriesBuyerSummarySkeletonRows({ count = 6 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: count }).map((_, i) => (
        <tr key={`inq-b-sk-${i}`}>
          <td style={{ padding: "14px" }}><div className="skeleton-line" style={{ width: "24px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "14px" }}><div className="skeleton-line" style={{ width: "160px", height: "16px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "14px" }}><div className="skeleton-line" style={{ width: "50px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "14px" }}><div className="skeleton-line" style={{ width: "70px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "14px" }}><div className="skeleton-line" style={{ width: "70px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "14px" }}><div className="skeleton-line" style={{ width: "85px", height: "22px", borderRadius: "12px" }} /></td>
          <td style={{ padding: "14px" }}><div className="skeleton-line" style={{ width: "55px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "14px" }}><div className="skeleton-line" style={{ width: "40px", height: "28px", borderRadius: "6px" }} /></td>
        </tr>
      ))}
    </>
  );
}

function InquiriesConsignmentSkeletonRows({ count = 6 }: { count?: number }) {
  const codeWidths = ["50px", "45px", "55px", "60px", "40px"];
  return (
    <>
      {Array.from({ length: count }).map((_, i) => (
        <tr key={`inq-c-sk-${i}`}>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: codeWidths[i % codeWidths.length], height: "15px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "65px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "65px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "80px", height: "22px", borderRadius: "12px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "75px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "50px", height: "24px", borderRadius: "4px" }} /></td>
        </tr>
      ))}
    </>
  );
}

function InquiriesItemsSkeletonRows({ count = 6 }: { count?: number }) {
  const prodWidths = ["80%", "65%", "90%", "75%", "85%"];
  return (
    <>
      {Array.from({ length: count }).map((_, i) => (
        <tr key={`inq-i-sk-${i}`}>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "16px", height: "16px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: prodWidths[i % prodWidths.length], height: "15px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "35px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "30px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "55px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "70px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "65px", height: "20px", borderRadius: "12px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "40px", height: "18px", borderRadius: "10px" }} /></td>
          <td style={{ padding: "12px 14px" }}><div className="skeleton-line" style={{ width: "60px", height: "14px", borderRadius: "4px" }} /></td>
          <td style={{ padding: "12px 14px" }}>
            <div style={{ display: "flex", gap: "6px" }}>
              <div className="skeleton-line" style={{ width: "28px", height: "28px", borderRadius: "4px" }} />
              <div className="skeleton-line" style={{ width: "28px", height: "28px", borderRadius: "4px" }} />
            </div>
          </td>
        </tr>
      ))}
    </>
  );
}

function statusBadgeClass(status: string): string {
  if (status === "fully_approved" || status === "approved") return "badge-green";
  if (status === "partial_approved") return "badge-yellow";
  return "badge-gray";
}

function statusLabel(status: string): string {
  return status
    .split("_")
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

export function InquiriesPage() {
  const { hasPermission } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const buyerIdParam = searchParams.get("buyerId");
  const inquiryIdParam = searchParams.get("inquiryId");

  const view = useMemo<View>(() => {
    if (inquiryIdParam && buyerIdParam) {
      return { layer: "items", inquiryId: inquiryIdParam, buyerId: buyerIdParam };
    }
    if (buyerIdParam) {
      return { layer: "consignments", buyerId: buyerIdParam };
    }
    return { layer: "companies" };
  }, [buyerIdParam, inquiryIdParam]);

  const [error, setError] = useState<unknown>(null);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [quickAddInitialBuyerId, setQuickAddInitialBuyerId] = useState("");

  const navigateToView = useCallback(
    (nextView: View) => {
      setError(null);
      if (nextView.layer === "items") {
        setSearchParams({ buyerId: nextView.buyerId, inquiryId: nextView.inquiryId });
      } else if (nextView.layer === "consignments") {
        setSearchParams({ buyerId: nextView.buyerId });
      } else {
        setSearchParams({});
      }
    },
    [setSearchParams]
  );

  useEffect(() => {
    setError(null);
  }, [buyerIdParam, inquiryIdParam]);

  // Name caches, kept for optional fallbacks
  const [buyerNames, setBuyerNames] = useState<Record<string, string>>({});
  const [codeNames, setCodeNames] = useState<Record<string, string>>({});
  const [productNames, setProductNames] = useState<Record<string, string>>({});
  const [uomNames, setUomNames] = useState<Record<string, string>>({});
  type CompanyStatusTab = "all" | "pending" | "ongoing" | "approved" | "completed";
  const [companyStatusTab, setCompanyStatusTab] = useState<CompanyStatusTab>("all");
  const [stats, setStats] = useState({ pending: 0, approved: 0, ongoing: 0, completed: 0, total_order: 0 });
  const [refreshTrigger, setRefreshTrigger] = useState(0);

  const resolveBuyerName = useCallback(async (buyerId: string) => {
    try {
      const { data } = await apiGet<Buyer>(`/buyers/${buyerId}`);
      setBuyerNames((prev) => ({ ...prev, [buyerId]: data.company_name || (data as any).name || buyerId }));
    } catch {
      setBuyerNames((prev) => ({ ...prev, [buyerId]: "Unknown Company" }));
    }
  }, []);

  useEffect(() => {
    if (buyerIdParam && !buyerNames[buyerIdParam]) {
      void resolveBuyerName(buyerIdParam);
    }
  }, [buyerIdParam, buyerNames, resolveBuyerName]);

  useEffect(() => {
    const handleNavActiveClick = (e: Event) => {
      const customEvent = e as CustomEvent<{ key?: string; path?: string }>;
      if (customEvent.detail?.key === "inquiries") {
        navigateToView({ layer: "companies" });
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    };
    window.addEventListener("erp:nav-active-click", handleNavActiveClick);
    return () => window.removeEventListener("erp:nav-active-click", handleNavActiveClick);
  }, [navigateToView]);

  useEffect(() => {
    (async () => {
      try {
        const [codeRes, uomRes, buyerRes] = await Promise.all([
          apiGet<ConsignmentCode[]>("/inquiries/consignment-codes"),
          apiGet<any>("/masters/uom?page_size=100"),
          apiGet<any>("/buyers?page_size=200"),
        ]);
        const cMap: Record<string, string> = {};
        codeRes.data.forEach((c) => { cMap[c.id] = c.code; });
        setCodeNames(cMap);

        const bList: any[] = Array.isArray(buyerRes.data) ? buyerRes.data : buyerRes.data?.data || [];
        const bMap: Record<string, string> = {};
        bList.forEach((b: any) => { bMap[b.id] = b.company_name || b.name || "Buyer"; });
        setBuyerNames(bMap);

        const uList: any[] = Array.isArray(uomRes.data) ? uomRes.data : uomRes.data?.data || [];
        const uMap: Record<string, string> = {};
        uList.forEach((u: any) => { uMap[u.id] = u.name; });
        setUomNames(uMap);
      } catch {
        /* best-effort */
      }
    })();
  }, [refreshTrigger]);

  // Lazy-load products in lightweight format only when navigating into the items view layer
  useEffect(() => {
    if (view.layer === "items" && Object.keys(productNames).length === 0) {
      (async () => {
        try {
          const prodRes = await apiGet<any>("/masters/products?light_list=true&page_size=200");
          const pList: any[] = Array.isArray(prodRes.data) ? prodRes.data : prodRes.data?.data || [];
          const pMap: Record<string, string> = {};
          pList.forEach((p: any) => {
            pMap[p.id] = `${p.product_code || ""} — ${p.product_name || p.product_name_tally || ""}`;
          });
          setProductNames(pMap);
        } catch {
          /* best-effort */
        }
      })();
    }
  }, [view.layer, productNames]);

  return (
    <AppShell activeKey="inquiries">
      <main className="page" style={{ padding: "24px" }}>
        {/* Top Header & KPI Cards (Only on Companies Dashboard Layer) */}
        {view.layer === "companies" && (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px" }}>
              <div>
                <h1 className="page-title">Inquiry</h1>
              </div>
            </div>

            {/* Top 5 KPI Cards matching Figma prototype for Company Dashboard - Clickable filters */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                gap: "16px",
                marginBottom: "24px",
              }}
            >
              <div
                onClick={() => setCompanyStatusTab("pending")}
                style={{
                  background: companyStatusTab === "pending" ? "#fffbeb" : "#ffffff",
                  border: companyStatusTab === "pending" ? "2px solid #f59e0b" : "1px solid #e2e8f0",
                  borderRadius: "10px",
                  padding: "16px",
                  display: "flex",
                  alignItems: "center",
                  gap: "14px",
                  boxShadow: companyStatusTab === "pending" ? "0 4px 12px rgba(245,158,11,0.15)" : "0 1px 3px rgba(0,0,0,0.04)",
                  transition: "all 0.15s ease",
                  cursor: "pointer",
                }}
                title="Filter by Pending Inquiries"
              >
                <div
                  style={{
                    width: "44px",
                    height: "44px",
                    borderRadius: "10px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    color: "#d97706",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="10" />
                    <polyline points="12 6 12 12 16 14" />
                  </svg>
                </div>
                <div>
                  <div style={{ fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>
                    {String(stats.pending).padStart(2, "0")}
                  </div>
                  <div style={{ fontSize: "12.5px", color: "#64748b", fontWeight: 500 }}>Pending</div>
                </div>
              </div>

              <div
                onClick={() => setCompanyStatusTab("approved")}
                style={{
                  background: companyStatusTab === "approved" ? "#ecfdf5" : "#ffffff",
                  border: companyStatusTab === "approved" ? "2px solid #10b981" : "1px solid #e2e8f0",
                  borderRadius: "10px",
                  padding: "16px",
                  display: "flex",
                  alignItems: "center",
                  gap: "14px",
                  boxShadow: companyStatusTab === "approved" ? "0 4px 12px rgba(16,185,129,0.15)" : "0 1px 3px rgba(0,0,0,0.04)",
                  transition: "all 0.15s ease",
                  cursor: "pointer",
                }}
                title="Filter by Approved Inquiries"
              >
                <div
                  style={{
                    width: "44px",
                    height: "44px",
                    borderRadius: "10px",
                    background: "#ecfdf5",
                    border: "1px solid #a7f3d0",
                    color: "#059669",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                    <polyline points="22 4 12 14.01 9 11.01" />
                  </svg>
                </div>
                <div>
                  <div style={{ fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>
                    {String(stats.approved).padStart(2, "0")}
                  </div>
                  <div style={{ fontSize: "12.5px", color: "#64748b", fontWeight: 500 }}>Approved</div>
                </div>
              </div>

              <div
                onClick={() => setCompanyStatusTab("ongoing")}
                style={{
                  background: companyStatusTab === "ongoing" ? "#eff6ff" : "#ffffff",
                  border: companyStatusTab === "ongoing" ? "2px solid #3b82f6" : "1px solid #e2e8f0",
                  borderRadius: "10px",
                  padding: "16px",
                  display: "flex",
                  alignItems: "center",
                  gap: "14px",
                  boxShadow: companyStatusTab === "ongoing" ? "0 4px 12px rgba(59,130,246,0.15)" : "0 1px 3px rgba(0,0,0,0.04)",
                  transition: "all 0.15s ease",
                  cursor: "pointer",
                }}
                title="Filter by Ongoing Inquiries"
              >
                <div
                  style={{
                    width: "44px",
                    height: "44px",
                    borderRadius: "10px",
                    background: "#eff6ff",
                    border: "1px solid #bfdbfe",
                    color: "#2563eb",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2" />
                  </svg>
                </div>
                <div>
                  <div style={{ fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>
                    {String(stats.ongoing).padStart(2, "0")}
                  </div>
                  <div style={{ fontSize: "12.5px", color: "#64748b", fontWeight: 500 }}>Ongoing</div>
                </div>
              </div>

              <div
                onClick={() => setCompanyStatusTab("completed")}
                style={{
                  background: companyStatusTab === "completed" ? "#f0fdfa" : "#ffffff",
                  border: companyStatusTab === "completed" ? "2px solid #14b8a6" : "1px solid #e2e8f0",
                  borderRadius: "10px",
                  padding: "16px",
                  display: "flex",
                  alignItems: "center",
                  gap: "14px",
                  boxShadow: companyStatusTab === "completed" ? "0 4px 12px rgba(20,184,166,0.15)" : "0 1px 3px rgba(0,0,0,0.04)",
                  transition: "all 0.15s ease",
                  cursor: "pointer",
                }}
                title="Filter by Completed Inquiries"
              >
                <div
                  style={{
                    width: "44px",
                    height: "44px",
                    borderRadius: "10px",
                    background: "#f0fdfa",
                    border: "1px solid #99f6e4",
                    color: "#0d9488",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                </div>
                <div>
                  <div style={{ fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>
                    {String(stats.completed).padStart(2, "0")}
                  </div>
                  <div style={{ fontSize: "12.5px", color: "#64748b", fontWeight: 500 }}>Completed</div>
                </div>
              </div>

              <div
                onClick={() => setCompanyStatusTab("all")}
                style={{
                  background: companyStatusTab === "all" ? "#f5f3ff" : "#ffffff",
                  border: companyStatusTab === "all" ? "2px solid #8b5cf6" : "1px solid #e2e8f0",
                  borderRadius: "10px",
                  padding: "16px",
                  display: "flex",
                  alignItems: "center",
                  gap: "14px",
                  boxShadow: companyStatusTab === "all" ? "0 4px 12px rgba(139,92,246,0.15)" : "0 1px 3px rgba(0,0,0,0.04)",
                  transition: "all 0.15s ease",
                  cursor: "pointer",
                }}
                title="Show All Inquiries"
              >
                <div
                  style={{
                    width: "44px",
                    height: "44px",
                    borderRadius: "10px",
                    background: "#f5f3ff",
                    border: "1px solid #ddd6fe",
                    color: "#7c3aed",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
                    <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
                    <line x1="12" y1="22.08" x2="12" y2="12" />
                  </svg>
                </div>
                <div>
                  <div style={{ fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>
                    {String(stats.total_order).padStart(2, "0")}
                  </div>
                  <div style={{ fontSize: "12.5px", color: "#64748b", fontWeight: 500 }}>Total Order</div>
                </div>
              </div>
            </div>
          </>
        )}

        <Banner error={error} />

        {view.layer === "companies" && (
          <CompaniesView
            onOpenCompany={(buyerId) => { navigateToView({ layer: "consignments", buyerId }); void resolveBuyerName(buyerId); }}
            resolveBuyerName={resolveBuyerName}
            buyerNames={buyerNames}
            onError={setError}
            refreshKey={refreshTrigger}
            onOpenQuickAdd={(buyerId) => { setQuickAddInitialBuyerId(buyerId || ""); setQuickAddOpen(true); }}
            activeStatusTab={companyStatusTab}
            onTabChange={setCompanyStatusTab}
            onStatsUpdate={setStats}
          />
        )}
        {view.layer === "consignments" && (
          <ConsignmentsView
            buyerId={view.buyerId}
            buyerName={buyerNames[view.buyerId]}
            onBack={() => navigateToView({ layer: "companies" })}
            onOpenConsignment={(inquiryId) => navigateToView({ layer: "items", inquiryId, buyerId: view.buyerId })}
            codeNames={codeNames}
            onError={setError}
          />
        )}
        {view.layer === "items" && (
          <ItemsView
            inquiryId={view.inquiryId}
            buyerId={view.buyerId}
            buyerName={buyerNames[view.buyerId]}
            onBack={() => navigateToView({ layer: "consignments", buyerId: view.buyerId })}
            productNames={productNames}
            uomNames={uomNames}
            codeNames={codeNames}
            canApprove={hasPermission("inquiry.approve")}
            canUpdate={hasPermission("inquiry.update")}
            canDelete={hasPermission("inquiry.delete")}
            onError={setError}
          />
        )}

        {/* Quick Add Side Drawer */}
        {quickAddOpen && (
          <QuickInquiryDrawer
            initialBuyerId={quickAddInitialBuyerId}
            onClose={() => setQuickAddOpen(false)}
            onSaved={() => {
              setQuickAddOpen(false);
              setRefreshTrigger((k) => k + 1);
              navigateToView({ layer: "companies" });
            }}
            onError={setError}
          />
        )}
      </main>
    </AppShell>
  );
}

/* ------------------------------------------------------------------ */
/* Layer 1: company-wise summary                                       */
/* ------------------------------------------------------------------ */

// In-memory SWR caches for instant 0ms transitions across inquiry views
const inquiriesCompaniesCache = { current: null as CompanySummary[] | null };
const inquiriesConsignmentsCache = new Map<string, InquiryListItem[]>();
const inquiriesDetailCache = new Map<string, Inquiry>();

function CompaniesView({
  onOpenCompany,
  resolveBuyerName,
  buyerNames,
  onError,
  refreshKey,
  onOpenQuickAdd,
  activeStatusTab,
  onTabChange,
  onStatsUpdate,
}: {
  onOpenCompany: (buyerId: string) => void;
  resolveBuyerName: (buyerId: string) => Promise<void>;
  buyerNames: Record<string, string>;
  onError: (err: unknown) => void;
  refreshKey: number;
  onOpenQuickAdd: (buyerId?: string) => void;
  activeStatusTab?: "all" | "pending" | "ongoing" | "approved" | "completed";
  onTabChange?: (tab: "all" | "pending" | "ongoing" | "approved" | "completed") => void;
  onStatsUpdate?: (stats: { pending: number; approved: number; ongoing: number; completed: number; total_order: number }) => void;
}) {
  const [summaries, setSummaries] = useState<CompanySummary[]>(() => inquiriesCompaniesCache.current || []);
  const [loading, setLoading] = useState(() => !inquiriesCompaniesCache.current);
  const [selectedBuyerIds, setSelectedBuyerIds] = useState<string[]>([]);
  const [localStatusTab, setLocalStatusTab] = useState<"all" | "pending" | "ongoing" | "approved" | "completed">("all");

  const statusTab = activeStatusTab !== undefined ? activeStatusTab : localStatusTab;
  const setStatusTab = onTabChange || setLocalStatusTab;

  const loadSummaries = useCallback(async () => {
    if (!inquiriesCompaniesCache.current) {
      setLoading(true);
    }
    try {
      const { data } = await apiGet<CompanySummary[]>("/inquiries/companies");
      const activeSummaries = data.filter((s) => s.consignment_count > 0);
      inquiriesCompaniesCache.current = activeSummaries;
      setSummaries(activeSummaries);

      let pending = 0;
      let approved = 0;
      let ongoing = 0;
      let completed = 0;
      let total_order = 0;

      for (const s of data) {
        const totalConsignments = s.consignment_count || 0;
        const fullyApproved = s.approved_count || 0;
        const proposed = s.proposed_count || 0;
        const partial = Math.max(0, totalConsignments - fullyApproved - proposed);

        // Mutually exclusive KPI buckets (AUD-049):
        // Pending = proposed only, Ongoing = partial_approved only, Completed = fully_approved only;
        // Approved = fullyApproved (cleanly distinct from ongoing/partial).
        total_order += totalConsignments;
        pending += proposed;
        ongoing += partial;
        approved += fullyApproved;
        completed += fullyApproved;
      }
      onStatsUpdate?.({ pending, approved, ongoing, completed, total_order });

      activeSummaries.forEach((s) => {
        if (!s.company_name || s.company_name === "Unknown Company") {
          void resolveBuyerName(s.buyer_id);
        }
      });
    } catch (err) {
      onError(err);
    } finally {
      setLoading(false);
    }
  }, [onError, resolveBuyerName, onStatsUpdate]);

  useEffect(() => {
    void loadSummaries();
  }, [loadSummaries, refreshKey]);

  // Tab counts based on mutually exclusive company lifecycle buckets (AUD-049)
  const tabCounts = useMemo(() => {
    let pending = 0;
    let ongoing = 0;
    let approved = 0;
    let completed = 0;
    summaries.forEach((s) => {
      const st = s.consignment_status;
      const totalConsignments = s.consignment_count || 0;
      const fullyApproved = s.approved_count || 0;
      const proposed = s.proposed_count || 0;
      const partial = Math.max(0, totalConsignments - fullyApproved - proposed);

      if (st === "proposed" || (proposed > 0 && partial === 0 && fullyApproved === 0)) {
        pending++;
      } else if (st === "partial_approved" || partial > 0 || (proposed > 0 && fullyApproved > 0)) {
        ongoing++;
      } else if (st === "fully_approved" || (fullyApproved > 0 && proposed === 0 && partial === 0)) {
        approved++;
        completed++;
      }
    });
    return { all: summaries.length, pending, ongoing, approved, completed };
  }, [summaries]);

  // Filter company summaries according to active lifecycle tab (mutually exclusive buckets, AUD-049)
  const filteredSummaries = useMemo(() => {
    if (statusTab === "all") return summaries;
    return summaries.filter((s) => {
      const st = s.consignment_status;
      const totalConsignments = s.consignment_count || 0;
      const fullyApproved = s.approved_count || 0;
      const proposed = s.proposed_count || 0;
      const partial = Math.max(0, totalConsignments - fullyApproved - proposed);

      const isPending = st === "proposed" || (proposed > 0 && partial === 0 && fullyApproved === 0);
      const isOngoing = !isPending && (st === "partial_approved" || partial > 0 || (proposed > 0 && fullyApproved > 0));
      const isCompleted = !isPending && !isOngoing && (st === "fully_approved" || fullyApproved > 0);

      if (statusTab === "pending") return isPending;
      if (statusTab === "ongoing") return isOngoing;
      if (statusTab === "approved") return isCompleted;
      if (statusTab === "completed") return isCompleted;
      return true;
    });
  }, [summaries, statusTab]);

  const toggleSelectAll = () => {
    if (selectedBuyerIds.length === filteredSummaries.length && filteredSummaries.length > 0) {
      setSelectedBuyerIds([]);
    } else {
      setSelectedBuyerIds(filteredSummaries.map((s) => s.buyer_id));
    }
  };

  const toggleSelectOne = (id: string) => {
    setSelectedBuyerIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const confirm = useConfirm();

  async function handleDeleteCompanyInquiries(buyerId: string) {
    const buyerName = buyerNames[buyerId] || "this buyer company";
    const confirmed = await confirm({
      title: "Delete All Consignments",
      message: `Are you sure you want to delete all consignments for ${buyerName}? This will safely move them to Trash.`,
      itemName: buyerName,
      confirmLabel: "Delete All",
      variant: "danger",
    });
    if (!confirmed) return;
    try {
      const { data: consignments } = await apiGet<InquiryListItem[]>(`/inquiries/companies/${buyerId}`);
      await Promise.all(consignments.map((c) => apiDelete(`/inquiries/${c.id}`)));
      void loadSummaries();
    } catch (err) {
      onError(err);
    }
  }

  async function handleBulkDeleteCompanies() {
    if (!selectedBuyerIds.length) return;
    const confirmed = await confirm({
      title: "Delete Selected Companies' Consignments",
      message: `Delete all consignments for the ${selectedBuyerIds.length} selected buyer company(ies)? This will safely move them to Trash.`,
      confirmLabel: "Delete Selected",
      variant: "danger",
    });
    if (!confirmed) return;
    try {
      setLoading(true);
      for (const buyerId of selectedBuyerIds) {
        const { data: consignments } = await apiGet<InquiryListItem[]>(`/inquiries/companies/${buyerId}`);
        await Promise.all(consignments.map((c) => apiDelete(`/inquiries/${c.id}`)));
      }
      setSelectedBuyerIds([]);
      void loadSummaries();
    } catch (err) {
      onError(err);
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: "10px" }}>
        <div>
          <h1 className="page-title">Inquiries — Company Wise</h1>
        </div>

        <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
          <Can permission="inquiry.delete">
            <BulkActionsDropdown
              selectedCount={selectedBuyerIds.length}
              onBulkDelete={handleBulkDeleteCompanies}
            />
          </Can>
          <Can permission="inquiry.create">
            <button
              type="button"
              onClick={() => onOpenQuickAdd()}
              style={{
                background: "#0061f2",
                color: "#ffffff",
                border: "none",
                borderRadius: "6px",
                padding: "8px 16px",
                fontSize: "13px",
                fontWeight: 600,
                cursor: "pointer",
                boxShadow: "0 2px 4px rgba(0,97,242,0.2)",
              }}
            >
              + ADD NEW
            </button>
          </Can>
        </div>
      </div>

      {/* Lifecycle Filter Tabs matching Product Master Active/Inactive tabs style */}
      <div
        style={{
          display: "flex",
          gap: "24px",
          borderBottom: "1px solid #E2E8F0",
          marginBottom: "14px",
          paddingLeft: "4px",
        }}
      >
        {(
          [
            { key: "all", label: "All" },
            { key: "pending", label: "Pending" },
            { key: "ongoing", label: "Ongoing" },
            { key: "approved", label: "Approved" },
            { key: "completed", label: "Completed" },
          ] as const
        ).map((t) => {
          const isActive = statusTab === t.key;
          const count = tabCounts[t.key];
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => setStatusTab(t.key)}
              style={{
                background: "none",
                border: "none",
                borderBottom: isActive ? "2.5px solid #0061f2" : "2.5px solid transparent",
                color: isActive ? "#0061f2" : "#64748b",
                fontWeight: isActive ? 700 : 600,
                fontSize: "13.5px",
                paddingBottom: "8px",
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                transition: "all 0.15s ease",
              }}
            >
              <span>{t.label}</span>
              <span
                style={{
                  background: isActive ? "#e0f2fe" : "#f1f5f9",
                  color: isActive ? "#0284c7" : "#64748b",
                  padding: "1px 6px",
                  borderRadius: "10px",
                  fontSize: "11px",
                  fontWeight: 700,
                }}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      <div style={{ overflowX: "auto", border: "1px solid #E2E8F0", borderRadius: 8 }}>
        <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 13 }}>
          <thead>
            <tr style={{ background: "#F8FAFC" }}>
              <th style={{ ...thStyle, width: "40px" }}>
                <input
                  type="checkbox"
                  checked={filteredSummaries.length > 0 && selectedBuyerIds.length === filteredSummaries.length}
                  onChange={toggleSelectAll}
                />
              </th>
              <th style={thStyle}>Inquiry By (Buyer Company)</th>
              <th style={thStyle}>Consignment Codes</th>
              <th style={thStyle}>Status</th>
              <th style={thStyle}>Total CBM</th>
              <th style={thStyle}>Total Weight</th>
              <th style={thStyle}>Updated Date</th>
              <th style={{ ...thStyle, textAlign: "center" }}>Action</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <InquiriesBuyerSummarySkeletonRows count={6} />
            ) : filteredSummaries.length === 0 ? (
              <TableMessageRow colSpan={8}>
                {statusTab === "all"
                  ? "No inquiries yet. Add an item from a consignment to get started."
                  : `No ${statusTab} inquiries found.`}
              </TableMessageRow>
            ) : (
              filteredSummaries.map((s) => (
                <tr key={s.buyer_id}>
                  <td style={tdStyle}>
                    <input
                      type="checkbox"
                      checked={selectedBuyerIds.includes(s.buyer_id)}
                      onChange={() => toggleSelectOne(s.buyer_id)}
                    />
                  </td>
                  <td style={tdStyle}>
                    <button type="button" onClick={() => onOpenCompany(s.buyer_id)} className="btn-link" style={{ fontWeight: 600 }}>
                      🏢 {s.company_name || buyerNames[s.buyer_id] || "..."}
                    </button>
                  </td>
                  <td style={tdStyle}>
                    <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
                      {s.consignment_codes && s.consignment_codes.length > 0 ? (
                        s.consignment_codes.map((code, idx) => (
                          <span
                            key={idx}
                            onClick={() => onOpenCompany(s.buyer_id)}
                            style={{
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              border: "1px solid #bfdbfe",
                              padding: "2px 8px",
                              borderRadius: "4px",
                              fontSize: "12px",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            📦 {code}
                          </span>
                        ))
                      ) : (
                        <span style={{ color: "#94a3b8" }}>{s.consignment_count} consignment(s)</span>
                      )}
                    </div>
                  </td>
                  <td style={tdStyle}>
                    <span className={`badge ${statusBadgeClass(s.consignment_status)}`}>
                      {statusLabel(s.consignment_status)}
                    </span>
                  </td>
                  <td style={tdStyle}>{s.total_cbm.toFixed(3)}</td>
                  <td style={tdStyle}>{s.total_weight.toFixed(2)}</td>
                  <td style={tdStyle}>{s.updated_at ? new Date(s.updated_at).toLocaleDateString() : "-"}</td>
                  <td style={{ ...tdStyle, textAlign: "center" }}>
                    <div style={{ display: "flex", gap: "6px", justifyContent: "center", alignItems: "center" }}>
                      <Can permission="inquiry.view">
                        <button
                          type="button"
                          onClick={() => onOpenCompany(s.buyer_id)}
                          className="btn btn-secondary"
                          style={{ padding: "4px 8px", fontSize: "12px" }}
                          title="View Details"
                        >
                          👁️ View
                        </button>
                      </Can>
                      <Can permission="inquiry.update">
                        <button
                          type="button"
                          onClick={() => onOpenQuickAdd(s.buyer_id)}
                          className="btn btn-secondary"
                          style={{ padding: "4px 8px", fontSize: "12px" }}
                          title="Edit / Add New Item"
                        >
                          ✏️ Edit
                        </button>
                      </Can>
                      <Can permission="inquiry.delete">
                        <button
                          type="button"
                          onClick={() => handleDeleteCompanyInquiries(s.buyer_id)}
                          className="btn btn-secondary"
                          style={{ padding: "4px 8px", fontSize: "12px", color: "#ef4444" }}
                          title="Delete All Consignments"
                        >
                          🗑️ Delete
                        </button>
                      </Can>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Layer 1 inside a company: consignment codes (FB1, FB2, ...)         */
/* ------------------------------------------------------------------ */

function ConsignmentsView({
  buyerId,
  buyerName,
  onBack,
  onOpenConsignment,
  codeNames,
  onError,
}: {
  buyerId: string;
  buyerName?: string;
  onBack: () => void;
  onOpenConsignment: (inquiryId: string) => void;
  codeNames: Record<string, string>;
  onError: (err: unknown) => void;
}) {
  const initialConsignments = inquiriesConsignmentsCache.get(buyerId);
  const [rows, setRows] = useState<InquiryListItem[]>(() => initialConsignments || []);
  const [loading, setLoading] = useState(() => !initialConsignments);
  const [search, setSearch] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [selectedInquiryIds, setSelectedInquiryIds] = useState<string[]>([]);
  const [statusTab, setStatusTab] = useState<"all" | "proposed" | "partial_approved" | "fully_approved">("all");

  // Phase 7: keyed so deleting one row never disables another row's button.
  const { isPending: isRowActionPending, guard: guardRowAction } = usePendingGuard<string>();

  const load = useCallback(async () => {
    const cached = inquiriesConsignmentsCache.get(buyerId);
    if (!cached) setLoading(true);
    try {
      const { data } = await apiGet<InquiryListItem[]>(`/inquiries/companies/${buyerId}`);
      inquiriesConsignmentsCache.set(buyerId, data);
      setRows(data);
    } catch (err) {
      if (!cached) onError(err);
    } finally {
      setLoading(false);
    }
  }, [buyerId, onError]);

  useEffect(() => {
    void load();
  }, [load]);

  // Tab counts based on all loaded consignments for this company
  const tabCounts = useMemo(() => {
    let proposed = 0;
    let partial_approved = 0;
    let fully_approved = 0;
    rows.forEach((r) => {
      if (r.consignment_status === "proposed") proposed++;
      else if (r.consignment_status === "partial_approved") partial_approved++;
      else if (r.consignment_status === "fully_approved") fully_approved++;
    });
    return { all: rows.length, proposed, partial_approved, fully_approved };
  }, [rows]);

  // Filtered consignments by tab and search keyword
  const filtered = useMemo(() => {
    let list = rows;
    if (statusTab !== "all") {
      list = list.filter((r) => r.consignment_status === statusTab);
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter((r) => (r.consignment_code || codeNames[r.consignment_code_id] || "").toLowerCase().includes(q));
    }
    return list;
  }, [rows, statusTab, search, codeNames]);

  const toggleSelectAll = () => {
    if (selectedInquiryIds.length === filtered.length && filtered.length > 0) {
      setSelectedInquiryIds([]);
    } else {
      setSelectedInquiryIds(filtered.map((r) => r.id));
    }
  };

  const toggleSelectOne = (id: string) => {
    setSelectedInquiryIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const confirm = useConfirm();

  async function handleDelete(inquiryId: string) {
    const row = rows.find((r) => r.id === inquiryId);
    const code = row ? (row.consignment_code || codeNames[row.consignment_code_id] || "Consignment") : "Consignment";
    const confirmed = await confirm({
      title: "Delete Consignment",
      message: `Are you sure you want to delete consignment "${code}" and all its line items? They can be restored from Trash.`,
      itemName: code,
      confirmLabel: "Delete Consignment",
      variant: "danger",
    });
    if (!confirmed) return;
    await guardRowAction(`delete:${inquiryId}`, async () => {
      try {
        await apiDelete(`/inquiries/${inquiryId}`);
        setSelectedInquiryIds((prev) => prev.filter((id) => id !== inquiryId));
        void load();
      } catch (err) {
        onError(err);
      }
    });
  }

  async function handleBulkDelete() {
    if (!selectedInquiryIds.length) return;
    const confirmed = await confirm({
      title: "Delete Selected Consignments",
      message: `Delete ${selectedInquiryIds.length} selected consignment(s) and all their line items? They can be restored from Trash.`,
      confirmLabel: "Delete Selected",
      variant: "danger",
    });
    if (!confirmed) return;
    await guardRowAction("bulk-delete", async () => {
      try {
        await Promise.all(selectedInquiryIds.map((id) => apiDelete(`/inquiries/${id}`)));
        setSelectedInquiryIds([]);
        void load();
      } catch (err) {
        onError(err);
      }
    });
  }

  return (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: "10px" }}>
        <h1 className="page-title">{buyerName || "…"} — Consignments</h1>
        <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
          <button type="button" onClick={onBack} className="btn btn-outline" style={{ background: "#ffffff", border: "1px solid #cbd5e1", color: "#475569", fontWeight: 600, fontSize: "13px", padding: "6px 14px", borderRadius: "6px", cursor: "pointer" }}>
            ← All Companies
          </button>
          <Can permission="inquiry.delete">
            <BulkActionsDropdown
              selectedCount={selectedInquiryIds.length}
              onBulkDelete={handleBulkDelete}
            />
          </Can>
          <Can permission="inquiry.create">
            <button type="button" className="btn btn-primary" onClick={() => setAddOpen(true)}>
              + Add Inquiry Item
            </button>
          </Can>
        </div>
      </div>

      {/* Lifecycle Filter Tabs and Search Bar matching Product Master style */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, flexWrap: "wrap", gap: "12px" }}>
        <div
          style={{
            display: "flex",
            gap: "20px",
            borderBottom: "1px solid #E2E8F0",
            paddingLeft: "4px",
          }}
        >
          {(
            [
              { key: "all", label: "All" },
              { key: "proposed", label: "Proposed" },
              { key: "partial_approved", label: "Partial Approved" },
              { key: "fully_approved", label: "Fully Approved" },
            ] as const
          ).map((t) => {
            const isActive = statusTab === t.key;
            const count = tabCounts[t.key];
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => setStatusTab(t.key)}
                style={{
                  background: "none",
                  border: "none",
                  borderBottom: isActive ? "2.5px solid #0061f2" : "2.5px solid transparent",
                  color: isActive ? "#0061f2" : "#64748b",
                  fontWeight: isActive ? 700 : 600,
                  fontSize: "13px",
                  paddingBottom: "8px",
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  transition: "all 0.15s ease",
                }}
              >
                <span>{t.label}</span>
                <span
                  style={{
                    background: isActive ? "#e0f2fe" : "#f1f5f9",
                    color: isActive ? "#0284c7" : "#64748b",
                    padding: "1px 6px",
                    borderRadius: "10px",
                    fontSize: "11px",
                    fontWeight: 700,
                  }}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        <input
          placeholder="Search consignment code…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ padding: "6px 12px", border: "1px solid #CBD5E1", borderRadius: 6, fontSize: 13, width: 220 }}
        />
      </div>

      <div style={{ overflowX: "auto", border: "1px solid #E2E8F0", borderRadius: 8 }}>
        <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 13 }}>
          <thead>
            <tr style={{ background: "#F8FAFC" }}>
              <th style={{ ...thStyle, width: "40px" }}>
                <input
                  type="checkbox"
                  checked={filtered.length > 0 && selectedInquiryIds.length === filtered.length}
                  onChange={toggleSelectAll}
                />
              </th>
              <th style={thStyle}>Consignment Code</th>
              <th style={thStyle}>Status</th>
              <th style={thStyle}>Total CBM</th>
              <th style={thStyle}>Total Weight</th>
              <th style={thStyle}>Updated</th>
              <th style={{ ...thStyle, textAlign: "center" }}>Action</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <InquiriesConsignmentSkeletonRows count={5} />
            ) : filtered.length === 0 ? (
              <TableMessageRow colSpan={7}>
                {statusTab === "all" ? "No consignments for this company yet." : `No ${statusLabel(statusTab)} consignments found.`}
              </TableMessageRow>
            ) : (
              filtered.map((r) => (
                <tr key={r.id}>
                  <td style={tdStyle}>
                    <input
                      type="checkbox"
                      checked={selectedInquiryIds.includes(r.id)}
                      onChange={() => toggleSelectOne(r.id)}
                    />
                  </td>
                  <td style={tdStyle}>
                    <button type="button" onClick={() => onOpenConsignment(r.id)} className="btn-link">
                      {r.consignment_code || codeNames[r.consignment_code_id] || "…"}
                    </button>
                  </td>
                  <td style={tdStyle}>
                    <span className={`badge ${statusBadgeClass(r.consignment_status)}`}>{statusLabel(r.consignment_status)}</span>
                  </td>
                  <td style={tdStyle}>{r.total_cbm.toFixed(3)}</td>
                  <td style={tdStyle}>{r.total_weight.toFixed(2)}</td>
                  <td style={tdStyle}>{new Date(r.updated_at).toLocaleDateString()}</td>
                  <td style={{ ...tdStyle, textAlign: "center" }}>
                    <div style={{ display: "flex", gap: 6, justifyContent: "center", alignItems: "center" }}>
                      <button type="button" onClick={() => onOpenConsignment(r.id)} className="btn-link">View</button>
                      <Can permission="inquiry.delete">
                        <button
                          type="button"
                          onClick={() => handleDelete(r.id)}
                          disabled={isRowActionPending(`delete:${r.id}`)}
                          className="btn-link btn-link-danger"
                        >
                          {isRowActionPending(`delete:${r.id}`) ? "Deleting…" : "Delete"}
                        </button>
                      </Can>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {addOpen && (
        <AddItemModal
          defaultBuyerId={buyerId}
          onClose={() => setAddOpen(false)}
          onSaved={() => { setAddOpen(false); void load(); }}
          onError={onError}
        />
      )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Layer 2: items within a consignment                                 */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Layer 2: items within a consignment (Figma Master-Detail View)     */
/* ------------------------------------------------------------------ */

function ItemsView({
  inquiryId,
  buyerId,
  buyerName: _buyerName,
  onBack,
  productNames,
  uomNames: _uomNames,
  codeNames,
  canApprove: _canApprove,
  canUpdate: _canUpdate,
  canDelete: _canDelete,
  onError,
}: {
  inquiryId: string;
  buyerId: string;
  buyerName?: string;
  onBack: () => void;
  productNames: Record<string, string>;
  uomNames: Record<string, string>;
  codeNames: Record<string, string>;
  canApprove: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  onError: (err: unknown) => void;
}) {
  const confirm = useConfirm();
  const { hasPermission } = useAuth();
  const initialDetail = inquiriesDetailCache.get(inquiryId);
  const [inquiry, setInquiry] = useState<Inquiry | null>(() => initialDetail || null);
  const [loading, setLoading] = useState(() => !initialDetail);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(() => initialDetail?.items?.[0]?.id || null);
  const [productTab, setProductTab] = useState<"all" | "approved" | "pending">("all");
  const [productSearch, setProductSearch] = useState("");
  const [quotationSearch, setQuotationSearch] = useState("");
  const [quotationSupplierFilter, setQuotationSupplierFilter] = useState("");
  const [quotations, setQuotations] = useState<Quotation[]>([]);
  const [loadingQuotes, setLoadingQuotes] = useState(false);

  // Right Panel Tabs: 'quotation' vs 'messages' (WeChat) vs 'emails'
  const [activeRightTab, setActiveRightTab] = useState<"quotation" | "messages" | "emails">("quotation");
  const [inquiryMessages, setInquiryMessages] = useState<any[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [showAllConsignmentMsgs, setShowAllConsignmentMsgs] = useState(false);
  const [emailSupplierFilter, setEmailSupplierFilter] = useState<string>("all");

  // Inline Email Composer state
  const [composerTo, setComposerTo] = useState("");
  const [composerSubject, setComposerSubject] = useState("");
  const [composerBody, setComposerBody] = useState("");
  const [composerAttachmentUrl, setComposerAttachmentUrl] = useState("");
  const [composerAttachmentName, setComposerAttachmentName] = useState("");
  const [sendingEmail, setSendingEmail] = useState(false);
  const [composerStatus, setComposerStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [composerOpen, setComposerOpen] = useState(true);

  // Inline WeChat Composer state
  const [wechatComposerTo, setWechatComposerTo] = useState("");
  const [wechatComposerBody, setWechatComposerBody] = useState("");
  const [sendingWechat, setSendingWechat] = useState(false);
  const [wechatComposerStatus, setWechatComposerStatus] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [wechatComposerOpen, setWechatComposerOpen] = useState(true);

  // Modals & Drawers state
  const [addOpen, setAddOpen] = useState(false);
  const [shiftTarget, setShiftTarget] = useState<InquiryItem | null>(null);
  const [remarksTarget, setRemarksTarget] = useState<InquiryItem | null>(null);
  const [addQuoteOpen, setAddQuoteOpen] = useState(false);
  const [rfqOpen, setRfqOpen] = useState(false);
  const [bulkRfqOpen, setBulkRfqOpen] = useState(false);
  const [viewTermsTarget, setViewTermsTarget] = useState<Quotation | null>(null);
  const [editQuoteTarget, setEditQuoteTarget] = useState<Quotation | null>(null);
  const [productInfoTarget, setProductInfoTarget] = useState<InquiryItem | null>(null);
  const [activeActionMenuId, setActiveActionMenuId] = useState<string | null>(null);
  const [editQtyItem, setEditQtyItem] = useState<{ id: string; qty: number } | null>(null);

  // Import state variables (modeled on Supplier Import)
  const [isImportPageOpen, setIsImportPageOpen] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importLoading, setImportLoading] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importSummary, setImportSummary] = useState<ImportSummary | null>(null);
  const [wizardPending, setWizardPending] = useState<{
    file: File;
    rows: SheetRow[];
    sheetColumns: string[];
  } | null>(null);
  const importFileInputRef = useRef<HTMLInputElement>(null);

  const handleImportSubmit = useCallback(async () => {
    if (!importFile || importLoading) return;
    setImportLoading(true);
    setImportError(null);

    try {
      const rows = await parseFile(importFile);
      if (!rows.length) {
        throw new Error("The file appears to be empty or has no data rows.");
      }
      setWizardPending({
        file: importFile,
        rows,
        sheetColumns: Object.keys(rows[0]),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setImportError(msg || "Failed to read file. Please check file format and try again.");
    } finally {
      setImportLoading(false);
    }
  }, [importFile, importLoading]);

  const { guard: guardRowAction } = usePendingGuard<string>();

  const load = useCallback(async (silent = false) => {
    const cached = inquiriesDetailCache.get(inquiryId);
    if (!silent && !cached) setLoading(true);
    try {
      const { data } = await apiGet<Inquiry>(`/inquiries/${inquiryId}`);
      inquiriesDetailCache.set(inquiryId, data);
      setInquiry(data);
      setSelectedItemId((prev) => prev || (data.items && data.items.length > 0 ? data.items[0].id : ""));
    } catch (err: any) {
      if (err?.response?.status === 404 || err?.status === 404 || (typeof err === "object" && err?.message?.includes("not found"))) {
        onBack();
      } else if (!silent && !cached) {
        onError(err);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [inquiryId, onError, onBack]);

  const loadMessages = useCallback(async (silent = false) => {
    if (!silent) setLoadingMessages(true);
    try {
      const res = await apiGet<any>(`/inquiries/${inquiryId}/messages`);
      setInquiryMessages(Array.isArray(res.data) ? res.data : []);
    } catch {
      if (!silent) setInquiryMessages([]);
    } finally {
      if (!silent) setLoadingMessages(false);
    }
  }, [inquiryId]);

  useEffect(() => {
    void load();
    void loadMessages(true);
  }, [load, loadMessages]);

  // Live real-time WebSocket subscription: updates quietly when a supplier submits a quotation or message
  useLiveModule("inquiries", (_event) => {
    void load(true);
    void loadMessages(true);
    const activeId = selectedItem?.id || selectedItemId;
    if (activeId) {
      void loadQuotations(activeId, true);
    }
  });

  const items = inquiry?.items ?? [];

  const handleExport = useCallback(
    async (format: "xlsx" | "csv" = "xlsx") => {
      try {
        const code = inquiry?.consignment_code || codeNames[inquiry?.consignment_code_id || ""] || "Consignment";
        const safeCode = code.replace(/[^a-zA-Z0-9_-]/g, "_");
        const today = new Date().toISOString().slice(0, 10);
        const fileBaseName = `Inquiry_${safeCode}_${today}`;
        await downloadExport(`/inquiries/${inquiryId}`, format, fileBaseName);
      } catch (err) {
        onError(err);
      }
    },
    [inquiry, codeNames, inquiryId, onError]
  );

  // Selected item reference
  const selectedItem = useMemo(() => {
    return items.find((i) => i.id === selectedItemId) || items[0] || null;
  }, [items, selectedItemId]);

  const quotationsReqIdRef = useRef(0);

  // Reset selectedItemId when switching to a different inquiry consignment
  useEffect(() => {
    setSelectedItemId("");
  }, [inquiryId]);

  // Load quotations when selected item changes (guarded against stale out-of-order responses)
  const loadQuotations = useCallback(async (itemId: string, silent = false) => {
    const reqId = ++quotationsReqIdRef.current;
    if (!silent) setLoadingQuotes(true);
    try {
      const { data } = await apiGet<Quotation[]>(`/inquiries/items/${itemId}/quotations`);
      if (reqId !== quotationsReqIdRef.current) return;
      setQuotations(data || []);
    } catch (err) {
      console.warn("Failed to load quotations", err);
      if (reqId === quotationsReqIdRef.current && !silent) setQuotations([]);
    } finally {
      if (reqId === quotationsReqIdRef.current && !silent) setLoadingQuotes(false);
    }
  }, []);

  useEffect(() => {
    if (selectedItem?.id) {
      void loadQuotations(selectedItem.id);
      setEmailSupplierFilter("all");
      setComposerTo("");
      setWechatComposerTo("");
      setComposerStatus(null);
      setWechatComposerStatus(null);
    } else {
      setQuotations([]);
    }
  }, [selectedItem?.id, loadQuotations]);

  // Smart hybrid sync: Primary real-time updates arrive instantly via WebSocket (useLiveModule above).
  // This gentle fallback sync (every 15s) guarantees data freshness if WebSocket reconnects,
  // automatically pausing when the tab is hidden and instantly refreshing upon window focus.
  useEffect(() => {
    const activeId = selectedItem?.id || selectedItemId;
    if (!activeId) return;

    const syncIfVisible = () => {
      if (document.visibilityState === "visible") {
        void loadQuotations(activeId, true);
        void loadMessages(true);
      }
    };

    const interval = setInterval(syncIfVisible, 15000);
    window.addEventListener("focus", syncIfVisible);
    document.addEventListener("visibilitychange", syncIfVisible);

    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", syncIfVisible);
      document.removeEventListener("visibilitychange", syncIfVisible);
    };
  }, [selectedItem?.id, selectedItemId, loadQuotations, loadMessages]);

  // Filtered products on left
  const filteredProducts = useMemo(() => {
    let list = items;
    if (productTab === "approved") {
      list = list.filter((i) => i.status === "approved");
    } else if (productTab === "pending") {
      list = list.filter((i) => i.status !== "approved");
    }
    if (productSearch.trim()) {
      const q = productSearch.toLowerCase().trim();
      list = list.filter((i) => {
        const name = (i.product_name || i.product_name_tally || "").toLowerCase();
        const code = (i.product_code || "").toLowerCase();
        return name.includes(q) || code.includes(q);
      });
    }
    return list;
  }, [items, productTab, productSearch]);

  const approvedCount = items.filter((i) => i.status === "approved").length;
  const pendingCount = items.filter((i) => i.status !== "approved").length;

  // Filtered quotations on right
  const filteredQuotations = useMemo(() => {
    let list = quotations;
    if (quotationSupplierFilter) {
      list = list.filter((q) => q.supplier_id === quotationSupplierFilter);
    }
    if (quotationSearch.trim()) {
      const q = quotationSearch.toLowerCase().trim();
      list = list.filter(
        (item) =>
          item.quote_number.toLowerCase().includes(q) ||
          (item.supplier_name && item.supplier_name.toLowerCase().includes(q))
      );
    }
    return list;
  }, [quotations, quotationSupplierFilter, quotationSearch]);

  // Unique suppliers from quotations for filter
  const quotationSuppliers = useMemo(() => {
    const map = new Map<string, string>();
    quotations.forEach((q) => {
      if (q.supplier_id && q.supplier_name) {
        map.set(q.supplier_id, q.supplier_name);
      }
    });
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [quotations]);

  // Total Confirmed Amount
  const totalAmount = useMemo(() => {
    return quotations
      .filter((q) => q.status === "approved")
      .reduce((sum, q) => sum + (q.total_cost || 0), 0);
  }, [quotations]);

  async function handleApproveQuote(quote: Quotation) {
    await guardRowAction(`quote_status:${quote.id}`, async () => {
      try {
        await apiPatch(`/inquiries/quotations/${quote.id}/status`, { status: "approved" });
        if (selectedItem?.id) void loadQuotations(selectedItem.id);
        void load();
      } catch (err) {
        onError(err);
      } finally {
        setActiveActionMenuId(null);
      }
    });
  }

  async function handleRejectQuote(quote: Quotation) {
    await guardRowAction(`quote_status:${quote.id}`, async () => {
      try {
        await apiPatch(`/inquiries/quotations/${quote.id}/status`, { status: "rejected" });
        if (selectedItem?.id) void loadQuotations(selectedItem.id);
        void load();
      } catch (err) {
        onError(err);
      } finally {
        setActiveActionMenuId(null);
      }
    });
  }

  async function handleDeleteQuote(quote: Quotation) {
    const confirmed = await confirm({
      title: "Delete Quotation",
      message: `Are you sure you want to delete Quotation #${quote.quote_number}?`,
      itemName: `Quotation #${quote.quote_number}`,
      confirmLabel: "Delete Quotation",
      variant: "danger",
    });
    if (!confirmed) return;
    await guardRowAction(`quote_delete:${quote.id}`, async () => {
      try {
        await apiDelete(`/inquiries/quotations/${quote.id}`);
        if (selectedItem?.id) void loadQuotations(selectedItem.id);
        void load();
      } catch (err) {
        onError(err);
      } finally {
        setActiveActionMenuId(null);
      }
    });
  }

  async function handleQuantitySave(item: InquiryItem, newQty: number) {
    if (!newQty || newQty <= 0) return;
    try {
      await apiPatch(`/inquiries/${inquiryId}/items/${item.id}`, { quantity: newQty });
      setEditQtyItem(null);
      void load();
    } catch (err) {
      onError(err);
    }
  }

  async function handleDeleteItem(item: InquiryItem) {
    const itemName = item.product_name || item.product_name_tally || "Product Item";
    const confirmed = await confirm({
      title: "Delete Product Item",
      message: "Are you sure you want to delete this product item? All linked quotations and specifications will be removed.",
      itemName,
      confirmLabel: "Delete Item",
      variant: "danger",
    });
    if (!confirmed) return;
    try {
      await apiDelete(`/inquiries/${inquiryId}/items/${item.id}`);
      if (selectedItemId === item.id) {
        setSelectedItemId(null);
      }
      void load();
    } catch (err: any) {
      onError(err);
    }
  }

  // Pre-fill subject line based on selected item / consignment
  useEffect(() => {
    if (selectedItem) {
      const codeTag = inquiry?.consignment_code ? `[#${inquiry.consignment_code}] ` : "";
      const pName = selectedItem.product_name || selectedItem.product_name_tally || "Product";
      const pCode = selectedItem.product_code ? ` (#${selectedItem.product_code})` : "";
      setComposerSubject(`Re: ${codeTag}${pName}${pCode} - Inquiry Follow-up`);
    }
  }, [selectedItem, inquiry?.consignment_code]);

  // If filtered by a specific supplier email, auto-fill the "To:" recipient
  useEffect(() => {
    if (emailSupplierFilter && emailSupplierFilter !== "all" && emailSupplierFilter.includes("@")) {
      setComposerTo(emailSupplierFilter);
    }
  }, [emailSupplierFilter]);

  // Auto-fill recipient ("To:") with the actual supplier email from message history
  useEffect(() => {
    if (!selectedItem || (composerTo && composerTo.includes("@"))) return;
    const relevantEmails = inquiryMessages.filter((m: any) =>
      (m.channel === "email" || !m.channel) &&
      (!m.inquiry_item_id || m.inquiry_item_id === selectedItem.id)
    );
    for (const m of relevantEmails) {
      const isOutbound = m.direction === "outbound";
      const rawContact = isOutbound ? m.recipient_contact : (m.sender_contact || "");
      const emailMatch = (rawContact || "").match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      const cleanEmail = emailMatch ? emailMatch[0] : (rawContact && rawContact.includes("@") ? rawContact.trim() : "");
      if (cleanEmail && !cleanEmail.includes("noreply") && !cleanEmail.toLowerCase().includes("procurement")) {
        setComposerTo(cleanEmail);
        break;
      }
    }
  }, [selectedItem, inquiryMessages, composerTo]);

  async function handleSendEmail(e: React.FormEvent) {
    e.preventDefault();
    const cleanRecipients = composerTo
      .split(",")
      .map((x) => x.trim())
      .filter((x) => x && x.includes("@"));

    if (cleanRecipients.length === 0) {
      setComposerStatus({ type: "error", message: "Please provide at least one valid recipient email address." });
      return;
    }
    if (!composerSubject.trim()) {
      setComposerStatus({ type: "error", message: "Please provide an email subject line." });
      return;
    }
    if (!composerBody.trim()) {
      setComposerStatus({ type: "error", message: "Please type your message body." });
      return;
    }

    setSendingEmail(true);
    setComposerStatus(null);
    try {
      const payload: any = {
        to_emails: cleanRecipients,
        subject: composerSubject.trim(),
        body: composerBody.trim(),
        inquiry_item_id: selectedItem?.id || null,
        attachment_url: composerAttachmentUrl || null,
        attachment_filename: composerAttachmentName || null,
      };

      const targetInquiryId = inquiry?.id || inquiryId;
      const res = await apiPost<any>(`/inquiries/${targetInquiryId}/send-email-message`, payload);
      const newMsgData = res.data?.data || res.data;

      if (newMsgData) {
        setInquiryMessages((prev) => [...prev, newMsgData]);
      }

      setComposerBody("");
      setComposerAttachmentUrl("");
      setComposerAttachmentName("");
      setComposerStatus({ type: "success", message: `Email successfully sent to ${cleanRecipients.join(", ")}.` });
      void loadMessages(true);
    } catch (err: any) {
      const errMsg = err?.response?.data?.message || err?.response?.data?.detail || err?.message || "Failed to send email. Please check the recipient address.";
      setComposerStatus({ type: "error", message: errMsg });
    } finally {
      setSendingEmail(false);
    }
  }

  // Pre-fill WeChat composer recipient with latest WeChat sender or contact from conversation
  useEffect(() => {
    if (wechatComposerTo) return;
    const wechatMsgs = inquiryMessages.filter((m: any) => m.channel === "wechat");
    if (wechatMsgs.length > 0) {
      // Prioritize latest inbound sender contact (e.g. ChenXianNing or phone number)
      const latestInbound = [...wechatMsgs].reverse().find((m: any) => m.direction === "inbound" && m.sender_contact);
      if (latestInbound && latestInbound.sender_contact) {
        setWechatComposerTo(latestInbound.sender_contact);
        return;
      }
      const latestOutbound = [...wechatMsgs].reverse().find((m: any) => m.direction === "outbound" && m.recipient_contact);
      if (latestOutbound && latestOutbound.recipient_contact) {
        setWechatComposerTo(latestOutbound.recipient_contact);
        return;
      }
    }
  }, [inquiryMessages, wechatComposerTo]);

  async function handleSendWeChatMessage(e: React.FormEvent) {
    e.preventDefault();
    const cleanRecipients = wechatComposerTo
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);

    if (cleanRecipients.length === 0) {
      setWechatComposerStatus({ type: "error", message: "Please provide at least one valid recipient WeChat number or UserID." });
      return;
    }
    if (!wechatComposerBody.trim()) {
      setWechatComposerStatus({ type: "error", message: "Please type your message to the supplier." });
      return;
    }

    setSendingWechat(true);
    setWechatComposerStatus(null);
    try {
      const payload: any = {
        to_wechat: cleanRecipients,
        message: wechatComposerBody.trim(),
        inquiry_item_id: selectedItem?.id || null,
      };

      const targetInquiryId = inquiry?.id || inquiryId;
      const res = await apiPost<any>(`/inquiries/${targetInquiryId}/send-wechat-message`, payload);
      const newMsgData = res.data?.data || res.data;

      if (newMsgData) {
        setInquiryMessages((prev) => [...prev, newMsgData]);
      }

      setWechatComposerBody("");
      setWechatComposerStatus({ type: "success", message: `Message delivered to WeChat (${cleanRecipients.join(", ")}).` });
      void loadMessages(true);
    } catch (err: any) {
      const errMsg = err?.response?.data?.message || err?.response?.data?.detail || err?.message || "Failed to send WeChat message.";
      setWechatComposerStatus({ type: "error", message: errMsg });
    } finally {
      setSendingWechat(false);
    }
  }

  if (isImportPageOpen) {
    const code = inquiry?.consignment_code || (inquiry ? codeNames[inquiry.consignment_code_id] || "Consignment" : "Consignment");
    return (
      <div style={{ padding: "0 4px" }}>
        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "20px" }}>
          <div>
            <div style={{ fontSize: "12px", color: "#64748b", fontWeight: 600, marginBottom: "4px" }}>
              Inquiries &gt; {_buyerName || "Buyer"} &gt; #{code} &gt; Import Products
            </div>
            <h1 className="page-title">
              Import Inquiry Products (#{code})
            </h1>
            <div style={{ fontSize: "13px", color: "#64748b", marginTop: "4px" }}>
              Upload bulk product line items, quantities, brand preferences, and specifications from Excel (.xlsx, .xls) or CSV.
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setIsImportPageOpen(false);
              setImportFile(null);
              setImportError(null);
            }}
            style={{
              padding: "8px 16px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#1e293b",
              fontWeight: 600,
              fontSize: "13px",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            ← BACK
          </button>
        </div>

        <Banner error={importError} />

        {/* Import Summary Results Panel if completed */}
        {importSummary && (
          <div style={{ marginBottom: "20px" }}>
            <ImportSummaryPanel summary={importSummary} error={importError} />
          </div>
        )}

        {/* Main Workspace Card */}
        <div
          style={{
            background: "#ffffff",
            borderRadius: "8px",
            border: "1px solid #e2e8f0",
            boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
            padding: "28px 36px",
          }}
        >
          {/* Import File Section */}
          <div style={{ marginBottom: "24px" }}>
            <label style={{ display: "block", fontSize: "14px", fontWeight: 600, color: "#1e293b", marginBottom: "8px" }}>
              Import File
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  background: "#f8fafc",
                  padding: "4px 8px",
                  minWidth: "320px",
                  maxWidth: "500px",
                  flex: 1,
                }}
              >
                <button
                  type="button"
                  onClick={() => importFileInputRef.current?.click()}
                  style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "4px",
                    padding: "6px 14px",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: "#334155",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  Choose File
                </button>
                <span
                  style={{
                    paddingLeft: "12px",
                    fontSize: "13px",
                    color: importFile ? "#0f172a" : "#64748b",
                    fontWeight: importFile ? 600 : 400,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    flex: 1,
                  }}
                >
                  {importFile ? importFile.name : "No file chosen"}
                </span>
                {importFile && (
                  <button
                    type="button"
                    onClick={() => {
                      setImportFile(null);
                      if (importFileInputRef.current) importFileInputRef.current.value = "";
                    }}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#ef4444",
                      cursor: "pointer",
                      fontSize: "14px",
                      padding: "4px 8px",
                    }}
                    title="Clear selected file"
                  >
                    ✕
                  </button>
                )}
                <input
                  ref={importFileInputRef}
                  type="file"
                  accept=".csv,.xlsx,.xls"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) {
                      setImportFile(f);
                      setImportError(null);
                    }
                  }}
                />
              </div>

              <button
                type="button"
                onClick={() => downloadSampleCsv("inquiry", INQUIRY_ITEM_IMPORT_HEADERS)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  background: "#f8fafc",
                  border: "1px dashed #94a3b8",
                  borderRadius: "6px",
                  padding: "8px 14px",
                  color: "#475569",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                📥 Download Sample CSV Template
              </button>
            </div>
            <div style={{ fontSize: "12px", color: "#64748b", marginTop: "6px" }}>
              Only CSV, XLS, And XLSX Files Are Allowed. Maximum File Size: 8MB.
            </div>
          </div>

          {/* Notes Section */}
          <div style={{ borderTop: "1px solid #f1f5f9", paddingTop: "20px" }}>
            <div style={{ fontSize: "14px", fontWeight: 700, color: "#1e293b", marginBottom: "12px" }}>
              Notes:
            </div>
            <ul
              style={{
                margin: 0,
                paddingLeft: "20px",
                fontSize: "13px",
                lineHeight: "1.9",
                color: "#334155",
              }}
            >
              <li>Upload Up To <strong>5,000 Rows</strong> Per File.</li>
              <li>Avoid Special Characters (Like @ # $ % ^ & * ( ) ) In Text Fields.</li>
              <li>Maximum Allowed File Size: <strong>8 MB</strong>.</li>
              <li>Only <strong>.Csv</strong>, <strong>.Xls</strong>, And <strong>.Xlsx</strong> Files Are Accepted.</li>
              <li>Mandatory Columns: <strong>Product Name</strong> (or <strong>Product Code</strong>) and <strong>Quantity</strong>.</li>
              <li><strong>Product Name</strong> or <strong>Product Code</strong> must already exist in Product Master.</li>
              <li><strong>Quantity</strong> must be a positive number greater than 0.</li>
              <li><strong>UOM</strong> is automatically assigned from the Product Master based on the matched product.</li>
              <li>Products requiring a <strong>License / Certificate</strong> will be automatically flagged and highlighted in red.</li>
              <li><strong>Status</strong> can be <em>Proposed</em> or <em>Approved</em> (defaults to <em>Proposed</em>).</li>
              <li>Optional Columns: <strong>Product Code</strong>, <strong>Brand Preference</strong>, <strong>Product Specs / Remarks</strong>, and <strong>Status</strong>.</li>
              <li>No Blank Rows, Merged Cells, Or Excel Formulas Allowed.</li>
              <li>Inquiry Product Import May Take <strong>Several Seconds</strong> Depending On The Number Of Rows. Please Do Not Refresh The Page During Import.</li>
            </ul>
          </div>

          {/* Action Buttons */}
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "32px", borderTop: "1px solid #f1f5f9", paddingTop: "20px", gap: "12px" }}>
            <button
              type="button"
              onClick={() => {
                setIsImportPageOpen(false);
                setImportFile(null);
                setImportError(null);
              }}
              style={{
                padding: "9px 20px",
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
            <button
              type="button"
              disabled={!importFile || importLoading}
              onClick={handleImportSubmit}
              style={{
                padding: "9px 28px",
                borderRadius: "6px",
                border: "none",
                background: !importFile || importLoading ? "#94a3b8" : "#2563eb",
                color: "#ffffff",
                fontWeight: 700,
                fontSize: "13.5px",
                cursor: !importFile || importLoading ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                boxShadow: !importFile || importLoading ? "none" : "0 2px 4px rgba(37,99,235,0.25)",
              }}
            >
              {importLoading ? "Importing..." : "Import"}
            </button>
          </div>
        </div>

        {/* Column Mapping Wizard Modal */}
        {wizardPending && (
          <WizardModal
            file={wizardPending.file}
            rows={wizardPending.rows}
            sheetColumns={wizardPending.sheetColumns}
            apiBase={`/inquiries/${inquiryId}/items`}
            entityName="inquiry"
            importHeaders={INQUIRY_ITEM_IMPORT_HEADERS}
            onClose={() => setWizardPending(null)}
            onComplete={(summary) => {
              setWizardPending(null);
              setImportFile(null);
              if (importFileInputRef.current) importFileInputRef.current.value = "";
              if (summary) {
                setImportSummary(summary);
              }
              void load(false);
            }}
            onError={(msg) => {
              setImportError(msg);
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      {/* ---------------- Top Consignment Header & Actions ---------------- */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "14px" }}>
          <h1 className="page-title">
            #{inquiry?.consignment_code || (inquiry ? codeNames[inquiry.consignment_code_id] || "..." : "...")}
          </h1>
          <span
            style={{
              padding: "4px 12px",
              borderRadius: "20px",
              fontSize: "12.5px",
              fontWeight: 600,
              background:
                inquiry?.consignment_status === "fully_approved"
                  ? "#dcfce7"
                  : inquiry?.consignment_status === "partial_approved"
                    ? "#e0f2fe"
                    : "#fef3c7",
              color:
                inquiry?.consignment_status === "fully_approved"
                  ? "#15803d"
                  : inquiry?.consignment_status === "partial_approved"
                    ? "#0284c7"
                    : "#b45309",
              border: `1px solid ${inquiry?.consignment_status === "fully_approved"
                ? "#bbf7d0"
                : inquiry?.consignment_status === "partial_approved"
                  ? "#bae6fd"
                  : "#fde68a"
                }`,
            }}
          >
            {inquiry?.consignment_status === "fully_approved"
              ? "Fully Approved"
              : inquiry?.consignment_status === "partial_approved"
                ? "Partial Approved"
                : "Proposed"}
          </span>
          <button
            type="button"
            onClick={() => setProductInfoTarget(selectedItem)}
            style={{ background: "none", border: "none", color: "#2563eb", fontSize: "13.5px", fontWeight: 600, cursor: "pointer", textDecoration: "underline" }}
          >
            View Info.
          </button>
        </div>

        {/* Action Buttons */}
        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          {items.length > 0 && (
            <button
              type="button"
              onClick={() => setBulkRfqOpen(true)}
              style={{
                background: "#fef3c7",
                color: "#92400e",
                border: "1px solid #fde68a",
                fontWeight: 600,
                fontSize: "13px",
                padding: "7px 14px",
                borderRadius: "8px",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: "6px",
                boxShadow: "0 1px 2px rgba(217,119,6,0.15)",
              }}
              title="Request Quotation for all products in this consignment"
            >
              Request All Quotations
            </button>
          )}
          <button
            type="button"
            onClick={onBack}
            style={{
              background: "#ffffff",
              border: "1px solid #cbd5e1",
              color: "#334155",
              fontWeight: 600,
              fontSize: "13px",
              padding: "7px 16px",
              borderRadius: "8px",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              gap: "6px",
              boxShadow: "0 1px 2px rgba(0,0,0,0.05)",
            }}
          >
            ← Back
          </button>

          {/* Imp / Exp Dropdown (Sample File, Import, Export) */}
          <ImpExpDropdown
            apiBase={`/inquiries/${inquiryId}/items`}
            entityName="inquiry"
            importHeaders={INQUIRY_ITEM_IMPORT_HEADERS}
            onSummary={(s) => setImportSummary(s)}
            onError={(msg) => setImportError(msg)}
            onComplete={() => void load(false)}
            onExportCsv={() => void handleExport("xlsx")}
            showImport={hasPermission("inquiry.import")}
            showExport={hasPermission("inquiry.export") && items.length > 0}
            onOpenImportPage={() => {
              setImportError(null);
              setImportSummary(null);
              setImportFile(null);
              setIsImportPageOpen(true);
            }}
          />
          <Can permission="inquiry.create">
            <button
              type="button"
              onClick={() => setAddOpen(true)}
              style={{
                background: "#2563eb",
                color: "#ffffff",
                border: "none",
                fontWeight: 600,
                fontSize: "13px",
                padding: "7px 16px",
                borderRadius: "8px",
                cursor: "pointer",
                boxShadow: "0 1px 2px rgba(37,99,235,0.2)",
              }}
            >
              + Add Item
            </button>
          </Can>
        </div>
      </div>

      {/* Import Summary Results Panel if completed */}
      {importSummary && (
        <div style={{ marginBottom: "8px" }}>
          <ImportSummaryPanel summary={importSummary} error={importError} />
        </div>
      )}

      {/* ---------------- 3 KPI Summary Cards ---------------- */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "16px" }}>
        {/* Card 1: Total Amount */}
        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            border: "1px solid #e2e8f0",
            padding: "16px 20px",
            display: "flex",
            alignItems: "center",
            gap: "14px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
          }}
        >
          <div
            style={{
              width: "44px",
              height: "44px",
              borderRadius: "10px",
              background: "#eff6ff",
              border: "1px solid #bfdbfe",
              color: "#2563eb",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect width="20" height="13" x="2" y="5.5" rx="2" />
              <circle cx="12" cy="12" r="2.5" />
              <path d="M6 12h.01M18 12h.01" />
            </svg>
          </div>
          <div>
            <div style={{ fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>
              ¥{totalAmount.toLocaleString()}
            </div>
            <div style={{ fontSize: "12.5px", color: "#64748b" }}>
              Total Amount <span style={{ fontSize: "11px", color: "#94a3b8" }}>As per Product Confirm</span>
            </div>
          </div>
        </div>

        {/* Card 2: Total CBM */}
        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            border: "1px solid #e2e8f0",
            padding: "16px 20px",
            display: "flex",
            alignItems: "center",
            gap: "14px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
          }}
        >
          <div
            style={{
              width: "44px",
              height: "44px",
              borderRadius: "10px",
              background: "#f0fdfa",
              border: "1px solid #99f6e4",
              color: "#0d9488",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
              <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
              <line x1="12" y1="22.08" x2="12" y2="12" />
            </svg>
          </div>
          <div>
            <div style={{ fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>
              {(inquiry?.total_cbm || 0).toFixed(1)}
            </div>
            <div style={{ fontSize: "12.5px", color: "#64748b" }}>Total CBM</div>
          </div>
        </div>

        {/* Card 3: Total Weight */}
        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            border: "1px solid #e2e8f0",
            padding: "16px 20px",
            display: "flex",
            alignItems: "center",
            gap: "14px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
          }}
        >
          <div
            style={{
              width: "44px",
              height: "44px",
              borderRadius: "10px",
              background: "#faf5ff",
              border: "1px solid #e9d5ff",
              color: "#9333ea",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
              <path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
              <path d="M7 21h10" />
              <path d="M12 3v18" />
              <path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2" />
            </svg>
          </div>
          <div>
            <div style={{ fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>
              {Math.round(inquiry?.total_weight || 0).toLocaleString()}
            </div>
            <div style={{ fontSize: "12.5px", color: "#64748b" }}>Total Weight (kg)</div>
          </div>
        </div>
      </div>

      {/* ---------------- Main 2-Column Master-Detail Layout ---------------- */}
      <div style={{ display: "grid", gridTemplateColumns: "360px 1fr", gap: "20px", alignItems: "stretch", minHeight: "calc(100vh - 210px)", paddingBottom: "24px" }}>
        {/* ================= LEFT COLUMN: PRODUCTS LIST (MASTER) ================= */}
        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            border: "1px solid #e2e8f0",
            padding: "18px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "14px",
            minHeight: "calc(100vh - 210px)",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
              Products ({items.length})
            </h3>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              {items.length > 0 && (
                <button
                  type="button"
                  onClick={() => setBulkRfqOpen(true)}
                  style={{
                    background: "#fef3c7",
                    border: "1px solid #fde68a",
                    color: "#92400e",
                    fontSize: "12px",
                    fontWeight: 600,
                    padding: "3px 8px",
                    borderRadius: "6px",
                    cursor: "pointer",
                  }}
                  title="Send consolidated RFQ for all products"
                >
                  Request All RFQs
                </button>
              )}
              <Can permission="inquiry.create">
                <button
                  type="button"
                  onClick={() => setAddOpen(true)}
                  style={{ background: "none", border: "none", color: "#2563eb", fontSize: "13px", fontWeight: 600, cursor: "pointer" }}
                >
                  + Add
                </button>
              </Can>
            </div>
          </div>

          {/* Filter Tabs: All, Approved, Pending */}
          <div style={{ display: "flex", borderBottom: "1px solid #e2e8f0", gap: "4px" }}>
            <button
              type="button"
              onClick={() => setProductTab("all")}
              style={{
                padding: "8px 12px",
                border: "none",
                background: "none",
                fontSize: "13px",
                fontWeight: productTab === "all" ? 700 : 500,
                color: productTab === "all" ? "#2563eb" : "#64748b",
                borderBottom: productTab === "all" ? "2px solid #2563eb" : "2px solid transparent",
                cursor: "pointer",
              }}
            >
              All
            </button>
            <button
              type="button"
              onClick={() => setProductTab("approved")}
              style={{
                padding: "8px 12px",
                border: "none",
                background: "none",
                fontSize: "13px",
                fontWeight: productTab === "approved" ? 700 : 500,
                color: productTab === "approved" ? "#2563eb" : "#64748b",
                borderBottom: productTab === "approved" ? "2px solid #2563eb" : "2px solid transparent",
                cursor: "pointer",
              }}
            >
              Approved ({approvedCount})
            </button>
            <button
              type="button"
              onClick={() => setProductTab("pending")}
              style={{
                padding: "8px 12px",
                border: "none",
                background: "none",
                fontSize: "13px",
                fontWeight: productTab === "pending" ? 700 : 500,
                color: productTab === "pending" ? "#2563eb" : "#64748b",
                borderBottom: productTab === "pending" ? "2px solid #2563eb" : "2px solid transparent",
                cursor: "pointer",
              }}
            >
              Pending ({pendingCount})
            </button>
          </div>

          {/* Search Bar */}
          <div style={{ position: "relative" }}>
            <span style={{ position: "absolute", left: "10px", top: "9px", color: "#94a3b8", fontSize: "14px" }}>🔍</span>
            <input
              type="text"
              placeholder="Search here..."
              value={productSearch}
              onChange={(e) => setProductSearch(e.target.value)}
              style={{
                width: "100%",
                padding: "8px 10px 8px 32px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                fontSize: "13px",
                outline: "none",
              }}
            />
          </div>

          {/* Products Cards List */}
          <div style={{ display: "flex", flexDirection: "column", gap: "10px", flex: 1, maxHeight: "calc(100vh - 360px)", overflowY: "auto", paddingRight: "4px" }}>
            {loading ? (
              <div style={{ padding: "8px 4px" }}>
                <InlineListSkeleton count={5} compact />
              </div>
            ) : filteredProducts.length === 0 ? (
              <div style={{ padding: "24px 12px", textAlign: "center", color: "#94a3b8", fontSize: "13px" }}>
                No products found.
              </div>
            ) : (
              filteredProducts.map((item) => {
                const isSelected = selectedItem?.id === item.id;
                const isApproved = item.status === "approved";
                const hasLicense = Boolean(item.requires_license || (item.license_details && item.license_details.trim()));
                return (
                  <div
                    key={item.id}
                    onClick={() => setSelectedItemId(item.id)}
                    style={{
                      padding: "12px 14px",
                      borderRadius: "10px",
                      border: isSelected
                        ? (hasLicense ? "2.5px solid #ef4444" : "2px solid #2563eb")
                        : (hasLicense ? "1.5px solid #fca5a5" : "1px solid #e2e8f0"),
                      background: isSelected
                        ? (hasLicense ? "#fef2f2" : "#f0f7ff")
                        : (hasLicense ? "#fff5f5" : "#ffffff"),
                      cursor: "pointer",
                      display: "flex",
                      flexDirection: "column",
                      gap: "8px",
                      transition: "all 0.15s ease",
                      boxShadow: isSelected
                        ? (hasLicense ? "0 2px 10px rgba(239,68,68,0.22)" : "0 2px 8px rgba(37,99,235,0.08)")
                        : (hasLicense ? "0 1px 4px rgba(239,68,68,0.08)" : undefined),
                    }}
                  >
                    {/* Top Status Tag, License Badge & Info Link */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <span
                          style={{
                            padding: "2px 8px",
                            borderRadius: "4px",
                            fontSize: "11.5px",
                            fontWeight: 700,
                            background: isApproved ? "#dcfce7" : "#fef3c7",
                            color: isApproved ? "#15803d" : "#b45309",
                            border: `1px solid ${isApproved ? "#bbf7d0" : "#fde68a"}`,
                          }}
                        >
                          {statusLabel(item.status)}
                        </span>
                        {hasLicense && (
                          <span
                            style={{
                              padding: "2px 7px",
                              borderRadius: "4px",
                              fontSize: "10.5px",
                              fontWeight: 800,
                              background: "#fee2e2",
                              color: "#b91c1c",
                              border: "1px solid #f87171",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "3px",
                            }}
                          >
                            ⚠️ LICENSE NEEDED
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setProductInfoTarget(item);
                        }}
                        style={{ background: "none", border: "none", color: "#64748b", fontSize: "12px", cursor: "pointer", textDecoration: "underline" }}
                      >
                        Info.
                      </button>
                    </div>

                    {/* Product Name & Code */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                      <div>
                        <div style={{ fontSize: "14px", fontWeight: 700, color: hasLicense ? "#991b1b" : "#0f172a", lineHeight: 1.3 }}>
                          {item.product_name || item.product_name_tally || productNames[item.product_id] || "Product"}
                        </div>
                        <div style={{ fontSize: "12px", color: hasLicense ? "#b91c1c" : "#64748b", marginTop: "2px", fontWeight: hasLicense ? 600 : 400 }}>
                          {item.product_code ? `#${item.product_code}` : "—"}
                        </div>
                      </div>
                      <span style={{ color: hasLicense ? "#ef4444" : "#94a3b8", fontSize: "14px", fontWeight: 700 }}>→</span>
                    </div>

                    {/* Quantity & Packaging Qty */}
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "12.5px", color: "#334155" }}>
                      <div>
                        <span style={{ fontWeight: 700, color: "#0f172a" }}>{item.quantity}</span> Qty.{" "}
                        <span style={{ fontWeight: 600 }}>{item.packaging_quantity || 10}</span> Pkg. Qty.
                      </div>
                      <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditQtyItem({ id: item.id, qty: item.quantity });
                          }}
                          title="Edit Quantity"
                          style={{
                            background: "transparent",
                            border: "none",
                            cursor: "pointer",
                            color: "#64748b",
                            padding: "4px",
                            borderRadius: "6px",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                            <path d="m15 5 4 4" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setShiftTarget(item);
                          }}
                          title="Shift to Another Consignment"
                          style={{
                            background: "transparent",
                            border: "none",
                            cursor: "pointer",
                            color: "#64748b",
                            padding: "4px",
                            borderRadius: "6px",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M16 3h5v5" />
                            <path d="M4 20L21 3" />
                            <path d="M21 16v5h-5" />
                            <path d="M15 15l6 6" />
                            <path d="M4 4l5 5" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRemarksTarget(item);
                          }}
                          title="Procurement Remarks"
                          style={{
                            background: "transparent",
                            border: "none",
                            cursor: "pointer",
                            color: "#64748b",
                            padding: "4px",
                            borderRadius: "6px",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                          </svg>
                        </button>
                        <Can permission="inquiry.delete">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDeleteItem(item);
                            }}
                            title="Delete Product Item"
                            style={{
                              background: "transparent",
                              border: "none",
                              cursor: "pointer",
                              color: "#ef4444",
                              padding: "4px",
                              borderRadius: "6px",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M3 6h18" />
                              <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                              <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                            </svg>
                          </button>
                        </Can>
                      </div>
                    </div>

                    {/* License Remark in List */}
                    {hasLicense && (
                      <div
                        style={{
                          padding: "6px 8px",
                          borderRadius: "6px",
                          background: "#fee2e2",
                          border: "1px dashed #f87171",
                          fontSize: "11.5px",
                          color: "#991b1b",
                          fontWeight: 600,
                          display: "flex",
                          alignItems: "flex-start",
                          gap: "6px",
                          lineHeight: 1.35,
                        }}
                      >
                        <span style={{ fontSize: "12px", marginTop: "1px" }}>⚠️</span>
                        <div>
                          <span style={{ fontWeight: 700 }}>License Needed:</span>{" "}
                          <span style={{ fontWeight: 500 }}>
                            {item.license_details && item.license_details.trim() && item.license_details.toLowerCase() !== "yes"
                              ? item.license_details
                              : "Compliance certificate required in master"}
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Quotation Counter & Status */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderTop: "1px solid #f1f5f9", paddingTop: "6px", fontSize: "12px" }}>
                      <span style={{ color: "#64748b" }}>
                        {item.quotation_count || 0} Quotation Received
                      </span>
                      <span style={{ fontWeight: 700, color: isApproved ? "#2563eb" : "#ea580c" }}>
                        {statusLabel(item.status)}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* ================= RIGHT COLUMN: PRODUCT DETAILS & QUOTATIONS (DETAIL) ================= */}
        <div
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            border: "1px solid #e2e8f0",
            padding: "20px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "18px",
            minHeight: "calc(100vh - 210px)",
            minWidth: 0,
            overflow: "hidden",
          }}
        >
          {/* Tabs row: Quotation / WeChat Messages / Emails */}
          {(() => {
            const isRelevantMessage = (msg: any) => {
              if (showAllConsignmentMsgs) return true;
              if (!selectedItem) return true;
              if (msg.inquiry_item_id === selectedItem.id) return true;
              const pCode = (selectedItem.product_code || "").toLowerCase().trim();
              const pName = (selectedItem.product_name || selectedItem.product_name_tally || "").toLowerCase().trim();
              const text = (msg.message_text || "").toLowerCase();
              if (pCode && pCode.length >= 3 && text.includes(pCode)) return true;
              if (pName && pName.length >= 4 && text.includes(pName)) return true;
              return false;
            };

            const wechatCount = inquiryMessages.filter((m: any) => m.channel === "wechat" && isRelevantMessage(m)).length;
            const emailCount = inquiryMessages.filter((m: any) => (m.channel === "email" || !m.channel) && isRelevantMessage(m)).length;
            return (
              <div style={{ display: "flex", borderBottom: "1px solid #e2e8f0", gap: "24px" }}>
                <button
                  type="button"
                  onClick={() => setActiveRightTab("quotation")}
                  style={{
                    background: "none",
                    border: "none",
                    fontSize: "14px",
                    fontWeight: 700,
                    color: activeRightTab === "quotation" ? "#2563eb" : "#64748b",
                    paddingBottom: "10px",
                    borderBottom: activeRightTab === "quotation" ? "2.5px solid #2563eb" : "2.5px solid transparent",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  📋 Quotation
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveRightTab("messages");
                    void loadMessages();
                  }}
                  style={{
                    background: "none",
                    border: "none",
                    fontSize: "14px",
                    fontWeight: 700,
                    color: activeRightTab === "messages" ? "#16a34a" : "#64748b",
                    paddingBottom: "10px",
                    borderBottom: activeRightTab === "messages" ? "2.5px solid #16a34a" : "2.5px solid transparent",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  💬 WeChat Messages ({wechatCount})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveRightTab("emails");
                    void loadMessages();
                  }}
                  style={{
                    background: "none",
                    border: "none",
                    fontSize: "14px",
                    fontWeight: 700,
                    color: activeRightTab === "emails" ? "#2563eb" : "#64748b",
                    paddingBottom: "10px",
                    borderBottom: activeRightTab === "emails" ? "2.5px solid #2563eb" : "2.5px solid transparent",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  📧 Emails ({emailCount})
                </button>
              </div>
            );
          })()}

          {activeRightTab === "messages" ? (
            /* ================= WECHAT (企业微信) TIMELINE VIEW ================= */
            (() => {
              const currentItemName = selectedItem?.product_name || selectedItem?.product_name_tally || "Selected Product";
              const isRelevantMessage = (msg: any) => {
                if (showAllConsignmentMsgs) return true;
                if (!selectedItem) return true;
                if (msg.inquiry_item_id === selectedItem.id) return true;
                const pCode = (selectedItem.product_code || "").toLowerCase().trim();
                const pName = (selectedItem.product_name || selectedItem.product_name_tally || "").toLowerCase().trim();
                const text = (msg.message_text || "").toLowerCase();
                if (pCode && pCode.length >= 3 && text.includes(pCode)) return true;
                if (pName && pName.length >= 4 && text.includes(pName)) return true;
                return false;
              };
              const wechatList = inquiryMessages.filter((m: any) => m.channel === "wechat" && isRelevantMessage(m));

              // Pre-build unique WeChat suppliers list for quick dropdown
              const uniqueSuppliersInWechat: { contact: string; name: string }[] = [];
              const seenWechatContacts = new Set<string>();
              for (const m of wechatList) {
                const contact = (m.direction === "inbound" ? m.sender_contact : m.recipient_contact) || "";
                if (contact && !seenWechatContacts.has(contact)) {
                  seenWechatContacts.add(contact);
                  const name = m.supplier_name || (!m.direction?.includes("outbound") && m.sender_name && m.sender_name !== "Yinglima ERP Bot" ? m.sender_name : null) || contact;
                  uniqueSuppliersInWechat.push({ contact, name });
                }
              }
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: "16px", flex: 1 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px", background: "#f0fdf4", padding: "12px 16px", borderRadius: "8px", border: "1px solid #bbf7d0" }}>
                    <div>
                      <div style={{ fontSize: "14px", fontWeight: 700, color: "#166534", display: "flex", alignItems: "center", gap: "8px" }}>
                        <span>💬</span> WeChat (企业微信) Communication Timeline
                      </div>
                      <div style={{ fontSize: "12px", color: "#15803d", marginTop: "2px" }}>
                        {showAllConsignmentMsgs
                          ? `Live record of all WeChat RFQs & responses for Consignment #${inquiry?.consignment_code || "Inquiry"}`
                          : `Live WeChat chat history for ${currentItemName}`}
                      </div>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      {/* Product vs Consignment Filter Toggle */}
                      <div style={{ display: "flex", gap: "3px", background: "#ffffff", padding: "3px", borderRadius: "18px", border: "1px solid #86efac" }}>
                        <button
                          type="button"
                          onClick={() => setShowAllConsignmentMsgs(false)}
                          style={{
                            padding: "3px 10px",
                            borderRadius: "14px",
                            fontSize: "11px",
                            fontWeight: 700,
                            cursor: "pointer",
                            border: "none",
                            background: !showAllConsignmentMsgs ? "#16a34a" : "transparent",
                            color: !showAllConsignmentMsgs ? "#ffffff" : "#475569",
                            transition: "all 0.15s ease",
                          }}
                        >
                          📦 This Product Only
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowAllConsignmentMsgs(true)}
                          style={{
                            padding: "3px 10px",
                            borderRadius: "14px",
                            fontSize: "11px",
                            fontWeight: 700,
                            cursor: "pointer",
                            border: "none",
                            background: showAllConsignmentMsgs ? "#16a34a" : "transparent",
                            color: showAllConsignmentMsgs ? "#ffffff" : "#475569",
                            transition: "all 0.15s ease",
                          }}
                        >
                          🌐 All Consignment
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={() => void loadMessages()}
                        disabled={loadingMessages}
                        style={{
                          padding: "6px 12px",
                          background: "#ffffff",
                          border: "1px solid #86efac",
                          borderRadius: "6px",
                          fontSize: "12px",
                          fontWeight: 600,
                          color: "#166534",
                          cursor: "pointer",
                          display: "flex",
                          alignItems: "center",
                          gap: "5px",
                          boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                        }}
                      >
                        <span>{loadingMessages ? "⏳" : "↻"}</span>
                        <span>{loadingMessages ? "Refreshing..." : "Refresh"}</span>
                      </button>
                    </div>
                  </div>

                  {wechatList.length === 0 ? (
                    <div style={{ padding: "48px 20px", textAlign: "center", background: "#f8fafc", border: "1px dashed #cbd5e1", borderRadius: "10px", margin: "10px 0" }}>
                      <div style={{ fontSize: "32px", marginBottom: "8px" }}>💬</div>
                      <div style={{ fontSize: "15px", fontWeight: 700, color: "#334155" }}>
                        No WeChat Messages Logged Yet {showAllConsignmentMsgs ? "" : `for ${currentItemName}`}
                      </div>
                      <div style={{ fontSize: "13px", color: "#64748b", maxWidth: "440px", margin: "6px auto 0" }}>
                        {showAllConsignmentMsgs
                          ? "When you dispatch an RFQ to WeChat or suppliers reply via WeChat, the chat will appear here."
                          : `When you dispatch an RFQ for ${currentItemName} to WeChat or suppliers reply, the chat history will appear here in real time.`}
                      </div>
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: "12px", maxHeight: "calc(100vh - 340px)", overflowY: "auto", paddingRight: "4px" }}>
                      {wechatList.map((msg: any) => {
                        const isOutbound = msg.direction === "outbound";
                        const formattedDate = msg.created_at ? new Date(msg.created_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "Just now";

                        return (
                          <div
                            key={msg.id}
                            style={{
                              background: isOutbound ? "#f8fafc" : "#ffffff",
                              border: isOutbound ? "1px solid #e2e8f0" : "1.5px solid #86efac",
                              borderRadius: "10px",
                              padding: "14px 16px",
                              boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
                              display: "flex",
                              flexDirection: "column",
                              gap: "8px",
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                <span style={{ fontSize: "16px" }}>💬</span>
                                <span style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                                  {isOutbound ? (msg.sender_name || "Yinglima ERP Bot") : (msg.supplier_name || msg.sender_name || msg.sender_contact || "Supplier")}
                                </span>
                                {msg.sender_contact && (
                                  <span style={{ fontSize: "11.5px", color: "#15803d", background: "#dcfce7", padding: "2px 6px", borderRadius: "4px" }}>
                                    {msg.sender_contact}
                                  </span>
                                )}
                              </div>

                              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                <span
                                  style={{
                                    fontSize: "11px",
                                    fontWeight: 700,
                                    padding: "2px 8px",
                                    borderRadius: "12px",
                                    background: isOutbound ? "#e0e7ff" : "#dcfce7",
                                    color: isOutbound ? "#4338ca" : "#166534",
                                  }}
                                >
                                  {isOutbound ? "Outbound WeChat ↗" : "WeChat Inbound ↙"}
                                </span>
                                <span style={{ fontSize: "11.5px", color: "#94a3b8" }}>{formattedDate}</span>
                              </div>
                            </div>

                            <div style={{ fontSize: "13px", color: "#334155", lineHeight: 1.6, whiteSpace: "pre-wrap", background: "#ffffff", padding: "10px 12px", borderRadius: "6px", border: "1px solid #f1f5f9" }}>
                              {(() => {
                                let clean = (msg.message_text || "").trim();
                                if (clean.includes("<") && clean.includes(">")) {
                                  clean = clean.replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "");
                                  clean = clean.replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, "\n");
                                  clean = clean.replace(/<[^>]+>/g, "");
                                }
                                return clean.replace(/\n{3,}/g, "\n\n").trim();
                              })()}
                            </div>

                            {!isOutbound && (() => {
                              const linkedQuote = quotations.find((q) => q.supplier_id === msg.supplier_id);
                              if (linkedQuote) {
                                const firstInboundFromSupplier = wechatList.find((m: any) => m.direction === "inbound" && m.supplier_id === msg.supplier_id);
                                const isFirstQuoteMsg = firstInboundFromSupplier && firstInboundFromSupplier.id === msg.id;
                                if (isFirstQuoteMsg) {
                                  const currSym = linkedQuote.currency === "USD" ? "$" : linkedQuote.currency === "INR" ? "₹" : "¥";
                                  return (
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "11.5px", color: "#059669", fontWeight: 600 }}>
                                      <span>✨</span>
                                      <span>Auto-Extracted with Conversational AI &amp; Recorded in Quotation Matrix ({linkedQuote.quote_number} • {currSym}{linkedQuote.unit_price})</span>
                                    </div>
                                  );
                                }
                              }
                              return (
                                <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "11.5px", color: "#64748b", fontWeight: 500 }}>
                                  <span>💬</span>
                                  <span>Supplier WeChat Discussion</span>
                                </div>
                              );
                            })()}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Interactive WeChat Inline Composer */}
                  <div
                    style={{
                      background: "#ffffff",
                      border: "1.5px solid #86efac",
                      borderRadius: "12px",
                      boxShadow: "0 4px 12px rgba(22, 163, 74, 0.06)",
                      overflow: "hidden",
                      marginTop: "14px",
                    }}
                  >
                    {/* Composer Header Bar */}
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        padding: "10px 16px",
                        background: "#f0fdf4",
                        borderBottom: "1px solid #bbf7d0",
                        cursor: "pointer",
                      }}
                      onClick={() => setWechatComposerOpen((v) => !v)}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", fontWeight: 700, color: "#166534" }}>
                        <span>💬</span>
                        <span>Send Direct WeChat / Reply to Supplier</span>
                      </div>
                      <div style={{ fontSize: "12px", color: "#15803d", fontWeight: 600 }}>
                        {wechatComposerOpen ? "▲ Minimize" : "▼ Open Composer"}
                      </div>
                    </div>

                    {wechatComposerOpen && (
                      <form onSubmit={handleSendWeChatMessage} style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>
                        {wechatComposerStatus && (
                          <div
                            style={{
                              padding: "8px 12px",
                              borderRadius: "6px",
                              fontSize: "12.5px",
                              fontWeight: 600,
                              background: wechatComposerStatus.type === "success" ? "#dcfce7" : "#fee2e2",
                              color: wechatComposerStatus.type === "success" ? "#166534" : "#991b1b",
                              border: `1px solid ${wechatComposerStatus.type === "success" ? "#bbf7d0" : "#fecaca"}`,
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                            }}
                          >
                            <span>{wechatComposerStatus.type === "success" ? "✓ " : "⚠️ "}{wechatComposerStatus.message}</span>
                            <button type="button" onClick={() => setWechatComposerStatus(null)} style={{ background: "none", border: "none", cursor: "pointer", color: "inherit", fontWeight: 700 }}>✕</button>
                          </div>
                        )}

                        {/* Recipient Field (To:) */}
                        <div style={{ display: "flex", alignItems: "center", gap: "10px", borderBottom: "1px solid #f1f5f9", paddingBottom: "8px" }}>
                          <span style={{ fontSize: "12.5px", fontWeight: 700, color: "#64748b", width: "40px" }}>To:</span>
                          <div style={{ flex: 1, display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                            <input
                              type="text"
                              placeholder="WeChat Mobile (e.g. 13736331731) or UserID (e.g. ChenXianNing)"
                              value={wechatComposerTo}
                              onChange={(e) => setWechatComposerTo(e.target.value)}
                              required
                              style={{
                                flex: 1,
                                minWidth: "220px",
                                padding: "6px 10px",
                                border: "1px solid #86efac",
                                borderRadius: "6px",
                                fontSize: "13px",
                              }}
                            />
                            {/* Quick Supplier Picker if known WeChat contacts exist */}
                            {uniqueSuppliersInWechat.length > 0 && (
                              <SelectField
                                value=""
                                onChange={(val) => {
                                  if (val) {
                                    setWechatComposerTo(val);
                                  }
                                }}
                                style={{ minWidth: "200px" }}
                                triggerStyle={{
                                  padding: "6px 10px",
                                  border: "1px solid #86efac",
                                  borderRadius: "6px",
                                  fontSize: "12px",
                                  color: "#166534",
                                  background: "#f0fdf4",
                                  fontWeight: 600,
                                }}
                              >
                                <option value="" disabled>-- Pick Chatted Supplier --</option>
                                {uniqueSuppliersInWechat.map((s, idx) => (
                                  <option key={idx} value={s.contact}>
                                    {s.name} ({s.contact})
                                  </option>
                                ))}
                              </SelectField>
                            )}
                          </div>
                        </div>

                        {/* Quick Reply / Prompt Pills */}
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <span style={{ fontSize: "11px", fontWeight: 600, color: "#64748b" }}>Quick Prompts:</span>
                          {[
                            "Can you offer a discount for bulk quantity? / 请问大批量是否有折扣？",
                            "Please confirm the earliest delivery lead time. / 请确认最快交期。",
                            "Please confirm shipping terms and packing dimensions. / 请确认价格条款和包装尺寸。",
                            "Could you send the official Proforma Invoice (PI)? / 请提供正式形式发票(PI)。",
                          ].map((promptText, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setWechatComposerBody((prev) => (prev ? `${prev}\n${promptText}` : promptText))}
                              style={{
                                padding: "2px 8px",
                                background: "#f0fdf4",
                                border: "1px solid #bbf7d0",
                                borderRadius: "12px",
                                fontSize: "11px",
                                color: "#166534",
                                cursor: "pointer",
                                transition: "all 0.1s ease",
                              }}
                            >
                              + {promptText.split("/")[0].trim()}
                            </button>
                          ))}
                        </div>

                        {/* Message Body Field */}
                        <div>
                          <textarea
                            placeholder="Type your message or negotiation reply to the supplier on WeChat (supports Chinese and English)..."
                            rows={3}
                            value={wechatComposerBody}
                            onChange={(e) => setWechatComposerBody(e.target.value)}
                            required
                            style={{
                              width: "100%",
                              padding: "10px 12px",
                              border: "1px solid #86efac",
                              borderRadius: "8px",
                              fontSize: "13px",
                              lineHeight: 1.5,
                              resize: "vertical",
                              fontFamily: "inherit",
                              color: "#0f172a",
                            }}
                          />
                        </div>

                        {/* Footer & Send Action */}
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                            ⚡ Messages are dispatched live to supplier WeChat / WeCom app via Tencent API.
                          </div>
                          <button
                            type="submit"
                            disabled={sendingWechat}
                            style={{
                              padding: "8px 20px",
                              background: "#16a34a",
                              color: "#ffffff",
                              border: "none",
                              borderRadius: "6px",
                              fontSize: "13px",
                              fontWeight: 700,
                              cursor: sendingWechat ? "not-allowed" : "pointer",
                              display: "flex",
                              alignItems: "center",
                              gap: "6px",
                              boxShadow: "0 1px 3px rgba(22, 163, 74, 0.3)",
                              opacity: sendingWechat ? 0.7 : 1,
                            }}
                          >
                            <span>{sendingWechat ? "⏳" : "💬"}</span>
                            <span>{sendingWechat ? "Sending..." : "Send to WeChat"}</span>
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                </div>
              );
            })()
          ) : activeRightTab === "emails" ? (
            /* ================= EMAILS COMMUNICATION VIEW ================= */
            (() => {
              const currentItemName = selectedItem?.product_name || selectedItem?.product_name_tally || "Selected Product";
              const isRelevantMessage = (msg: any) => {
                if (showAllConsignmentMsgs) return true;
                if (!selectedItem) return true;
                if (msg.inquiry_item_id === selectedItem.id) return true;
                const pCode = (selectedItem.product_code || "").toLowerCase().trim();
                const pName = (selectedItem.product_name || selectedItem.product_name_tally || "").toLowerCase().trim();
                const text = (msg.message_text || "").toLowerCase();
                if (pCode && pCode.length >= 3 && text.includes(pCode)) return true;
                if (pName && pName.length >= 4 && text.includes(pName)) return true;
                return false;
              };
              const emailList = inquiryMessages.filter((m: any) => (m.channel === "email" || !m.channel) && isRelevantMessage(m));

              // Step 1: Pre-build email-to-supplier mapping from all messages
              const emailToSupplierMap = new Map<string, { id: string; name: string }>();
              for (const m of inquiryMessages) {
                const sName = m.supplier_name || (!m.direction?.includes("outbound") && m.sender_name && m.sender_name !== "Yinglima Procurement" && !m.sender_name.includes("@") ? m.sender_name : null);
                if (sName && sName !== "Supplier" && sName !== "Yinglima Procurement") {
                  const rawContact = `${m.recipient_contact || ""} ${m.sender_contact || ""}`;
                  const matches = rawContact.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
                  for (const em of matches) {
                    emailToSupplierMap.set(em.toLowerCase().trim(), { id: m.supplier_id || sName, name: sName });
                  }
                  if (m.supplier_id) {
                    emailToSupplierMap.set(m.supplier_id, { id: m.supplier_id, name: sName });
                  }
                }
              }

              // Step 2: Build clean deduplicated uniqueSuppliersInEmails list
              const uniqueSuppliersInEmails: { id: string; name: string; email: string }[] = [];
              const seenSuppMap = new Set<string>();

              for (const m of emailList) {
                const isOutbound = m.direction === "outbound";
                const rawContact = isOutbound ? m.recipient_contact : (m.sender_contact || "");
                const emailMatch = (rawContact || "").match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
                const cleanEmail = emailMatch ? emailMatch[0].toLowerCase().trim() : (rawContact && rawContact.includes("@") ? rawContact.trim().toLowerCase() : "");

                let suppName = m.supplier_name;
                let suppId = m.supplier_id;

                if (!suppName && cleanEmail && emailToSupplierMap.has(cleanEmail)) {
                  const mapped = emailToSupplierMap.get(cleanEmail)!;
                  suppName = mapped.name;
                  suppId = suppId || mapped.id;
                }

                if (!suppName && !isOutbound && m.sender_name && m.sender_name !== "Yinglima Procurement" && !m.sender_name.includes("@")) {
                  suppName = m.sender_name;
                }

                // If still unknown, fall back to email
                suppName = suppName || cleanEmail || "Supplier";
                const uniqueKey = suppId || suppName;

                if (uniqueKey && !seenSuppMap.has(uniqueKey) && suppName !== "Yinglima Procurement") {
                  seenSuppMap.add(uniqueKey);
                  uniqueSuppliersInEmails.push({
                    id: String(uniqueKey),
                    name: suppName,
                    email: cleanEmail,
                  });
                }
              }

              const displayedEmailList = emailSupplierFilter === "all"
                ? emailList
                : emailList.filter((m: any) => {
                    const rawContact = `${m.recipient_contact || ""} ${m.sender_contact || ""}`.toLowerCase();
                    const targetSupplier = uniqueSuppliersInEmails.find((s) => s.id === emailSupplierFilter);

                    if (m.supplier_id && m.supplier_id === emailSupplierFilter) return true;
                    if (m.supplier_name && m.supplier_name === emailSupplierFilter) return true;
                    if (m.sender_name && m.sender_name === emailSupplierFilter) return true;

                    if (targetSupplier) {
                      if (targetSupplier.id === m.supplier_id) return true;
                      if (targetSupplier.name && (m.supplier_name === targetSupplier.name || m.sender_name === targetSupplier.name)) return true;
                      if (targetSupplier.email && rawContact.includes(targetSupplier.email.toLowerCase())) return true;
                      if (targetSupplier.name && (m.message_text || "").toLowerCase().includes(targetSupplier.name.toLowerCase())) return true;
                    }

                    return false;
                  });

              return (
                <div style={{ display: "flex", flexDirection: "column", gap: "16px", flex: 1 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px", background: "#eff6ff", padding: "12px 16px", borderRadius: "8px", border: "1px solid #bfdbfe" }}>
                    <div>
                      <div style={{ fontSize: "14px", fontWeight: 700, color: "#1e40af", display: "flex", alignItems: "center", gap: "8px" }}>
                        <span>📧</span> Email Communication History
                      </div>
                      <div style={{ fontSize: "12px", color: "#1d4ed8", marginTop: "2px" }}>
                        {showAllConsignmentMsgs
                          ? `Record of all RFQ emails & supplier replies for Consignment #${inquiry?.consignment_code || "Inquiry"}`
                          : `Email thread specifically for ${currentItemName}`}
                      </div>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      {/* Supplier Filter Dropdown if multiple suppliers replied */}
                      {uniqueSuppliersInEmails.length > 1 && (
                        <SelectField
                          value={emailSupplierFilter}
                          onChange={(val) => setEmailSupplierFilter(val)}
                          style={{ minWidth: "180px" }}
                          triggerStyle={{
                            padding: "5px 10px",
                            borderRadius: "6px",
                            border: "1px solid #93c5fd",
                            background: "#ffffff",
                            fontSize: "12px",
                            fontWeight: 600,
                            color: "#1e40af",
                            boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                          }}
                        >
                          <option value="all">👥 All Suppliers ({uniqueSuppliersInEmails.length})</option>
                          {uniqueSuppliersInEmails.map((s) => (
                            <option key={s.id} value={s.id}>
                              🏢 {s.name}
                            </option>
                          ))}
                        </SelectField>
                      )}

                      {/* Product vs Consignment Filter Toggle */}
                      <div style={{ display: "flex", gap: "3px", background: "#ffffff", padding: "3px", borderRadius: "18px", border: "1px solid #93c5fd" }}>
                        <button
                          type="button"
                          onClick={() => setShowAllConsignmentMsgs(false)}
                          style={{
                            padding: "3px 10px",
                            borderRadius: "14px",
                            fontSize: "11px",
                            fontWeight: 700,
                            cursor: "pointer",
                            border: "none",
                            background: !showAllConsignmentMsgs ? "#2563eb" : "transparent",
                            color: !showAllConsignmentMsgs ? "#ffffff" : "#475569",
                            transition: "all 0.15s ease",
                          }}
                        >
                          📦 This Product Only
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowAllConsignmentMsgs(true)}
                          style={{
                            padding: "3px 10px",
                            borderRadius: "14px",
                            fontSize: "11px",
                            fontWeight: 700,
                            cursor: "pointer",
                            border: "none",
                            background: showAllConsignmentMsgs ? "#2563eb" : "transparent",
                            color: showAllConsignmentMsgs ? "#ffffff" : "#475569",
                            transition: "all 0.15s ease",
                          }}
                        >
                          🌐 All Consignment
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={() => void loadMessages()}
                        disabled={loadingMessages}
                        style={{
                          padding: "6px 12px",
                          background: "#ffffff",
                          border: "1px solid #93c5fd",
                          borderRadius: "6px",
                          fontSize: "12px",
                          fontWeight: 600,
                          color: "#1e40af",
                          cursor: "pointer",
                          display: "flex",
                          alignItems: "center",
                          gap: "5px",
                          boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                        }}
                      >
                        <span>{loadingMessages ? "⏳" : "↻"}</span>
                        <span>{loadingMessages ? "Refreshing..." : "Refresh"}</span>
                      </button>
                    </div>
                  </div>

                  {displayedEmailList.length === 0 ? (
                    <div style={{ padding: "48px 20px", textAlign: "center", background: "#f8fafc", border: "1px dashed #cbd5e1", borderRadius: "10px", margin: "10px 0" }}>
                      <div style={{ fontSize: "32px", marginBottom: "8px" }}>📧</div>
                      <div style={{ fontSize: "15px", fontWeight: 700, color: "#334155" }}>
                        No Emails Found {showAllConsignmentMsgs ? "" : `for ${currentItemName}`}
                      </div>
                      <div style={{ fontSize: "13px", color: "#64748b", maxWidth: "440px", margin: "6px auto 0" }}>
                        {emailSupplierFilter !== "all"
                          ? "No messages match the selected supplier filter."
                          : showAllConsignmentMsgs
                          ? "When you send RFQ emails to suppliers or suppliers reply with their quotes, the complete email chain will be displayed here."
                          : `When you send an RFQ email for ${currentItemName} or the supplier replies with their quote, the complete email thread will appear here.`}
                      </div>
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: "12px", maxHeight: "calc(100vh - 340px)", overflowY: "auto", paddingRight: "4px" }}>
                      {displayedEmailList.map((msg: any) => {
                        const isOutbound = msg.direction === "outbound";
                        const formattedDate = msg.created_at ? new Date(msg.created_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "Just now";

                        return (
                          <div
                            key={msg.id}
                            style={{
                              background: isOutbound ? "#f8fafc" : "#ffffff",
                              border: isOutbound ? "1px solid #e2e8f0" : "1.5px solid #93c5fd",
                              borderRadius: "10px",
                              padding: "14px 16px",
                              boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
                              display: "flex",
                              flexDirection: "column",
                              gap: "8px",
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                <span style={{ fontSize: "16px" }}>📧</span>
                                <span style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                                  {isOutbound ? (msg.sender_name || "Yinglima Procurement") : (msg.supplier_name || msg.sender_name || msg.sender_contact || "Supplier")}
                                </span>
                                {msg.sender_contact && (
                                  <span style={{ fontSize: "11.5px", color: "#1e40af", background: "#dbeafe", padding: "2px 6px", borderRadius: "4px" }}>
                                    {msg.sender_contact}
                                  </span>
                                )}
                              </div>

                              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                <span
                                  style={{
                                    fontSize: "11px",
                                    fontWeight: 700,
                                    padding: "2px 8px",
                                    borderRadius: "12px",
                                    background: isOutbound ? "#e0e7ff" : "#dbeafe",
                                    color: isOutbound ? "#4338ca" : "#1e40af",
                                  }}
                                >
                                  {isOutbound ? "Outbound Email ↗" : "Email Inbound ↙"}
                                </span>
                                <span style={{ fontSize: "11.5px", color: "#94a3b8" }}>{formattedDate}</span>
                              </div>
                            </div>

                            <div style={{ fontSize: "13px", color: "#334155", lineHeight: 1.6, whiteSpace: "pre-wrap", background: "#ffffff", padding: "10px 12px", borderRadius: "6px", border: "1px solid #f1f5f9" }}>
                              {(() => {
                                let clean = (msg.message_text || "").trim();
                                if (clean.includes("<") && clean.includes(">")) {
                                  clean = clean.replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "");
                                  clean = clean.replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, "\n");
                                  clean = clean.replace(/<[^>]+>/g, "");
                                }
                                const replyPatterns = [
                                  /\n\s*On\s+.+?wrote:\s*\n/i,
                                  /\n\s*On\s+.+?at\s+.+?wrote:\s*\n/i,
                                  /\n\s*---\s*Original Message\s*---\s*\n/i,
                                ];
                                for (const pat of replyPatterns) {
                                  const parts = clean.split(pat);
                                  if (parts.length > 1) {
                                    clean = parts[0];
                                  }
                                }
                                return clean.replace(/\n{3,}/g, "\n\n").trim();
                              })()}
                            </div>

                            {!isOutbound && (() => {
                              const linkedQuote = quotations.find((q) => q.supplier_id === msg.supplier_id);
                              if (linkedQuote) {
                                const firstInboundFromSupplier = displayedEmailList.find((m: any) => m.direction === "inbound" && m.supplier_id === msg.supplier_id);
                                const isFirstQuoteMsg = firstInboundFromSupplier && firstInboundFromSupplier.id === msg.id;
                                if (isFirstQuoteMsg) {
                                  const currSym = linkedQuote.currency === "USD" ? "$" : linkedQuote.currency === "INR" ? "₹" : "¥";
                                  return (
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "11.5px", color: "#2563eb", fontWeight: 600 }}>
                                      <span>✨</span>
                                      <span>Auto-Parsed with AI &amp; Recorded in Quotation Matrix ({linkedQuote.quote_number} • {currSym}{linkedQuote.unit_price})</span>
                                    </div>
                                  );
                                }
                              }
                              return (
                                <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "11.5px", color: "#64748b", fontWeight: 500 }}>
                                  <span>💬</span>
                                  <span>Inbound Discussion / Negotiation Thread</span>
                                </div>
                              );
                            })()}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Interactive Gmail / Figma-style Inline Email Composer */}
                  <div
                    style={{
                      background: "#ffffff",
                      border: "1.5px solid #cbd5e1",
                      borderRadius: "12px",
                      boxShadow: "0 4px 12px rgba(0,0,0,0.05)",
                      overflow: "hidden",
                      marginTop: "14px",
                    }}
                  >
                    {/* Composer Header Bar */}
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        padding: "10px 16px",
                        background: "#f1f5f9",
                        borderBottom: "1px solid #e2e8f0",
                        cursor: "pointer",
                      }}
                      onClick={() => setComposerOpen((v) => !v)}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", fontWeight: 700, color: "#1e293b" }}>
                        <span>✉️</span>
                        <span>Send Direct Email / Reply to Supplier</span>
                      </div>
                      <div style={{ fontSize: "12px", color: "#64748b", fontWeight: 600 }}>
                        {composerOpen ? "▲ Minimize" : "▼ Open Composer"}
                      </div>
                    </div>

                    {composerOpen && (
                      <form onSubmit={handleSendEmail} style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>
                        {composerStatus && (
                          <div
                            style={{
                              padding: "8px 12px",
                              borderRadius: "6px",
                              fontSize: "12.5px",
                              fontWeight: 600,
                              background: composerStatus.type === "success" ? "#dcfce7" : "#fee2e2",
                              color: composerStatus.type === "success" ? "#166534" : "#991b1b",
                              border: `1px solid ${composerStatus.type === "success" ? "#bbf7d0" : "#fecaca"}`,
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                            }}
                          >
                            <span>{composerStatus.type === "success" ? "✓ " : "⚠️ "}{composerStatus.message}</span>
                            <button type="button" onClick={() => setComposerStatus(null)} style={{ background: "none", border: "none", cursor: "pointer", color: "inherit", fontWeight: 700 }}>✕</button>
                          </div>
                        )}

                        {/* Recipient Field (To:) */}
                        <div style={{ display: "flex", alignItems: "center", gap: "10px", borderBottom: "1px solid #f1f5f9", paddingBottom: "8px" }}>
                          <span style={{ fontSize: "12.5px", fontWeight: 700, color: "#64748b", width: "40px" }}>To:</span>
                          <div style={{ flex: 1, display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                            <input
                              type="text"
                              placeholder="supplier@example.com (or comma-separated emails)"
                              value={composerTo}
                              onChange={(e) => setComposerTo(e.target.value)}
                              required
                              style={{
                                flex: 1,
                                minWidth: "220px",
                                padding: "6px 10px",
                                border: "1px solid #cbd5e1",
                                borderRadius: "6px",
                                fontSize: "13px",
                              }}
                            />
                            {/* Quick Supplier Picker */}
                            {uniqueSuppliersInEmails.length > 0 && (
                              <SelectField
                                value=""
                                onChange={(val) => {
                                  if (val) {
                                    setComposerTo(val);
                                  }
                                }}
                                style={{ minWidth: "200px" }}
                                triggerStyle={{
                                  padding: "6px 10px",
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "6px",
                                  fontSize: "12px",
                                  color: "#334155",
                                  background: "#f8fafc",
                                }}
                              >
                                <option value="" disabled>-- Quick Select Supplier --</option>
                                {uniqueSuppliersInEmails.map((s) => (
                                  <option key={s.id} value={s.email || s.name}>
                                    {s.name} {s.email ? `(${s.email})` : ""}
                                  </option>
                                ))}
                              </SelectField>
                            )}
                          </div>
                        </div>

                        {/* Subject Line */}
                        <div style={{ display: "flex", alignItems: "center", gap: "10px", borderBottom: "1px solid #f1f5f9", paddingBottom: "8px" }}>
                          <span style={{ fontSize: "12.5px", fontWeight: 700, color: "#64748b", width: "40px" }}>Subject:</span>
                          <input
                            type="text"
                            placeholder="Email Subject"
                            value={composerSubject}
                            onChange={(e) => setComposerSubject(e.target.value)}
                            required
                            style={{
                              flex: 1,
                              padding: "6px 10px",
                              border: "1px solid #cbd5e1",
                              borderRadius: "6px",
                              fontSize: "13px",
                              fontWeight: 600,
                            }}
                          />
                        </div>

                        {/* Message Body */}
                        <div>
                          <textarea
                            rows={4}
                            placeholder="Write your email message or reply to the supplier here..."
                            value={composerBody}
                            onChange={(e) => setComposerBody(e.target.value)}
                            required
                            style={{
                              width: "100%",
                              padding: "10px 12px",
                              borderRadius: "8px",
                              border: "1px solid #cbd5e1",
                              fontSize: "13px",
                              lineHeight: 1.5,
                              resize: "vertical",
                              fontFamily: "inherit",
                            }}
                          />
                        </div>

                        {/* Attachment Display */}
                        {composerAttachmentName && (
                          <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", background: "#f1f5f9", padding: "4px 10px", borderRadius: "6px", fontSize: "12px", border: "1px solid #cbd5e1" }}>
                            <span>📎 {composerAttachmentName}</span>
                            <button
                              type="button"
                              onClick={() => {
                                setComposerAttachmentUrl("");
                                setComposerAttachmentName("");
                              }}
                              style={{ background: "none", border: "none", color: "#ef4444", cursor: "pointer", fontWeight: 700 }}
                            >
                              ✕
                            </button>
                          </div>
                        )}

                        {/* Bottom Action Bar (Gmail Style) */}
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: "4px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                            <Can permission="inquiry.send_message">
                              <button
                                type="submit"
                                disabled={sendingEmail || !composerBody.trim() || !composerTo.trim()}
                                style={{
                                  padding: "8px 20px",
                                  background: "#2563eb",
                                  color: "#ffffff",
                                  border: "none",
                                  borderRadius: "8px",
                                  fontSize: "13px",
                                  fontWeight: 700,
                                  cursor: sendingEmail ? "not-allowed" : "pointer",
                                  display: "flex",
                                  alignItems: "center",
                                  gap: "6px",
                                  boxShadow: "0 2px 4px rgba(37,99,235,0.2)",
                                  opacity: sendingEmail || !composerBody.trim() || !composerTo.trim() ? 0.7 : 1,
                                }}
                              >
                                <span>{sendingEmail ? "⏳" : "✈️"}</span>
                                <span>{sendingEmail ? "Sending Email..." : "Send Email"}</span>
                              </button>
                            </Can>

                            <label
                              style={{
                                padding: "6px 12px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: "#475569",
                                fontSize: "12px",
                                fontWeight: 600,
                                cursor: "pointer",
                                display: "flex",
                                alignItems: "center",
                                gap: "4px",
                              }}
                            >
                              <span>📎</span>
                              <span>Attach File</span>
                              <input
                                type="file"
                                style={{ display: "none" }}
                                onChange={(e) => {
                                  const file = e.target.files?.[0];
                                  if (!file) return;
                                  setComposerAttachmentName(file.name);
                                }}
                              />
                            </label>
                          </div>

                          <button
                            type="button"
                            onClick={() => {
                              setComposerBody("");
                              setComposerAttachmentUrl("");
                              setComposerAttachmentName("");
                              setComposerStatus(null);
                            }}
                            style={{
                              background: "none",
                              border: "none",
                              color: "#64748b",
                              fontSize: "12px",
                              cursor: "pointer",
                              textDecoration: "underline",
                            }}
                          >
                            Discard
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                </div>
              );
            })()
          ) : selectedItem ? (
            <>
              {/* Product Header & Action Buttons */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
                <div>
                  <h2 style={{ fontSize: "18px", fontWeight: 700, color: "#0f172a", margin: 0 }}>
                    {selectedItem.product_name || selectedItem.product_name_tally || productNames[selectedItem.product_id]}
                  </h2>
                  <div style={{ fontSize: "13px", color: "#64748b", marginTop: "3px" }}>
                    {selectedItem.product_code ? `#${selectedItem.product_code}` : "—"}
                  </div>
                </div>

                <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    onClick={() => setRfqOpen(true)}
                    style={{
                      background: "#fffbeb",
                      border: "1.5px solid #f59e0b",
                      color: "#b45309",
                      padding: "8px 16px",
                      borderRadius: "8px",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      boxShadow: "0 1px 2px rgba(245,158,11,0.1)",
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
                    </svg>
                    Request Quotation
                  </button>

                  <button
                    type="button"
                    onClick={() => setAddQuoteOpen(true)}
                    style={{
                      background: "#eff6ff",
                      border: "1.5px solid #3b82f6",
                      color: "#1d4ed8",
                      padding: "8px 16px",
                      borderRadius: "8px",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      boxShadow: "0 1px 2px rgba(59,130,246,0.1)",
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="12" y1="5" x2="12" y2="19" />
                      <line x1="5" y1="12" x2="19" y2="12" />
                    </svg>
                    Add Quotation
                  </button>
                </div>
              </div>

              {/* Compliance & License Requirement Warning Banner */}
              {Boolean(selectedItem.requires_license || (selectedItem.license_details && selectedItem.license_details.trim())) && (
                <div
                  style={{
                    background: "#fef2f2",
                    border: "1.5px solid #fca5a5",
                    borderRadius: "8px",
                    padding: "10px 14px",
                    display: "flex",
                    alignItems: "center",
                    gap: "10px",
                    fontSize: "13px",
                    color: "#991b1b",
                    boxShadow: "0 1px 3px rgba(239,68,68,0.08)",
                  }}
                >
                  <span style={{ fontSize: "18px" }}>⚠️</span>
                  <div>
                    <strong style={{ color: "#b91c1c" }}>Compliance &amp; License Required:</strong>{" "}
                    <span style={{ fontWeight: 500 }}>
                      {selectedItem.license_details && selectedItem.license_details.trim() && selectedItem.license_details.toLowerCase() !== "yes"
                        ? selectedItem.license_details
                        : "Mandatory compliance certificate or export/import license required in Product Master before shipment."}
                    </span>
                  </div>
                </div>
              )}

              {/* Product Specs Strip */}
              <div
                style={{
                  display: "flex",
                  gap: "36px",
                  background: "#f8fafc",
                  padding: "12px 18px",
                  borderRadius: "8px",
                  border: "1px solid #f1f5f9",
                  flexWrap: "wrap",
                }}
              >
                <div>
                  <div style={{ fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
                    {selectedItem.packaging_quantity || 10}
                  </div>
                  <div style={{ fontSize: "12px", color: "#64748b" }}>Pkg. Qty.</div>
                </div>
                <div>
                  <div style={{ fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
                    {selectedItem.packaging_gross_weight || 20} KG
                  </div>
                  <div style={{ fontSize: "12px", color: "#64748b" }}>Pkg. Unit Weight</div>
                </div>
                <div>
                  <div style={{ fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
                    {selectedItem.packaging_unit_cbm || 3.5} CBM
                  </div>
                  <div style={{ fontSize: "12px", color: "#64748b" }}>Pkg. Unit CBM</div>
                </div>
              </div>

              {/* Quotations Table Toolbar */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
                  <select
                    style={{
                      padding: "6px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      color: "#334155",
                    }}
                  >
                    <option value="10">10 items</option>
                    <option value="25">25 items</option>
                    <option value="50">50 items</option>
                  </select>

                  <SelectField
                    value={quotationSupplierFilter}
                    onChange={(val) => setQuotationSupplierFilter(val)}
                    style={{ minWidth: "180px" }}
                    triggerStyle={{
                      padding: "6px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      color: "#334155",
                    }}
                  >
                    <option value="">All Suppliers</option>
                    {quotationSuppliers.map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </SelectField>
                </div>

                <div style={{ position: "relative", width: "240px", maxWidth: "100%" }}>
                  <span style={{ position: "absolute", left: "10px", top: "7px", color: "#94a3b8", fontSize: "13px" }}>🔍</span>
                  <input
                    type="text"
                    placeholder="Search here..."
                    value={quotationSearch}
                    onChange={(e) => setQuotationSearch(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "6px 10px 6px 30px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      outline: "none",
                    }}
                  />
                </div>
              </div>

              {/* Quotations Table */}
              <div style={{ overflowX: "auto", overflowY: "visible", border: "1px solid #e2e8f0", borderRadius: "8px", flex: 1, minHeight: "420px", display: "flex", flexDirection: "column", width: "100%", maxWidth: "100%" }}>
                <table style={{ borderCollapse: "collapse", width: "100%", minWidth: "750px", fontSize: "13px" }}>
                  <thead>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                      <th style={thStyle}>QT. No.</th>
                      <th style={thStyle}>Supplier</th>
                      <th style={thStyle}>Quantity</th>
                      <th style={thStyle}>Unit Price</th>
                      <th style={thStyle}>Total Cost</th>
                      <th style={thStyle}>Exp. Receiving</th>
                      <th style={thStyle}>T&C</th>
                      <th style={thStyle}>Status</th>
                      <th style={{ ...thStyle, textAlign: "right" }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {loadingQuotes ? (
                      <InquiriesItemsSkeletonRows count={3} />
                    ) : filteredQuotations.length === 0 ? (
                      <tr>
                        <td colSpan={9} style={{ padding: "48px 16px", textAlign: "center", color: "#94a3b8" }}>
                          <div style={{ fontSize: "14px", fontWeight: 600, color: "#64748b", marginBottom: "6px" }}>
                            No quotations received yet
                          </div>
                          <div style={{ fontSize: "12.5px" }}>
                            Click <strong style={{ color: "#3b82f6" }}>+ Add Quotation</strong> to record a supplier's quote or <strong style={{ color: "#d97706" }}>⚡ Request Quotation</strong> to dispatch an RFQ.
                          </div>
                        </td>
                      </tr>
                    ) : (
                      filteredQuotations.map((quote) => {
                        const currCode = (quote.currency || "CNY").toUpperCase();
                        const currSymbol = currCode === "USD" ? "$" : currCode === "INR" ? "₹" : currCode === "EUR" ? "€" : "¥";
                        const rateToUsd = currCode === "USD" ? 1 : currCode === "INR" ? 83.5 : currCode === "EUR" ? 0.92 : 7.25;
                        const usdAmount = Number((Number(quote.total_cost || 0) / rateToUsd).toFixed(2)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                        const isQuoteApproved = quote.status === "approved";
                        const isActionOpen = activeActionMenuId === quote.id;

                        return (
                          <tr key={quote.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ ...tdStyle, fontWeight: 600, color: "#1e293b" }}>
                              {quote.quote_number}
                            </td>
                            <td style={{ ...tdStyle, fontWeight: 600, color: "#0f172a" }}>
                              {quote.supplier_name || "Supplier"}
                            </td>
                            <td style={tdStyle}>{quote.quantity}</td>
                            <td style={{ ...tdStyle, fontWeight: 600 }}>
                              {currSymbol}{quote.unit_price}
                            </td>
                            <td style={tdStyle}>
                              <div style={{ fontWeight: 700, color: "#0f172a" }}>
                                {currSymbol}{quote.total_cost.toLocaleString()}
                              </div>
                              <div style={{ fontSize: "11px", color: "#2563eb" }}>
                                ${usdAmount} {quote.currency !== "USD" && <span style={{ color: "#94a3b8" }}>Inclusive Tax</span>}
                              </div>
                            </td>
                            <td style={tdStyle}>
                              {quote.expected_receiving_date || "—"}
                            </td>
                            <td style={tdStyle}>
                              <button
                                type="button"
                                onClick={() => setViewTermsTarget(quote)}
                                style={{
                                  background: "none",
                                  border: "none",
                                  color: "#0284c7",
                                  fontSize: "12.5px",
                                  fontWeight: 600,
                                  cursor: "pointer",
                                  display: "flex",
                                  alignItems: "center",
                                  gap: "4px",
                                }}
                              >
                                👁️ View
                              </button>
                            </td>
                            <td style={tdStyle}>
                              <span
                                style={{
                                  padding: "3px 10px",
                                  borderRadius: "12px",
                                  fontSize: "11.5px",
                                  fontWeight: 600,
                                  background: isQuoteApproved ? "#dcfce7" : quote.status === "rejected" ? "#fee2e2" : "#fef3c7",
                                  color: isQuoteApproved ? "#15803d" : quote.status === "rejected" ? "#b91c1c" : "#b45309",
                                  border: `1px solid ${isQuoteApproved ? "#bbf7d0" : quote.status === "rejected" ? "#fca5a5" : "#fde68a"
                                    }`,
                                }}
                              >
                                {statusLabel(quote.status)}
                              </span>
                            </td>
                            <td style={{ ...tdStyle, textAlign: "right", position: "relative" }}>
                              <button
                                type="button"
                                onClick={() => setActiveActionMenuId(isActionOpen ? null : quote.id)}
                                style={{
                                  background: isActionOpen ? "#e2e8f0" : "#f8fafc",
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "6px",
                                  padding: "4px 8px",
                                  cursor: "pointer",
                                  fontSize: "14px",
                                  transition: "all 0.15s ease",
                                }}
                              >
                                ⋮
                              </button>

                              {/* Click-away backdrop to close menu when clicking anywhere */}
                              {isActionOpen && (
                                <>
                                  <div
                                    style={{
                                      position: "fixed",
                                      inset: 0,
                                      zIndex: 998,
                                      background: "transparent",
                                    }}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setActiveActionMenuId(null);
                                    }}
                                  />
                                  <div
                                    style={{
                                      position: "absolute",
                                      right: "0px",
                                      top: "34px",
                                      background: "#ffffff",
                                      borderRadius: "10px",
                                      boxShadow: "0 10px 30px -5px rgba(0, 0, 0, 0.18), 0 0 0 1px rgba(0, 0, 0, 0.06)",
                                      zIndex: 999,
                                      width: "155px",
                                      display: "flex",
                                      flexDirection: "column",
                                      padding: "6px",
                                      gap: "2px",
                                      textAlign: "left",
                                      animation: "fadeIn 0.12s ease-out",
                                    }}
                                  >
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setViewTermsTarget(quote);
                                        setActiveActionMenuId(null);
                                      }}
                                      style={{
                                        padding: "8px 12px",
                                        background: "none",
                                        border: "none",
                                        borderRadius: "6px",
                                        textAlign: "left",
                                        fontSize: "13px",
                                        cursor: "pointer",
                                        color: "#334155",
                                        fontWeight: 500,
                                        display: "flex",
                                        alignItems: "center",
                                        gap: "8px",
                                      }}
                                      onMouseEnter={(e) => (e.currentTarget.style.background = "#f1f5f9")}
                                      onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
                                    >
                                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                                        <circle cx="12" cy="12" r="3" />
                                      </svg>
                                      View Details
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditQuoteTarget(quote);
                                        setActiveActionMenuId(null);
                                      }}
                                      style={{
                                        padding: "8px 12px",
                                        background: "none",
                                        border: "none",
                                        borderRadius: "6px",
                                        textAlign: "left",
                                        fontSize: "13px",
                                        cursor: "pointer",
                                        color: "#4338ca",
                                        fontWeight: 600,
                                        display: "flex",
                                        alignItems: "center",
                                        gap: "8px",
                                      }}
                                      onMouseEnter={(e) => (e.currentTarget.style.background = "#eef2ff")}
                                      onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
                                    >
                                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                                        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                                      </svg>
                                      Edit Quote
                                    </button>
                                    {quote.status !== "approved" && (
                                      <button
                                        type="button"
                                        onClick={() => handleApproveQuote(quote)}
                                        style={{
                                          padding: "8px 12px",
                                          background: "none",
                                          border: "none",
                                          borderRadius: "6px",
                                          textAlign: "left",
                                          fontSize: "13px",
                                          cursor: "pointer",
                                          color: "#16a34a",
                                          fontWeight: 600,
                                          display: "flex",
                                          alignItems: "center",
                                          gap: "8px",
                                        }}
                                        onMouseEnter={(e) => (e.currentTarget.style.background = "#f0fdf4")}
                                        onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
                                      >
                                        ✓ Approve
                                      </button>
                                    )}
                                    {quote.status !== "rejected" && (
                                      <button
                                        type="button"
                                        onClick={() => handleRejectQuote(quote)}
                                        style={{
                                          padding: "8px 12px",
                                          background: "none",
                                          border: "none",
                                          borderRadius: "6px",
                                          textAlign: "left",
                                          fontSize: "13px",
                                          cursor: "pointer",
                                          color: "#dc2626",
                                          fontWeight: 500,
                                          display: "flex",
                                          alignItems: "center",
                                          gap: "8px",
                                        }}
                                        onMouseEnter={(e) => (e.currentTarget.style.background = "#fef2f2")}
                                        onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
                                      >
                                        ✕ Reject
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => {
                                        alert(`Create PO initiated for quote ${quote.quote_number}`);
                                        setActiveActionMenuId(null);
                                      }}
                                      style={{
                                        padding: "8px 12px",
                                        background: "none",
                                        border: "none",
                                        borderRadius: "6px",
                                        textAlign: "left",
                                        fontSize: "13px",
                                        cursor: "pointer",
                                        color: "#2563eb",
                                        fontWeight: 600,
                                        borderTop: "1px solid #f1f5f9",
                                        marginTop: "4px",
                                        paddingTop: "8px",
                                        display: "flex",
                                        alignItems: "center",
                                        gap: "8px",
                                      }}
                                      onMouseEnter={(e) => (e.currentTarget.style.background = "#eff6ff")}
                                      onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
                                    >
                                      📄 Create PO
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteQuote(quote)}
                                      style={{
                                        padding: "8px 12px",
                                        background: "none",
                                        border: "none",
                                        borderRadius: "6px",
                                        textAlign: "left",
                                        fontSize: "13px",
                                        cursor: "pointer",
                                        color: "#dc2626",
                                        fontWeight: 600,
                                        borderTop: "1px solid #f1f5f9",
                                        marginTop: "2px",
                                        paddingTop: "8px",
                                        display: "flex",
                                        alignItems: "center",
                                        gap: "8px",
                                      }}
                                      onMouseEnter={(e) => (e.currentTarget.style.background = "#fef2f2")}
                                      onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
                                    >
                                      🗑️ Delete Quote
                                    </button>
                                  </div>
                                </>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <div style={{ padding: "40px 20px", textAlign: "center", color: "#94a3b8" }}>
              Please select a product from the left list to view its quotations.
            </div>
          )}
        </div>
      </div>

      {/* ---------------- DRAWERS & MODALS ---------------- */}

      {/* 1. Add Quotation Drawer (Image 4) */}
      {addQuoteOpen && selectedItem && (
        <AddQuotationDrawer
          item={selectedItem}
          onClose={() => setAddQuoteOpen(false)}
          onCreated={() => {
            setAddQuoteOpen(false);
            if (selectedItem.id) void loadQuotations(selectedItem.id);
            void load();
          }}
          onError={onError}
        />
      )}

      {/* 2. Request Quotation Drawer (Single Item) */}
      {rfqOpen && selectedItem && (
        <RequestQuotationDrawer
          inquiryId={inquiryId}
          consignmentCode={inquiry?.consignment_code || undefined}
          item={selectedItem}
          onClose={() => setRfqOpen(false)}
          onDispatched={() => {
            setRfqOpen(false);
            void load();
          }}
          onError={onError}
        />
      )}

      {/* 2.1 Bulk Request Quotation Drawer (All Items in Consignment) */}
      {bulkRfqOpen && (
        <BulkRequestQuotationDrawer
          inquiryId={inquiryId}
          consignmentCode={inquiry?.consignment_code || undefined}
          items={items}
          onClose={() => setBulkRfqOpen(false)}
          onDispatched={() => {
            setBulkRfqOpen(false);
            void load();
          }}
          onError={onError}
        />
      )}

      {/* 3. View Terms & Quotation Modal */}
      {viewTermsTarget && (
        <QuotationTermsModal quote={viewTermsTarget} onClose={() => setViewTermsTarget(null)} />
      )}

      {/* 3.1 Edit Quotation Modal */}
      {editQuoteTarget && (
        <EditQuotationModal
          quote={editQuoteTarget}
          onClose={() => setEditQuoteTarget(null)}
          onSaved={() => {
            setEditQuoteTarget(null);
            if (selectedItem?.id) void loadQuotations(selectedItem.id);
            void load();
          }}
          onError={onError}
        />
      )}

      {/* 4. Product Info Modal */}
      {productInfoTarget && (
        <ProductInfoModal item={productInfoTarget} onClose={() => setProductInfoTarget(null)} />
      )}

      {/* 5. Add Product Line Item Modal */}
      {addOpen && (
        <AddItemModal
          defaultBuyerId={inquiry?.buyer_id || buyerId}
          defaultConsignmentCodeId={inquiry?.consignment_code_id}
          onClose={() => setAddOpen(false)}
          onSaved={() => {
            setAddOpen(false);
            void load();
          }}
          onError={onError}
        />
      )}

      {/* 6. Edit Qty Inline Modal */}
      {editQtyItem && (
        <div style={{ position: "fixed", inset: 0, zIndex: 100020, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div style={{ position: "absolute", inset: 0, background: "rgba(15,23,42,0.4)" }} onClick={() => setEditQtyItem(null)} />
          <div style={{ position: "relative", width: "320px", background: "#ffffff", borderRadius: "10px", padding: "20px", boxShadow: "0 20px 40px rgba(0,0,0,0.2)" }}>
            <h4 style={{ margin: "0 0 12px 0", fontSize: "15px", color: "#0f172a" }}>Edit Product Quantity</h4>
            <input
              type="number"
              min={0.01}
              step="any"
              value={editQtyItem.qty}
              onChange={(e) => setEditQtyItem({ ...editQtyItem, qty: parseFloat(e.target.value) || 0 })}
              style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "14px", marginBottom: "14px" }}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button type="button" onClick={() => setEditQtyItem(null)} className="btn btn-secondary" style={{ padding: "6px 12px", fontSize: "12.5px" }}>Cancel</button>
              <button
                type="button"
                onClick={() => {
                  const itm = items.find((x) => x.id === editQtyItem.id);
                  if (itm) handleQuantitySave(itm, editQtyItem.qty);
                }}
                className="btn btn-primary"
                style={{ padding: "6px 14px", fontSize: "12.5px" }}
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 7. Shift Item Modal */}
      {shiftTarget && (
        <ShiftItemModal
          buyerId={buyerId}
          item={shiftTarget}
          onClose={() => setShiftTarget(null)}
          onShifted={() => {
            setShiftTarget(null);
            void load();
          }}
          onError={onError}
        />
      )}

      {/* 8. Procurement Remarks Modal */}
      {remarksTarget && (
        <ProcurementRemarksModal
          inquiryId={inquiryId}
          item={remarksTarget}
          onClose={() => setRemarksTarget(null)}
          onSaved={() => {
            setRemarksTarget(null);
            void load();
          }}
          onError={onError}
        />
      )}

      {/* 9. Column Mapping Wizard Modal (from ImpExpDropdown) */}
      {wizardPending && (
        <WizardModal
          file={wizardPending.file}
          rows={wizardPending.rows}
          sheetColumns={wizardPending.sheetColumns}
          apiBase={`/inquiries/${inquiryId}/items`}
          entityName="inquiry"
          importHeaders={INQUIRY_ITEM_IMPORT_HEADERS}
          onClose={() => setWizardPending(null)}
          onComplete={(summary) => {
            setWizardPending(null);
            setImportFile(null);
            if (importFileInputRef.current) importFileInputRef.current.value = "";
            if (summary) {
              setImportSummary(summary);
            }
            void load(false);
          }}
          onError={(msg) => {
            setImportError(msg);
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Drawers & Sub-Modals for Quotations & RFQs                          */
/* ------------------------------------------------------------------ */

function AddQuotationDrawer({
  item,
  onClose,
  onCreated,
  onError,
}: {
  item: InquiryItem;
  onClose: () => void;
  onCreated: () => void;
  onError: (err: unknown) => void;
}) {
  const [supplierId, setSupplierId] = useState("");
  const [quantity, setQuantity] = useState(String(item.quantity || 100));
  const [unitPrice, setUnitPrice] = useState("");
  const [totalCost, setTotalCost] = useState("");
  const [expDate, setExpDate] = useState("");
  const [terms, setTerms] = useState("");
  const [remark, setRemark] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const [productMeta, setProductMeta] = useState<{
    categoryId?: string;
    categoryName?: string;
    subCategoryId?: string;
    subCategoryName?: string;
  } | null>(null);
  const [supplierFilterScope, setSupplierFilterScope] = useState<"sub_category" | "category" | "all">("sub_category");

  useEffect(() => {
    if (!item.product_id) return;
    let isMounted = true;
    (async () => {
      try {
        const { data: prod } = await apiGet<any>(`/masters/products/${item.product_id}`);
        if (!prod || !isMounted) return;

        let catName = "";
        let subCatName = "";

        if (prod.category_id) {
          try {
            const { data: cat } = await apiGet<any>(`/masters/product-categories/${prod.category_id}`);
            catName = cat?.name || "";
          } catch {
            /* ignore */
          }
        }

        if (prod.sub_category_id) {
          try {
            const { data: subCat } = await apiGet<any>(`/masters/product-sub-categories/${prod.sub_category_id}`);
            subCatName = subCat?.name || "";
          } catch {
            /* ignore */
          }
        }

        if (!isMounted) return;
        setProductMeta({
          categoryId: prod.category_id || undefined,
          categoryName: catName,
          subCategoryId: prod.sub_category_id || undefined,
          subCategoryName: subCatName,
        });

        if (prod.sub_category_id) {
          setSupplierFilterScope("sub_category");
        } else if (prod.category_id) {
          setSupplierFilterScope("category");
        } else {
          setSupplierFilterScope("all");
        }
      } catch {
        /* ignore */
      }
    })();
    return () => {
      isMounted = false;
    };
  }, [item.product_id]);

  // Auto calculate total cost when qty or unit price changes
  const handleUnitPriceChange = (val: string) => {
    setUnitPrice(val);
    const q = parseFloat(quantity);
    const u = parseFloat(val);
    if (!isNaN(q) && !isNaN(u)) {
      setTotalCost((q * u).toFixed(2));
    }
  };

  const fetchSuppliers = useCallback(
    async (term: string) => {
      try {
        let url = `/suppliers?search=${encodeURIComponent(term)}&page_size=100&sort_by=company_name&sort_order=asc`;
        if (supplierFilterScope === "sub_category" && productMeta?.subCategoryId) {
          url += `&sub_category_id=${productMeta.subCategoryId}`;
        } else if (supplierFilterScope === "category" && productMeta?.categoryId) {
          url += `&category_id=${productMeta.categoryId}`;
        }
        const res = await apiGet<any>(url);
        const list = Array.isArray(res.data) ? res.data : res.data?.data || [];
        return list.map((s: any) => ({ value: s.id, label: s.company_name || s.name || "Supplier" }));
      } catch {
        return [];
      }
    },
    [supplierFilterScope, productMeta]
  );

  const fetchSupplierLabel = useCallback(async (id: string) => {
    try {
      const res = await apiGet<any>(`/suppliers/${id}`);
      return res.data?.company_name || res.data?.name || id;
    } catch {
      return id;
    }
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!supplierId) errs.supplier = "Supplier is required";
    if (!unitPrice || parseFloat(unitPrice) <= 0) errs.unitPrice = "Valid unit price is required";
    if (!totalCost || parseFloat(totalCost) <= 0) errs.totalCost = "Total cost is required";

    if (Object.keys(errs).length > 0) {
      setErrors(errs);
      return;
    }

    setSubmitting(true);
    try {
      await apiPost(`/inquiries/items/${item.id}/quotations`, {
        supplier_id: supplierId,
        quantity: parseFloat(quantity) || item.quantity,
        unit_price: parseFloat(unitPrice),
        total_cost: parseFloat(totalCost),
        currency: "CNY",
        expected_receiving_date: expDate || null,
        terms_and_conditions: terms.trim() || null,
        remarks: remark.trim() || null,
      });
      onCreated();
    } catch (err) {
      onError(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 100010, display: "flex", justifyContent: "flex-end" }}>
      <div style={{ position: "absolute", inset: 0, background: "rgba(15,23,42,0.45)", backdropFilter: "blur(2px)" }} onClick={onClose} />
      <div
        style={{
          position: "relative",
          width: "480px",
          maxWidth: "92vw",
          height: "100%",
          background: "#ffffff",
          boxShadow: "-10px 0 30px rgba(0,0,0,0.15)",
          display: "flex",
          flexDirection: "column",
          overflowY: "auto",
        }}
      >
        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "18px 24px", borderBottom: "1px solid #e2e8f0" }}>
          <h3 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: "#0f172a" }}>Add Quotation</h3>
          <button type="button" onClick={onClose} style={{ background: "none", border: "none", fontSize: "18px", cursor: "pointer", color: "#64748b" }}>✕</button>
        </div>

        {/* Content */}
        <form onSubmit={handleSubmit} style={{ padding: "20px 24px", display: "flex", flexDirection: "column", gap: "16px", flex: 1 }}>
          {/* Selected Product Card */}
          <div>
            <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "6px" }}>Products</label>
            <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>
                  {item.product_name || item.product_name_tally}
                </div>
                <div style={{ fontSize: "12px", color: "#64748b" }}>
                  {item.product_code ? `#${item.product_code}` : "—"}
                  {productMeta?.subCategoryName && ` • ${productMeta.subCategoryName}`}
                  {!productMeta?.subCategoryName && productMeta?.categoryName && ` • ${productMeta.categoryName}`}
                </div>
              </div>
              <div style={{ fontSize: "13px", fontWeight: 600, color: "#334155" }}>
                Qty: {item.quantity}
              </div>
            </div>
          </div>

          {/* Supplier Dropdown */}
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#334155" }}>
                Supplier *
              </label>
            </div>

            {/* Filter Pills: Sub-Category / Category / All Suppliers */}
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: "8px" }}>
              {productMeta?.subCategoryId && (
                <button
                  type="button"
                  onClick={() => setSupplierFilterScope("sub_category")}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "16px",
                    border: "none",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                    background: supplierFilterScope === "sub_category" ? "#0061f2" : "#f1f5f9",
                    color: supplierFilterScope === "sub_category" ? "#ffffff" : "#475569",
                    boxShadow: supplierFilterScope === "sub_category" ? "0 2px 4px rgba(0,97,242,0.25)" : "none",
                    transition: "all 0.15s ease",
                  }}
                >
                  🎯 Sub-Category: {productMeta.subCategoryName || "Sub-Category"}
                </button>
              )}

              {productMeta?.categoryId && (
                <button
                  type="button"
                  onClick={() => setSupplierFilterScope("category")}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "16px",
                    border: "none",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                    background: supplierFilterScope === "category" ? "#0061f2" : "#f1f5f9",
                    color: supplierFilterScope === "category" ? "#ffffff" : "#475569",
                    boxShadow: supplierFilterScope === "category" ? "0 2px 4px rgba(0,97,242,0.25)" : "none",
                    transition: "all 0.15s ease",
                  }}
                >
                  📁 Category: {productMeta.categoryName || "Category"}
                </button>
              )}

              <button
                type="button"
                onClick={() => setSupplierFilterScope("all")}
                style={{
                  padding: "4px 10px",
                  borderRadius: "16px",
                  border: "none",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                  background: supplierFilterScope === "all" ? "#0061f2" : "#f1f5f9",
                  color: supplierFilterScope === "all" ? "#ffffff" : "#475569",
                  boxShadow: supplierFilterScope === "all" ? "0 2px 4px rgba(0,97,242,0.25)" : "none",
                  transition: "all 0.15s ease",
                }}
              >
                🌐 All Suppliers
              </button>
            </div>

            <SearchableDropdown
              key={`add-quote-sup-${supplierFilterScope}-${productMeta?.subCategoryId || ""}-${productMeta?.categoryId || ""}`}
              value={supplierId || null}
              onChange={(val) => {
                setSupplierId(val || "");
                setErrors((prev) => ({ ...prev, supplier: "" }));
              }}
              fetchOptions={fetchSuppliers}
              fetchLabelForValue={fetchSupplierLabel}
              placeholder={
                supplierFilterScope === "sub_category" && productMeta?.subCategoryName
                  ? `-- Select ${productMeta.subCategoryName} Supplier --`
                  : supplierFilterScope === "category" && productMeta?.categoryName
                    ? `-- Select ${productMeta.categoryName} Supplier --`
                    : "Search or Select Supplier..."
              }
              hasError={Boolean(errors.supplier)}
            />
            {errors.supplier && <div style={{ color: "#ef4444", fontSize: "11.5px", marginTop: "3px" }}>⚠️ {errors.supplier}</div>}
          </div>

          {/* Quantity, Unit Price, Total Cost */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "10px" }}>
            <div>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "4px" }}>Quantity</label>
              <input
                type="number"
                min={1}
                value={quantity}
                onChange={(e) => {
                  setQuantity(e.target.value);
                  const q = parseFloat(e.target.value);
                  const u = parseFloat(unitPrice);
                  if (!isNaN(q) && !isNaN(u)) setTotalCost((q * u).toFixed(2));
                }}
                style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
              />
            </div>
            <div>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>*Unit Price (¥)</label>
              <input
                type="number"
                step="any"
                placeholder="28"
                value={unitPrice}
                onChange={(e) => handleUnitPriceChange(e.target.value)}
                style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: errors.unitPrice ? "1.5px solid #ef4444" : "1px solid #cbd5e1", fontSize: "13px" }}
              />
            </div>
            <div>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>*Total Cost (¥)</label>
              <input
                type="number"
                step="any"
                placeholder="300"
                value={totalCost}
                onChange={(e) => setTotalCost(e.target.value)}
                style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: errors.totalCost ? "1.5px solid #ef4444" : "1px solid #cbd5e1", fontSize: "13px", fontWeight: 600 }}
              />
            </div>
          </div>

          {/* Expected Receiving Date */}
          <div>
            <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
              *Expected Receiving
            </label>
            <input
              type="date"
              min={new Date().toISOString().split("T")[0]}
              value={expDate}
              onChange={(e) => setExpDate(e.target.value)}
              style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
            />
          </div>

          {/* T&C */}
          <div>
            <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "4px" }}>T&C</label>
            <textarea
              rows={2}
              placeholder="Enter terms and conditions..."
              value={terms}
              onChange={(e) => setTerms(e.target.value)}
              style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", resize: "vertical" }}
            />
          </div>

          {/* Remark */}
          <div>
            <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "4px" }}>Remark</label>
            <textarea
              rows={2}
              placeholder="Add any internal procurement remarks..."
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
              style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", resize: "vertical" }}
            />
          </div>

          {/* Submit Button */}
          <div style={{ marginTop: "auto", paddingTop: "16px" }}>
            <button
              type="submit"
              disabled={submitting}
              style={{
                width: "100%",
                padding: "10px",
                background: "#2563eb",
                color: "#ffffff",
                border: "none",
                borderRadius: "8px",
                fontSize: "14px",
                fontWeight: 700,
                cursor: submitting ? "not-allowed" : "pointer",
                boxShadow: "0 2px 6px rgba(37,99,235,0.25)",
              }}
            >
              {submitting ? "Submitting..." : "Submit"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function RequestQuotationDrawer({
  inquiryId,
  consignmentCode,
  item,
  onClose,
  onDispatched,
  onError,
}: {
  inquiryId: string;
  consignmentCode?: string;
  item: InquiryItem;
  onClose: () => void;
  onDispatched: () => void;
  onError: (err: unknown) => void;
}) {
  const [expDate, setExpDate] = useState("");
  const [supplierType, setSupplierType] = useState<"all" | "selected">("all");
  const [selectedSupplierIds, setSelectedSupplierIds] = useState<string[]>([]);
  const [note, setNote] = useState(item.product_specs_remarks || "");
  const [submitting, setSubmitting] = useState(false);
  const [dispatchedResult, setDispatchedResult] = useState<any | null>(null);

  // Dispatch Channel: 'all' (Email + WeChat) vs 'email' (Email Only) vs 'wechat' (WeChat Only)
  const [channelMode, setChannelMode] = useState<"all" | "email" | "wechat">("all");

  // Send Mode: 'auto' (Automatic Send) vs 'draft' (Draft & Preview)
  const [sendMode, setSendMode] = useState<"auto" | "draft">("auto");
  const [resolvedSuppliers, setResolvedSuppliers] = useState<{ id: string; name: string; emails: string[]; wechat: string }[]>([]);
  const [showAllMatchedSuppliers, setShowAllMatchedSuppliers] = useState(false);
  const [customRecipientEmails, setCustomRecipientEmails] = useState<string>("");
  const [customRecipientWechat, setCustomRecipientWechat] = useState<string>("");
  const [customSubject, setCustomSubject] = useState<string>("");
  const [customBody, setCustomBody] = useState<string>("");
  const [loadingEmails, setLoadingEmails] = useState(false);
  const [loadingLastPurchase, setLoadingLastPurchase] = useState(false);

  const [productMeta, setProductMeta] = useState<{
    categoryId?: string;
    categoryName?: string;
    subCategoryId?: string;
    subCategoryName?: string;
  } | null>(null);

  const fetchSupplierOptions = useCallback(async (term: string) => {
    try {
      let url = `/suppliers?page_size=100&sort_by=company_name&sort_order=asc`;
      if (term && term.trim()) {
        url += `&search=${encodeURIComponent(term.trim())}`;
      }
      const res = await apiGet<any>(url);
      const list = Array.isArray(res.data) ? res.data : res.data?.items || res.data?.data || [];
      return list.map((s: any) => ({ value: s.id, label: s.company_name || s.name || "Supplier" }));
    } catch {
      return [];
    }
  }, []);

  const fetchSupplierLabel = useCallback(async (id: string) => {
    try {
      const res = await apiGet<any>(`/suppliers/${id}`);
      return res.data?.company_name || res.data?.name || id;
    } catch {
      return id;
    }
  }, []);

  // Fetch product metadata & resolve matching suppliers
  useEffect(() => {
    if (!item.product_id) return;
    let isMounted = true;
    (async () => {
      setLoadingEmails(true);
      try {
        const { data: prod } = await apiGet<any>(`/masters/products/${item.product_id}`);
        if (!prod || !isMounted) return;

        let catName = "";
        let subCatName = "";

        if (prod.category_id) {
          try {
            const { data: cat } = await apiGet<any>(`/masters/product-categories/${prod.category_id}`);
            catName = cat?.name || "";
          } catch {}
        }

        if (prod.sub_category_id) {
          try {
            const { data: subCat } = await apiGet<any>(`/masters/product-sub-categories/${prod.sub_category_id}`);
            subCatName = subCat?.name || "";
          } catch {}
        }

        if (isMounted) {
          setProductMeta({
            categoryId: prod.category_id || undefined,
            categoryName: catName,
            subCategoryId: prod.sub_category_id || undefined,
            subCategoryName: subCatName,
          });
        }

        if (supplierType === "selected") {
          if (selectedSupplierIds.length === 0) {
            if (isMounted) {
              setResolvedSuppliers([]);
              setCustomRecipientEmails("");
              setCustomRecipientWechat("");
            }
            return;
          }
          const list: { id: string; name: string; emails: string[]; wechat: string }[] = [];
          for (const sid of selectedSupplierIds) {
            try {
              const { data: s } = await apiGet<any>(`/suppliers/${sid}`);
              if (s) {
                const rawEmails = Array.isArray(s.emails) ? s.emails : [];
                const ems: string[] = rawEmails
                  .map((e: any) => (typeof e === "string" ? e : e?.email || "").trim())
                  .filter((e: string) => e && e.includes("@"));
                const wechatNum = (s.contact_wechat_number || s.wechat_number || s.phone || "").trim();
                list.push({ id: s.id, name: s.company_name || s.name || "Supplier", emails: ems, wechat: wechatNum });
              }
            } catch {}
          }
          if (isMounted) {
            setResolvedSuppliers(list);
            const allEms = Array.from(new Set(list.flatMap((x) => x.emails)));
            setCustomRecipientEmails(allEms.join(", "));
            const allWcs = Array.from(new Set(list.map((x) => x.wechat).filter(Boolean)));
            setCustomRecipientWechat(allWcs.join(", "));
          }
        } else {
          // "all" matching suppliers
          const { data: sups } = await apiGet<any>("/suppliers?page_size=200");
          const supList = Array.isArray(sups) ? sups : sups?.data || [];

          const matchingSupStubs = supList.filter((s: any) => {
            if (s.is_active === false) return false;
            const supCatIds = (s.category_ids || []).map((id: any) => String(id));
            const supSubCatIds = (s.sub_category_ids || []).map((id: any) => String(id));

            if (!prod.category_id && !prod.sub_category_id) return true;

            const catMatch = prod.category_id && supCatIds.includes(String(prod.category_id));
            const subCatMatch = prod.sub_category_id && supSubCatIds.includes(String(prod.sub_category_id));
            return catMatch || subCatMatch;
          });

          const list: { id: string; name: string; emails: string[]; wechat: string }[] = [];
          for (const stub of matchingSupStubs) {
            try {
              const { data: s } = await apiGet<any>(`/suppliers/${stub.id}`);
              if (s) {
                const rawEmails = Array.isArray(s.emails) ? s.emails : [];
                const ems: string[] = rawEmails
                  .map((e: any) => (typeof e === "string" ? e : e?.email || "").trim())
                  .filter((e: string) => e && e.includes("@"));
                const wechatNum = (s.contact_wechat_number || s.wechat_number || s.phone || "").trim();
                list.push({ id: s.id, name: s.company_name || s.name || "Supplier", emails: ems, wechat: wechatNum });
              }
            } catch {}
          }

          if (isMounted) {
            setResolvedSuppliers(list);
            const allEms = Array.from(new Set(list.flatMap((x) => x.emails)));
            setCustomRecipientEmails(allEms.join(", "));
            const allWcs = Array.from(new Set(list.map((x) => x.wechat).filter(Boolean)));
            setCustomRecipientWechat(allWcs.join(", "));
          }
        }
      } catch {
        if (isMounted) {
          setResolvedSuppliers([]);
          setCustomRecipientEmails("");
          setCustomRecipientWechat("");
        }
      } finally {
        if (isMounted) setLoadingEmails(false);
      }
    })();
    return () => {
      isMounted = false;
    };
  }, [item.product_id, supplierType, selectedSupplierIds]);

  // Auto-generate template text for the draft (keyed on stable primitive fields so 15s polling never wipes user edits)
  const itemProductName = item.product_name || item.product_name_tally || "Product";
  const itemProductCode = item.product_code || "";
  const itemQuantity = item.quantity;
  useEffect(() => {
    const codeTag = consignmentCode ? `[#${consignmentCode}]` : "";
    const pName = itemProductName;
    const pCode = itemProductCode ? ` (#${itemProductCode})` : "";
    setCustomSubject(`${codeTag} Request for Quotation: ${pName}${pCode} - Yinglima Procurement Team`);

    const pDate = expDate || "Earliest Possible";
    const pNotes = note.trim() ? `\n• General Notes / Specifications: ${note.trim()}` : "";

    const defaultBodyText = `Dear Valued Partner,\n\nWe are from Yinglima Procurement Team. We are requesting your best competitive quotation and delivery lead times for:\n\n• Product: ${pName}${pCode}\n• Target Quantity: ${itemQuantity} units\n• Target Delivery Date: ${pDate}${pNotes}\n\nPlease reply directly to this email or WeChat message with:\n1. Unit Price (CNY / USD / INR / EUR)\n2. Earliest Production / Delivery Lead Time\n3. Payment Terms & Price Terms (Ex-Factory / FOB, Deposit %)\n\nYou can reply directly to this message or attach your official quotation PDF / sheet.\n\nBest regards,\nYinglima Procurement Team\nYinglima Packaging Machinery Co., Ltd.`;

    setCustomBody(defaultBodyText);
  }, [consignmentCode, item.id, itemProductName, itemProductCode, itemQuantity, expDate, note]);

  const handleViewLastPurchase = async () => {
    if (!item.product_id) {
      alert("No product ID available for this item.");
      return;
    }
    setLoadingLastPurchase(true);
    try {
      const res = await apiGet<any>(`/inquiries/products/${item.product_id}/last-purchase`);
      const data = res.data;
      if (data) {
        alert(
          `Last Purchase / Quotation Record:\n\n` +
          `• Product: ${item.product_name || item.product_name_tally || "Product"}\n` +
          `• Supplier: ${data.supplier_name}\n` +
          `• Quantity: ${data.quantity} units\n` +
          `• Unit Price: ¥${data.unit_price}\n` +
          `• Total Cost: ¥${data.total_cost.toLocaleString()} (${data.currency || "CNY"})\n` +
          `• Quote / Order No: ${data.quote_number || "N/A"}\n` +
          `• Date: ${data.date || "N/A"}\n` +
          `• Status: ${data.status}`
        );
      } else {
        alert(`No previous purchase or quotation records found for "${item.product_name || item.product_name_tally || "this product"}" yet.`);
      }
    } catch {
      alert("Could not retrieve previous purchase records for this product.");
    } finally {
      setLoadingLastPurchase(false);
    }
  };

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (supplierType === "selected" && selectedSupplierIds.length === 0) {
      alert("Please select at least one supplier.");
      return;
    }

    const recipientList = customRecipientEmails
      .split(",")
      .map((e) => e.trim())
      .filter((e) => e && e.includes("@"));

    const wechatList = customRecipientWechat
      .split(",")
      .map((w) => w.trim())
      .filter(Boolean);

    if (sendMode === "draft") {
      if (channelMode === "email" && recipientList.length === 0) {
        alert("Please provide at least one valid recipient supplier email in the draft fields.");
        return;
      }
      if (channelMode === "wechat" && wechatList.length === 0) {
        alert("Please provide at least one recipient WeChat number / User ID in the draft fields.");
        return;
      }
      if (channelMode === "all" && recipientList.length === 0 && wechatList.length === 0) {
        alert("Please provide at least one valid recipient supplier email or WeChat number in the draft fields.");
        return;
      }
    }

    const channelsToDispatch = channelMode === "all" ? ["email", "wechat"] : [channelMode];

    setSubmitting(true);
    try {
      const payload: any = {
        inquiry_item_ids: [item.id],
        expected_receiving_date: expDate || null,
        supplier_type: supplierType,
        supplier_ids: selectedSupplierIds,
        notes: note.trim() || null,
        channels: channelsToDispatch,
      };

      if (sendMode === "draft") {
        payload.custom_subject = customSubject.trim() || null;
        payload.custom_body = customBody.trim() || null;
        payload.custom_recipient_emails = recipientList;
        payload.custom_recipient_wechat_numbers = wechatList;
      }

      const res = await apiPost<any>(`/inquiries/${inquiryId}/bulk-rfqs`, payload);
      const payloadData = res.data?.data || res.data || {};
      setDispatchedResult(payloadData);
    } catch (err) {
      onError(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 100010, display: "flex", justifyContent: "flex-end" }}>
      <div style={{ position: "absolute", inset: 0, background: "rgba(15,23,42,0.45)", backdropFilter: "blur(2px)" }} onClick={onClose} />
      <div
        style={{
          position: "relative",
          width: "650px",
          maxWidth: "94vw",
          height: "100%",
          background: "#ffffff",
          boxShadow: "-10px 0 30px rgba(0,0,0,0.15)",
          display: "flex",
          flexDirection: "column",
          overflowY: "auto",
        }}
      >
        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "18px 24px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: "#0f172a" }}>
              Request Quotation
            </h3>
            <div style={{ fontSize: "12.5px", color: "#64748b", marginTop: "2px" }}>
              Consignment #{consignmentCode || "Inquiry"} • {item.product_name || item.product_name_tally || "Product"}
            </div>
          </div>
          <button type="button" onClick={onClose} style={{ background: "none", border: "none", fontSize: "18px", cursor: "pointer", color: "#64748b" }}>✕</button>
        </div>

        {dispatchedResult ? (
          /* Dispatched Confirmation Screen */
          <div style={{ padding: "24px", display: "flex", flexDirection: "column", gap: "18px" }}>
            <div style={{ background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "10px", padding: "16px 20px" }}>
              <div style={{ fontSize: "15px", fontWeight: 700, color: "#166534", display: "flex", alignItems: "center", gap: "8px" }}>
                <span>✓</span> RFQ Dispatched Successfully!
              </div>
              <p style={{ margin: "8px 0 0 0", fontSize: "13px", color: "#15803d", lineHeight: 1.5 }}>
                RFQ for <strong>{item.product_name || item.product_name_tally || "Product"}</strong> was dispatched via <strong>{dispatchedResult.channels?.join(" + ") || "Email & WeChat"}</strong> to <strong>{dispatchedResult.dispatched_count} supplier(s)</strong>.
              </p>
            </div>

            <div style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
              Dispatched Suppliers ({dispatchedResult.dispatched_suppliers?.length || 0}):
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", maxHeight: "260px", overflowY: "auto" }}>
              {dispatchedResult.dispatched_suppliers?.map((sup: any, idx: number) => (
                <div key={idx} style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 14px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: "13.5px", color: "#0f172a" }}>{sup.company_name}</div>
                    <div style={{ fontSize: "12px", color: "#64748b" }}>
                      {sup.emails && sup.emails.length > 0 && `📧 ${sup.emails.join(", ")}`}
                      {sup.wechat && ` • 💬 WeChat: ${sup.wechat}`}
                    </div>
                  </div>
                  <span style={{ fontSize: "11px", fontWeight: 700, background: "#dcfce7", color: "#166534", padding: "3px 8px", borderRadius: "12px" }}>
                    Dispatched 🚀
                  </span>
                </div>
              ))}
            </div>

            <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", padding: "12px 16px", fontSize: "12.5px", color: "#1e40af" }}>
              <strong>Two-Way Live Ingestion:</strong> When suppliers reply via WeChat or email with price offers, the AI extractor will parse their quotes and update your ERP table live!
            </div>

            <div style={{ marginTop: "auto", paddingTop: "12px" }}>
              <button
                type="button"
                onClick={() => {
                  onDispatched();
                  onClose();
                }}
                style={{
                  width: "100%",
                  padding: "10px",
                  background: "#2563eb",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "8px",
                  fontSize: "14px",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          /* Initial RFQ Form */
          <form onSubmit={handleSubmit} style={{ padding: "20px 24px", display: "flex", flexDirection: "column", gap: "16px", flex: 1 }}>
            {/* Selected Product Card */}
            <div>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "6px" }}>Product</label>
              <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div>
                  <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>
                    {item.product_name || item.product_name_tally || "Product"}
                  </div>
                  <div style={{ fontSize: "12px", color: "#64748b", marginTop: "2px" }}>
                    {item.product_code ? `#${item.product_code}` : "—"}
                    {productMeta?.subCategoryName && ` • ${productMeta.subCategoryName}`}
                    {!productMeta?.subCategoryName && productMeta?.categoryName && ` • ${productMeta.categoryName}`}
                  </div>
                </div>
                <div style={{ fontSize: "13px", fontWeight: 700, color: "#2563eb", background: "#eff6ff", border: "1px solid #bfdbfe", padding: "4px 10px", borderRadius: "6px" }}>
                  Qty: {item.quantity} units
                </div>
              </div>
              <div style={{ textAlign: "right", marginTop: "4px" }}>
                <button
                  type="button"
                  onClick={handleViewLastPurchase}
                  disabled={loadingLastPurchase}
                  style={{
                    background: "none",
                    border: "none",
                    color: "#2563eb",
                    fontSize: "12px",
                    cursor: loadingLastPurchase ? "wait" : "pointer",
                    textDecoration: "underline",
                  }}
                >
                  {loadingLastPurchase ? "Fetching..." : "📜 View Last Purchase Record"}
                </button>
              </div>
            </div>

            {/* Expected Receiving Date */}
            <div>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                Expected Receiving Date
              </label>
              <input
                type="date"
                min={new Date().toISOString().split("T")[0]}
                value={expDate}
                onChange={(e) => setExpDate(e.target.value)}
                style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
              />
            </div>

            {/* Suppliers Selection */}
            <div>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
                *Suppliers Type
              </label>
              <div style={{ display: "flex", gap: "20px" }}>
                <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "13px", cursor: "pointer", fontWeight: supplierType === "all" ? 600 : 400 }}>
                  <input
                    type="radio"
                    name="singleSupplierType"
                    value="all"
                    checked={supplierType === "all"}
                    onChange={() => setSupplierType("all")}
                  />
                  All Matching Suppliers (Category / Sub-Category)
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "13px", cursor: "pointer", fontWeight: supplierType === "selected" ? 600 : 400 }}>
                  <input
                    type="radio"
                    name="singleSupplierType"
                    value="selected"
                    checked={supplierType === "selected"}
                    onChange={() => setSupplierType("selected")}
                  />
                  Selected Suppliers
                </label>
              </div>

              {/* Compact Matched Suppliers Summary Box (Visible when supplierType === 'all') */}
              {supplierType === "all" && (
                <div
                  style={{
                    marginTop: "10px",
                    background: resolvedSuppliers.length > 0 ? "#f0fdf4" : "#fffbeb",
                    border: `1px solid ${resolvedSuppliers.length > 0 ? "#bbf7d0" : "#fef08a"}`,
                    borderRadius: "8px",
                    padding: "10px 12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div style={{ fontSize: "12px", fontWeight: 700, color: resolvedSuppliers.length > 0 ? "#166534" : "#854d0e", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span>{loadingEmails ? "⏳" : resolvedSuppliers.length > 0 ? "🎯" : "⚠️"}</span>
                      <span>
                        {loadingEmails
                          ? "Matching suppliers for this product..."
                          : resolvedSuppliers.length > 0
                            ? `${resolvedSuppliers.length} Supplier(s) Matched (${resolvedSuppliers.reduce((acc, s) => acc + s.emails.length, 0)} Emails, ${resolvedSuppliers.filter((s) => s.wechat).length} WeChat)`
                            : "No registered suppliers match this product category"}
                      </span>
                    </div>
                    {resolvedSuppliers.length > 3 && (
                      <button
                        type="button"
                        onClick={() => setShowAllMatchedSuppliers(!showAllMatchedSuppliers)}
                        style={{
                          background: "none",
                          border: "none",
                          color: "#2563eb",
                          fontSize: "11.5px",
                          fontWeight: 600,
                          cursor: "pointer",
                          textDecoration: "underline",
                        }}
                      >
                        {showAllMatchedSuppliers ? "Collapse" : `+${resolvedSuppliers.length - 3} more (View all)`}
                      </button>
                    )}
                  </div>

                  {resolvedSuppliers.length > 0 && (
                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        gap: "6px",
                        maxHeight: showAllMatchedSuppliers ? "120px" : "auto",
                        overflowY: showAllMatchedSuppliers ? "auto" : "visible",
                      }}
                    >
                      {(showAllMatchedSuppliers ? resolvedSuppliers : resolvedSuppliers.slice(0, 3)).map((s) => (
                        <span
                          key={s.id}
                          style={{
                            fontSize: "11px",
                            background: "#ffffff",
                            color: "#166534",
                            padding: "4px 8px",
                            borderRadius: "6px",
                            border: "1px solid #bbf7d0",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                          }}
                        >
                          <strong>🏢 {s.name}</strong>
                          {s.emails.length > 0 && (
                            <span style={{ color: "#15803d", fontSize: "10.5px" }}>📧 {s.emails.join(", ")}</span>
                          )}
                          {s.wechat && (
                            <span style={{ color: "#047857", fontSize: "10.5px", background: "#dcfce7", padding: "1px 4px", borderRadius: "4px" }}>
                              💬 {s.wechat}
                            </span>
                          )}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {supplierType === "selected" && (
              <div>
                <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "4px" }}>
                  Select Suppliers *
                </label>
                <SearchableDropdownMultiPanel
                  values={selectedSupplierIds}
                  onChange={setSelectedSupplierIds}
                  placeholder="-- Select or search suppliers --"
                  chipsPlacement="below"
                  fetchOptions={fetchSupplierOptions}
                  fetchLabelForValue={fetchSupplierLabel}
                />
              </div>
            )}

            {/* Note */}
            <div>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "4px" }}>
                General Notes / Requirements
              </label>
              <textarea
                rows={2}
                placeholder="Specifications, payment terms, or delivery notes..."
                value={note}
                onChange={(e) => setNote(e.target.value)}
                style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", resize: "vertical" }}
              />
            </div>

            {/* ------------------------------------------------------------- */}
            {/* Multi-Channel Selector (🌐 Both vs 📧 Email vs 💬 WeChat) */}
            {/* ------------------------------------------------------------- */}
            <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px" }}>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#1e293b", marginBottom: "8px" }}>
                📡 Dispatch Channels
              </label>
              <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => setChannelMode("all")}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: `1.5px solid ${channelMode === "all" ? "#2563eb" : "#cbd5e1"}`,
                    background: channelMode === "all" ? "#eff6ff" : "#ffffff",
                    color: channelMode === "all" ? "#1d4ed8" : "#334155",
                    fontSize: "12.5px",
                    fontWeight: channelMode === "all" ? 700 : 500,
                    cursor: "pointer",
                  }}
                >
                  🌐 Email + WeChat
                </button>
                <button
                  type="button"
                  onClick={() => setChannelMode("email")}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: `1.5px solid ${channelMode === "email" ? "#2563eb" : "#cbd5e1"}`,
                    background: channelMode === "email" ? "#eff6ff" : "#ffffff",
                    color: channelMode === "email" ? "#1d4ed8" : "#334155",
                    fontSize: "12.5px",
                    fontWeight: channelMode === "email" ? 700 : 500,
                    cursor: "pointer",
                  }}
                >
                  📧 Email Only
                </button>
                <button
                  type="button"
                  onClick={() => setChannelMode("wechat")}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: `1.5px solid ${channelMode === "wechat" ? "#16a34a" : "#cbd5e1"}`,
                    background: channelMode === "wechat" ? "#f0fdf4" : "#ffffff",
                    color: channelMode === "wechat" ? "#15803d" : "#334155",
                    fontSize: "12.5px",
                    fontWeight: channelMode === "wechat" ? 700 : 500,
                    cursor: "pointer",
                  }}
                >
                  💬 WeChat Only (企业微信)
                </button>
              </div>
            </div>

            {/* ------------------------------------------------------------- */}
            {/* Sending Mode Selector (🔴 Send Automatically vs 🟡 Draft & Preview) */}
            {/* ------------------------------------------------------------- */}
            <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px" }}>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#1e293b", marginBottom: "8px" }}>
                Dispatch Option
              </label>
              <div style={{ display: "flex", gap: "16px", flexWrap: "wrap" }}>
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    fontSize: "13px",
                    cursor: "pointer",
                    padding: "6px 12px",
                    borderRadius: "6px",
                    background: sendMode === "auto" ? "#eff6ff" : "#ffffff",
                    border: `1px solid ${sendMode === "auto" ? "#93c5fd" : "#cbd5e1"}`,
                    fontWeight: sendMode === "auto" ? 600 : 400,
                    color: sendMode === "auto" ? "#1d4ed8" : "#334155",
                  }}
                >
                  <input
                    type="radio"
                    name="singleSendMode"
                    value="auto"
                    checked={sendMode === "auto"}
                    onChange={() => setSendMode("auto")}
                  />
                  <span>⚡ Send Automatically</span>
                </label>

                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    fontSize: "13px",
                    cursor: "pointer",
                    padding: "6px 12px",
                    borderRadius: "6px",
                    background: sendMode === "draft" ? "#fefce8" : "#ffffff",
                    border: `1px solid ${sendMode === "draft" ? "#fde047" : "#cbd5e1"}`,
                    fontWeight: sendMode === "draft" ? 600 : 400,
                    color: sendMode === "draft" ? "#854d0e" : "#334155",
                  }}
                >
                  <input
                    type="radio"
                    name="singleSendMode"
                    value="draft"
                    checked={sendMode === "draft"}
                    onChange={() => setSendMode("draft")}
                  />
                  <span>✏️ Draft &amp; Preview</span>
                </label>
              </div>
            </div>

            {/* ------------------------------------------------------------- */}
            {/* 🟠 Orange Area: Editable Draft View (Active when sendMode === 'draft') */}
            {/* ------------------------------------------------------------- */}
            {sendMode === "draft" && (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "14px",
                  background: "#fffbeb",
                  border: "2px solid #f59e0b",
                  borderRadius: "10px",
                  padding: "16px",
                  boxShadow: "0 4px 12px rgba(245, 158, 11, 0.12)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#92400e", display: "flex", alignItems: "center", gap: "6px" }}>
                    <span>📝</span> Editable RFQ Draft Preview
                  </div>
                  {loadingEmails && (
                    <span style={{ fontSize: "12px", color: "#b45309" }}>Resolving supplier contacts...</span>
                  )}
                </div>

                {/* Recipient Emails (To Field) - if email enabled */}
                {(channelMode === "all" || channelMode === "email") && (
                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                      <label style={{ fontSize: "12px", fontWeight: 700, color: "#78350f" }}>
                        📧 To (Recipient Supplier Emails)
                      </label>
                      <span style={{ fontSize: "11px", color: "#92400e" }}>
                        {customRecipientEmails ? customRecipientEmails.split(",").filter((x) => x.trim()).length : 0} Email(s)
                      </span>
                    </div>
                    <input
                      type="text"
                      placeholder="e.g. supplier1@example.com, supplier2@example.com"
                      value={customRecipientEmails}
                      onChange={(e) => setCustomRecipientEmails(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "8px 10px",
                        borderRadius: "6px",
                        border: "1px solid #fcd34d",
                        fontSize: "12.5px",
                        background: "#ffffff",
                        color: "#0f172a",
                      }}
                    />
                  </div>
                )}

                {/* Recipient WeChat Numbers (To Field) - if wechat enabled */}
                {(channelMode === "all" || channelMode === "wechat") && (
                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                      <label style={{ fontSize: "12px", fontWeight: 700, color: "#78350f" }}>
                        💬 To (Recipient Supplier WeChat Numbers / User IDs)
                      </label>
                      <span style={{ fontSize: "11px", color: "#92400e" }}>
                        {customRecipientWechat ? customRecipientWechat.split(",").filter((x) => x.trim()).length : 0} WeChat Contact(s)
                      </span>
                    </div>
                    <input
                      type="text"
                      placeholder="e.g. +91 8108294930, Pawan-022, sup_wechat_id"
                      value={customRecipientWechat}
                      onChange={(e) => setCustomRecipientWechat(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "8px 10px",
                        borderRadius: "6px",
                        border: "1px solid #fcd34d",
                        fontSize: "12.5px",
                        background: "#ffffff",
                        color: "#0f172a",
                      }}
                    />
                  </div>
                )}

                {/* Subject Line */}
                <div>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#78350f", marginBottom: "4px" }}>
                    Subject Line *
                  </label>
                  <input
                    type="text"
                    value={customSubject}
                    onChange={(e) => setCustomSubject(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: "1px solid #fcd34d",
                      fontSize: "13px",
                      fontWeight: 600,
                      background: "#ffffff",
                      color: "#0f172a",
                    }}
                  />
                </div>

                {/* Message Body */}
                <div>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#78350f", marginBottom: "4px" }}>
                    RFQ Message Body * (Bilingual Editable Text)
                  </label>
                  <textarea
                    rows={8}
                    value={customBody}
                    onChange={(e) => setCustomBody(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "10px",
                      borderRadius: "6px",
                      border: "1px solid #fcd34d",
                      fontSize: "12.5px",
                      fontFamily: "monospace, sans-serif",
                      background: "#ffffff",
                      color: "#0f172a",
                      lineHeight: "1.5",
                      resize: "vertical",
                    }}
                  />
                </div>
              </div>
            )}

            {/* Submit Button */}
            <div style={{ marginTop: "auto", paddingTop: "16px" }}>
              <button
                type="submit"
                disabled={submitting}
                style={{
                  width: "100%",
                  padding: "12px",
                  background: sendMode === "draft" ? "#d97706" : "#2563eb",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "8px",
                  fontSize: "14px",
                  fontWeight: 700,
                  cursor: submitting ? "not-allowed" : "pointer",
                  boxShadow: sendMode === "draft" ? "0 2px 6px rgba(217,119,6,0.3)" : "0 2px 6px rgba(37,99,235,0.25)",
                }}
              >
                {submitting
                  ? "Dispatching RFQ..."
                  : sendMode === "draft"
                    ? "🚀 Send Custom Draft RFQ"
                    : `Send RFQ to Suppliers (${channelMode === "all" ? "Email + WeChat" : channelMode === "wechat" ? "WeChat" : "Email"})`}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

function BulkRequestQuotationDrawer({
  inquiryId,
  consignmentCode,
  items,
  onClose,
  onDispatched,
  onError,
}: {
  inquiryId: string;
  consignmentCode?: string;
  items: InquiryItem[];
  onClose: () => void;
  onDispatched: () => void;
  onError: (err: unknown) => void;
}) {
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>(items.map((i) => i.id));
  const [expDate, setExpDate] = useState("");
  const [supplierType, setSupplierType] = useState<"all" | "selected">("all");
  const [selectedSupplierIds, setSelectedSupplierIds] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [dispatchedResult, setDispatchedResult] = useState<any | null>(null);

  // Dispatch Channel: 'all' (Email + WeChat) vs 'email' (Email Only) vs 'wechat' (WeChat Only)
  const [channelMode, setChannelMode] = useState<"all" | "email" | "wechat">("all");

  // Send Mode: 'auto' (Automatic Send) vs 'draft' (Draft & Preview)
  const [sendMode, setSendMode] = useState<"auto" | "draft">("auto");
  const [resolvedSuppliers, setResolvedSuppliers] = useState<{ id: string; name: string; emails: string[]; wechat: string }[]>([]);
  const [showAllMatchedSuppliers, setShowAllMatchedSuppliers] = useState(false);
  const [customRecipientEmails, setCustomRecipientEmails] = useState<string>("");
  const [customRecipientWechat, setCustomRecipientWechat] = useState<string>("");
  const [customSubject, setCustomSubject] = useState<string>("");
  const [customBody, setCustomBody] = useState<string>("");
  const [loadingEmails, setLoadingEmails] = useState(false);

  const toggleSelectAll = () => {
    if (selectedItemIds.length === items.length) {
      setSelectedItemIds([]);
    } else {
      setSelectedItemIds(items.map((i) => i.id));
    }
  };

  const toggleItem = (id: string) => {
    setSelectedItemIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const fetchSupplierOptions = useCallback(async (term: string) => {
    try {
      let url = `/suppliers?page_size=100&sort_by=company_name&sort_order=asc`;
      if (term && term.trim()) {
        url += `&search=${encodeURIComponent(term.trim())}`;
      }
      const res = await apiGet<any>(url);
      const list = Array.isArray(res.data) ? res.data : res.data?.items || res.data?.data || [];
      return list.map((s: any) => ({ value: s.id, label: s.company_name || s.name || "Supplier" }));
    } catch {
      return [];
    }
  }, []);

  const fetchSupplierLabel = useCallback(async (id: string) => {
    try {
      const res = await apiGet<any>(`/suppliers/${id}`);
      return res.data?.company_name || res.data?.name || id;
    } catch {
      return id;
    }
  }, []);

  // Resolve Supplier Emails & WeChat Numbers whenever Supplier Type, Selected Suppliers, or Selected Products change
  useEffect(() => {
    let isMounted = true;
    (async () => {
      setLoadingEmails(true);
      try {
        if (supplierType === "selected") {
          if (selectedSupplierIds.length === 0) {
            if (isMounted) {
              setResolvedSuppliers([]);
              setCustomRecipientEmails("");
              setCustomRecipientWechat("");
            }
            return;
          }
          const list: { id: string; name: string; emails: string[]; wechat: string }[] = [];
          for (const sid of selectedSupplierIds) {
            try {
              const { data: s } = await apiGet<any>(`/suppliers/${sid}`);
              if (s) {
                const rawEmails = Array.isArray(s.emails) ? s.emails : [];
                const ems: string[] = rawEmails
                  .map((e: any) => (typeof e === "string" ? e : e?.email || "").trim())
                  .filter((e: string) => e && e.includes("@"));
                const wechatNum = (s.contact_wechat_number || s.wechat_number || s.phone || "").trim();
                list.push({ id: s.id, name: s.company_name || s.name || "Supplier", emails: ems, wechat: wechatNum });
              }
            } catch {}
          }
          if (isMounted) {
            setResolvedSuppliers(list);
            const allEms = Array.from(new Set(list.flatMap((x) => x.emails)));
            setCustomRecipientEmails(allEms.join(", "));
            const allWcs = Array.from(new Set(list.map((x) => x.wechat).filter(Boolean)));
            setCustomRecipientWechat(allWcs.join(", "));
          }
        } else {
          // "all" matching suppliers: filter by selected products' category & sub-category
          const selectedItems = items.filter((i) => selectedItemIds.includes(i.id));
          const prodCategoryIds = new Set<string>();
          const prodSubCategoryIds = new Set<string>();

          // Fetch product metadata for each selected item to extract category/subcategory IDs
          await Promise.all(
            selectedItems.map(async (itm) => {
              if (itm.product_id) {
                try {
                  const { data: prod } = await apiGet<any>(`/masters/products/${itm.product_id}`);
                  if (prod?.category_id) prodCategoryIds.add(String(prod.category_id));
                  if (prod?.sub_category_id) prodSubCategoryIds.add(String(prod.sub_category_id));
                } catch {}
              }
            })
          );

          const { data: sups } = await apiGet<any>("/suppliers?page_size=200");
          const supList = Array.isArray(sups) ? sups : sups?.data || [];
          
          // Filter suppliers whose category or subcategory links overlap with the products
          const matchingSupStubs = supList.filter((s: any) => {
            if (s.is_active === false) return false;
            const supCatIds = (s.category_ids || []).map((id: any) => String(id));
            const supSubCatIds = (s.sub_category_ids || []).map((id: any) => String(id));

            if (prodCategoryIds.size === 0 && prodSubCategoryIds.size === 0) {
              return true; // fallback to all active suppliers if products have no category
            }

            const catMatch = supCatIds.some((cid: string) => prodCategoryIds.has(cid));
            const subCatMatch = supSubCatIds.some((scid: string) => prodSubCategoryIds.has(scid));
            return catMatch || subCatMatch;
          });

          // Fetch full profile for matching suppliers to get their verified email & wechat list
          const list: { id: string; name: string; emails: string[]; wechat: string }[] = [];
          for (const stub of matchingSupStubs) {
            try {
              const { data: s } = await apiGet<any>(`/suppliers/${stub.id}`);
              if (s) {
                const rawEmails = Array.isArray(s.emails) ? s.emails : [];
                const ems: string[] = rawEmails
                  .map((e: any) => (typeof e === "string" ? e : e?.email || "").trim())
                  .filter((e: string) => e && e.includes("@"));
                const wechatNum = (s.contact_wechat_number || s.wechat_number || s.phone || "").trim();
                list.push({ id: s.id, name: s.company_name || s.name || "Supplier", emails: ems, wechat: wechatNum });
              }
            } catch {}
          }

          if (isMounted) {
            setResolvedSuppliers(list);
            const allEms = Array.from(new Set(list.flatMap((x) => x.emails)));
            setCustomRecipientEmails(allEms.join(", "));
            const allWcs = Array.from(new Set(list.map((x) => x.wechat).filter(Boolean)));
            setCustomRecipientWechat(allWcs.join(", "));
          }
        }
      } catch {
        if (isMounted) {
          setResolvedSuppliers([]);
          setCustomRecipientEmails("");
          setCustomRecipientWechat("");
        }
      } finally {
        if (isMounted) setLoadingEmails(false);
      }
    })();
    return () => {
      isMounted = false;
    };
  }, [supplierType, selectedSupplierIds, selectedItemIds, items]);

  // Auto-generate template text for the draft (keyed on stable IDs so 15s polling never wipes user edits)
  const selectedIdsKey = selectedItemIds.join(",");
  useEffect(() => {
    const codeTag = consignmentCode ? `[#${consignmentCode}]` : "";
    setCustomSubject(`${codeTag} Request for Quotation (${selectedItemIds.length} Items) - Yinglima Procurement Team`);

    const selectedItems = items.filter((i) => selectedItemIds.includes(i.id));
    const itemsLines = selectedItems.map((itm, idx) => {
      const pName = itm.product_name || itm.product_name_tally || "Product";
      const pCode = itm.product_code ? ` (#${itm.product_code})` : "";
      const pQty = itm.quantity || 1;
      const pDate = expDate || "Earliest Possible";
      const pNotes = itm.product_specs_remarks ? ` | Specs: ${itm.product_specs_remarks}` : "";
      return `${idx + 1}. ${pName}${pCode} - Qty: ${pQty} units | Target Delivery: ${pDate}${pNotes}`;
    }).join("\n");

    const defaultBodyText = `Dear Valued Partner,\n\nWe are from Yinglima Procurement Team. We are requesting your best competitive quotation and delivery lead times for the following ${selectedItems.length} items:\n\n${itemsLines}\n\n${note.trim() ? `General Notes / Requirements:\n${note.trim()}\n\n` : ""}Please reply directly to this email or WeChat with:\n1. Unit Price for each product (CNY / USD / INR / EUR)\n2. Earliest Production / Delivery Lead Time\n3. Payment Terms & Price Terms (Ex-Factory / FOB, Deposit %)\n\nYou can reply directly to this message or attach your official quotation PDF / sheet.\n\nBest regards,\nYinglima Procurement Team\nYinglima Packaging Machinery Co., Ltd.`;

    setCustomBody(defaultBodyText);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consignmentCode, selectedIdsKey, expDate, note]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (selectedItemIds.length === 0) {
      alert("Please select at least one product item to request quotation for.");
      return;
    }
    if (supplierType === "selected" && selectedSupplierIds.length === 0) {
      alert("Please select at least one supplier.");
      return;
    }

    const recipientList = customRecipientEmails
      .split(",")
      .map((e) => e.trim())
      .filter((e) => e && e.includes("@"));

    const wechatList = customRecipientWechat
      .split(",")
      .map((w) => w.trim())
      .filter(Boolean);

    if (sendMode === "draft") {
      if (channelMode === "email" && recipientList.length === 0) {
        alert("Please provide at least one valid recipient supplier email in the draft fields.");
        return;
      }
      if (channelMode === "wechat" && wechatList.length === 0) {
        alert("Please provide at least one recipient WeChat number / User ID in the draft fields.");
        return;
      }
      if (channelMode === "all" && recipientList.length === 0 && wechatList.length === 0) {
        alert("Please provide at least one valid recipient supplier email or WeChat number in the draft fields.");
        return;
      }
    }

    const channelsToDispatch = channelMode === "all" ? ["email", "wechat"] : [channelMode];

    setSubmitting(true);
    try {
      const payload: any = {
        inquiry_item_ids: selectedItemIds,
        expected_receiving_date: expDate || null,
        supplier_type: supplierType,
        supplier_ids: selectedSupplierIds,
        notes: note.trim() || null,
        channels: channelsToDispatch,
      };

      if (sendMode === "draft") {
        payload.custom_subject = customSubject.trim() || null;
        payload.custom_body = customBody.trim() || null;
        payload.custom_recipient_emails = recipientList;
        payload.custom_recipient_wechat_numbers = wechatList;
      }

      const res = await apiPost<any>(`/inquiries/${inquiryId}/bulk-rfqs`, payload);
      const payloadData = res.data?.data || res.data || {};
      setDispatchedResult(payloadData);
    } catch (err) {
      onError(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 100010, display: "flex", justifyContent: "flex-end" }}>
      <div style={{ position: "absolute", inset: 0, background: "rgba(15,23,42,0.45)", backdropFilter: "blur(2px)" }} onClick={onClose} />
      <div
        style={{
          position: "relative",
          width: "650px",
          maxWidth: "94vw",
          height: "100%",
          background: "#ffffff",
          boxShadow: "-10px 0 30px rgba(0,0,0,0.15)",
          display: "flex",
          flexDirection: "column",
          overflowY: "auto",
        }}
      >
        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "18px 24px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: "#0f172a" }}>
              Request Quotation for All Items
            </h3>
            <div style={{ fontSize: "12.5px", color: "#64748b", marginTop: "2px" }}>
              Consignment #{consignmentCode || "Inquiry"} • {items.length} Products
            </div>
          </div>
          <button type="button" onClick={onClose} style={{ background: "none", border: "none", fontSize: "18px", cursor: "pointer", color: "#64748b" }}>✕</button>
        </div>

        {dispatchedResult ? (
          /* Dispatched Confirmation Screen */
          <div style={{ padding: "24px", display: "flex", flexDirection: "column", gap: "18px" }}>
            <div style={{ background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "10px", padding: "16px 20px" }}>
              <div style={{ fontSize: "15px", fontWeight: 700, color: "#166534", display: "flex", alignItems: "center", gap: "8px" }}>
                <span>✓</span> Consolidated RFQ Dispatched!
              </div>
              <p style={{ margin: "8px 0 0 0", fontSize: "13px", color: "#15803d", lineHeight: 1.5 }}>
                A consolidated RFQ listing all <strong>{dispatchedResult.item_count} requested products</strong> was dispatched via <strong>{dispatchedResult.channels?.join(" + ") || "Email & WeChat"}</strong> to <strong>{dispatchedResult.dispatched_count} suppliers</strong>.
              </p>
            </div>

            <div style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
              Dispatched Suppliers ({dispatchedResult.dispatched_suppliers?.length || 0}):
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", maxHeight: "260px", overflowY: "auto" }}>
              {dispatchedResult.dispatched_suppliers?.map((sup: any, idx: number) => (
                <div key={idx} style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 14px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: "13.5px", color: "#0f172a" }}>{sup.company_name}</div>
                    <div style={{ fontSize: "12px", color: "#64748b" }}>
                      {sup.emails && sup.emails.length > 0 && `📧 ${sup.emails.join(", ")}`}
                      {sup.wechat && ` • 💬 WeChat: ${sup.wechat}`}
                    </div>
                  </div>
                  <span style={{ fontSize: "11px", fontWeight: 700, background: "#dcfce7", color: "#166534", padding: "3px 8px", borderRadius: "12px" }}>
                    Dispatched 🚀
                  </span>
                </div>
              ))}
            </div>

            <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", padding: "12px 16px", fontSize: "12.5px", color: "#1e40af" }}>
              <strong>Two-Way Live Ingestion:</strong> When suppliers reply via WeChat or email, or send their price messages, the AI conversational extractor will parse their quotes and update your ERP table live!
            </div>

            <div style={{ marginTop: "auto", paddingTop: "12px" }}>
              <button
                type="button"
                onClick={onDispatched}
                style={{
                  width: "100%",
                  padding: "10px",
                  background: "#2563eb",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "8px",
                  fontSize: "14px",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          /* Initial Bulk Form */
          <form onSubmit={handleSubmit} style={{ padding: "20px 24px", display: "flex", flexDirection: "column", gap: "16px", flex: 1 }}>
            {/* Products Selection Table */}
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                <label style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155" }}>
                  Products to Include ({selectedItemIds.length}/{items.length})
                </label>
                <button
                  type="button"
                  onClick={toggleSelectAll}
                  style={{ background: "none", border: "none", color: "#2563eb", fontSize: "12px", cursor: "pointer", fontWeight: 600 }}
                >
                  {selectedItemIds.length === items.length ? "Deselect All" : "Select All"}
                </button>
              </div>

              <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden", maxHeight: "150px", overflowY: "auto" }}>
                {items.map((itm) => (
                  <div
                    key={itm.id}
                    onClick={() => toggleItem(itm.id)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "10px",
                      padding: "8px 12px",
                      borderBottom: "1px solid #f1f5f9",
                      background: selectedItemIds.includes(itm.id) ? "#f8fafc" : "#ffffff",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={selectedItemIds.includes(itm.id)}
                      onChange={() => {}}
                      style={{ cursor: "pointer" }}
                    />
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: "13px", fontWeight: 600, color: "#0f172a" }}>
                        {itm.product_name || itm.product_name_tally || "Product"}
                      </div>
                      <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                        #{itm.product_code || "N/A"}
                      </div>
                    </div>
                    <div style={{ fontSize: "12.5px", fontWeight: 600, color: "#475569" }}>
                      {itm.quantity} units
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Expected Receiving Date */}
            <div>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                Expected Receiving Date
              </label>
              <input
                type="date"
                min={new Date().toISOString().split("T")[0]}
                value={expDate}
                onChange={(e) => setExpDate(e.target.value)}
                style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
              />
            </div>

            {/* Suppliers Selection */}
            <div>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
                *Suppliers Type
              </label>
              <div style={{ display: "flex", gap: "20px" }}>
                <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "13px", cursor: "pointer", fontWeight: supplierType === "all" ? 600 : 400 }}>
                  <input
                    type="radio"
                    name="bulkSupplierType"
                    value="all"
                    checked={supplierType === "all"}
                    onChange={() => setSupplierType("all")}
                  />
                  All Matching Suppliers (Category / Sub-Category)
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "13px", cursor: "pointer", fontWeight: supplierType === "selected" ? 600 : 400 }}>
                  <input
                    type="radio"
                    name="bulkSupplierType"
                    value="selected"
                    checked={supplierType === "selected"}
                    onChange={() => setSupplierType("selected")}
                  />
                  Selected Suppliers
                </label>
              </div>

              {/* Compact Matched Suppliers Summary Box (Visible when supplierType === 'all') */}
              {supplierType === "all" && (
                <div
                  style={{
                    marginTop: "10px",
                    background: resolvedSuppliers.length > 0 ? "#f0fdf4" : "#fffbeb",
                    border: `1px solid ${resolvedSuppliers.length > 0 ? "#bbf7d0" : "#fef08a"}`,
                    borderRadius: "8px",
                    padding: "10px 12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div style={{ fontSize: "12px", fontWeight: 700, color: resolvedSuppliers.length > 0 ? "#166534" : "#854d0e", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span>{loadingEmails ? "⏳" : resolvedSuppliers.length > 0 ? "🎯" : "⚠️"}</span>
                      <span>
                        {loadingEmails
                          ? "Matching suppliers for selected products..."
                          : resolvedSuppliers.length > 0
                            ? `${resolvedSuppliers.length} Supplier(s) Matched (${resolvedSuppliers.reduce((acc, s) => acc + s.emails.length, 0)} Emails, ${resolvedSuppliers.filter((s) => s.wechat).length} WeChat)`
                            : "No registered suppliers match these product categories"}
                      </span>
                    </div>
                    {resolvedSuppliers.length > 3 && (
                      <button
                        type="button"
                        onClick={() => setShowAllMatchedSuppliers(!showAllMatchedSuppliers)}
                        style={{
                          background: "none",
                          border: "none",
                          color: "#2563eb",
                          fontSize: "11.5px",
                          fontWeight: 600,
                          cursor: "pointer",
                          textDecoration: "underline",
                        }}
                      >
                        {showAllMatchedSuppliers ? "Collapse" : `+${resolvedSuppliers.length - 3} more (View all)`}
                      </button>
                    )}
                  </div>

                  {resolvedSuppliers.length > 0 && (
                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        gap: "6px",
                        maxHeight: showAllMatchedSuppliers ? "120px" : "auto",
                        overflowY: showAllMatchedSuppliers ? "auto" : "visible",
                      }}
                    >
                      {(showAllMatchedSuppliers ? resolvedSuppliers : resolvedSuppliers.slice(0, 3)).map((s) => (
                        <span
                          key={s.id}
                          style={{
                            fontSize: "11px",
                            background: "#ffffff",
                            color: "#166534",
                            padding: "4px 8px",
                            borderRadius: "6px",
                            border: "1px solid #bbf7d0",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                          }}
                        >
                          <strong>🏢 {s.name}</strong>
                          {s.emails.length > 0 && (
                            <span style={{ color: "#15803d", fontSize: "10.5px" }}>📧 {s.emails.join(", ")}</span>
                          )}
                          {s.wechat && (
                            <span style={{ color: "#047857", fontSize: "10.5px", background: "#dcfce7", padding: "1px 4px", borderRadius: "4px" }}>
                              💬 {s.wechat}
                            </span>
                          )}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {supplierType === "selected" && (
              <div>
                <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "4px" }}>
                  Select Suppliers *
                </label>
                <SearchableDropdownMultiPanel
                  values={selectedSupplierIds}
                  onChange={setSelectedSupplierIds}
                  placeholder="-- Select or search suppliers --"
                  chipsPlacement="below"
                  fetchOptions={fetchSupplierOptions}
                  fetchLabelForValue={fetchSupplierLabel}
                />
              </div>
            )}

            {/* Note */}
            <div>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "4px" }}>
                General Notes / Requirements
              </label>
              <textarea
                rows={2}
                placeholder="Specifications, payment terms, or delivery notes for all items..."
                value={note}
                onChange={(e) => setNote(e.target.value)}
                style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", resize: "vertical" }}
              />
            </div>

            {/* ------------------------------------------------------------- */}
            {/* Multi-Channel Selector (🌐 Both vs 📧 Email vs 💬 WeChat) */}
            {/* ------------------------------------------------------------- */}
            <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px" }}>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#1e293b", marginBottom: "8px" }}>
                📡 Dispatch Channels
              </label>
              <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => setChannelMode("all")}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: `1.5px solid ${channelMode === "all" ? "#2563eb" : "#cbd5e1"}`,
                    background: channelMode === "all" ? "#eff6ff" : "#ffffff",
                    color: channelMode === "all" ? "#1d4ed8" : "#334155",
                    fontSize: "12.5px",
                    fontWeight: channelMode === "all" ? 700 : 500,
                    cursor: "pointer",
                  }}
                >
                  🌐 Email + WeChat
                </button>
                <button
                  type="button"
                  onClick={() => setChannelMode("email")}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: `1.5px solid ${channelMode === "email" ? "#2563eb" : "#cbd5e1"}`,
                    background: channelMode === "email" ? "#eff6ff" : "#ffffff",
                    color: channelMode === "email" ? "#1d4ed8" : "#334155",
                    fontSize: "12.5px",
                    fontWeight: channelMode === "email" ? 700 : 500,
                    cursor: "pointer",
                  }}
                >
                  📧 Email Only
                </button>
                <button
                  type="button"
                  onClick={() => setChannelMode("wechat")}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: `1.5px solid ${channelMode === "wechat" ? "#16a34a" : "#cbd5e1"}`,
                    background: channelMode === "wechat" ? "#f0fdf4" : "#ffffff",
                    color: channelMode === "wechat" ? "#15803d" : "#334155",
                    fontSize: "12.5px",
                    fontWeight: channelMode === "wechat" ? 700 : 500,
                    cursor: "pointer",
                  }}
                >
                  💬 WeChat Only (企业微信)
                </button>
              </div>
            </div>

            {/* ------------------------------------------------------------- */}
            {/* Sending Mode Selector (🔴 Send Automatically vs 🟡 Draft & Preview) */}
            {/* ------------------------------------------------------------- */}
            <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px" }}>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#1e293b", marginBottom: "8px" }}>
                Dispatch Option
              </label>
              <div style={{ display: "flex", gap: "16px", flexWrap: "wrap" }}>
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    fontSize: "13px",
                    cursor: "pointer",
                    padding: "6px 12px",
                    borderRadius: "6px",
                    background: sendMode === "auto" ? "#eff6ff" : "#ffffff",
                    border: `1px solid ${sendMode === "auto" ? "#93c5fd" : "#cbd5e1"}`,
                    fontWeight: sendMode === "auto" ? 600 : 400,
                    color: sendMode === "auto" ? "#1d4ed8" : "#334155",
                  }}
                >
                  <input
                    type="radio"
                    name="bulkSendMode"
                    value="auto"
                    checked={sendMode === "auto"}
                    onChange={() => setSendMode("auto")}
                  />
                  <span>⚡ Send Automatically</span>
                </label>

                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    fontSize: "13px",
                    cursor: "pointer",
                    padding: "6px 12px",
                    borderRadius: "6px",
                    background: sendMode === "draft" ? "#fefce8" : "#ffffff",
                    border: `1px solid ${sendMode === "draft" ? "#fde047" : "#cbd5e1"}`,
                    fontWeight: sendMode === "draft" ? 600 : 400,
                    color: sendMode === "draft" ? "#854d0e" : "#334155",
                  }}
                >
                  <input
                    type="radio"
                    name="bulkSendMode"
                    value="draft"
                    checked={sendMode === "draft"}
                    onChange={() => setSendMode("draft")}
                  />
                  <span>✏️ Draft &amp; Preview</span>
                </label>
              </div>
            </div>

            {/* ------------------------------------------------------------- */}
            {/* 🟠 Orange Area: Editable Draft View (Active when sendMode === 'draft') */}
            {/* ------------------------------------------------------------- */}
            {sendMode === "draft" && (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "14px",
                  background: "#fffbeb",
                  border: "2px solid #f59e0b",
                  borderRadius: "10px",
                  padding: "16px",
                  boxShadow: "0 4px 12px rgba(245, 158, 11, 0.12)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#92400e", display: "flex", alignItems: "center", gap: "6px" }}>
                    <span>📝</span> Editable RFQ Draft Preview
                  </div>
                  {loadingEmails && (
                    <span style={{ fontSize: "12px", color: "#b45309" }}>Resolving supplier contacts...</span>
                  )}
                </div>

                {/* Recipient Emails (To Field) - if email enabled */}
                {(channelMode === "all" || channelMode === "email") && (
                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                      <label style={{ fontSize: "12px", fontWeight: 700, color: "#78350f" }}>
                        📧 To (Recipient Supplier Emails)
                      </label>
                      <span style={{ fontSize: "11px", color: "#92400e" }}>
                        {customRecipientEmails ? customRecipientEmails.split(",").filter((x) => x.trim()).length : 0} Email(s)
                      </span>
                    </div>
                    <input
                      type="text"
                      placeholder="e.g. supplier1@example.com, supplier2@example.com"
                      value={customRecipientEmails}
                      onChange={(e) => setCustomRecipientEmails(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "8px 10px",
                        borderRadius: "6px",
                        border: "1px solid #fcd34d",
                        fontSize: "12.5px",
                        background: "#ffffff",
                        color: "#0f172a",
                      }}
                    />
                  </div>
                )}

                {/* Recipient WeChat Numbers (To Field) - if wechat enabled */}
                {(channelMode === "all" || channelMode === "wechat") && (
                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                      <label style={{ fontSize: "12px", fontWeight: 700, color: "#78350f" }}>
                        💬 To (Recipient Supplier WeChat Numbers / User IDs)
                      </label>
                      <span style={{ fontSize: "11px", color: "#92400e" }}>
                        {customRecipientWechat ? customRecipientWechat.split(",").filter((x) => x.trim()).length : 0} WeChat Contact(s)
                      </span>
                    </div>
                    <input
                      type="text"
                      placeholder="e.g. +91 8108294930, Pawan-022, sup_wechat_id"
                      value={customRecipientWechat}
                      onChange={(e) => setCustomRecipientWechat(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "8px 10px",
                        borderRadius: "6px",
                        border: "1px solid #fcd34d",
                        fontSize: "12.5px",
                        background: "#ffffff",
                        color: "#0f172a",
                      }}
                    />
                  </div>
                )}

                {/* Subject Line */}
                <div>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#78350f", marginBottom: "4px" }}>
                    Subject Line *
                  </label>
                  <input
                    type="text"
                    value={customSubject}
                    onChange={(e) => setCustomSubject(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: "1px solid #fcd34d",
                      fontSize: "13px",
                      fontWeight: 600,
                      background: "#ffffff",
                      color: "#0f172a",
                    }}
                  />
                </div>

                {/* Message Body */}
                <div>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#78350f", marginBottom: "4px" }}>
                    RFQ Message Body * (Bilingual Editable Text)
                  </label>
                  <textarea
                    rows={8}
                    value={customBody}
                    onChange={(e) => setCustomBody(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "10px",
                      borderRadius: "6px",
                      border: "1px solid #fcd34d",
                      fontSize: "12.5px",
                      fontFamily: "monospace, sans-serif",
                      background: "#ffffff",
                      color: "#0f172a",
                      lineHeight: "1.5",
                      resize: "vertical",
                    }}
                  />
                </div>
              </div>
            )}

            {/* Submit Button */}
            <div style={{ marginTop: "auto", paddingTop: "16px" }}>
              <button
                type="submit"
                disabled={submitting}
                style={{
                  width: "100%",
                  padding: "12px",
                  background: sendMode === "draft" ? "#d97706" : "#2563eb",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "8px",
                  fontSize: "14px",
                  fontWeight: 700,
                  cursor: submitting ? "not-allowed" : "pointer",
                  boxShadow: sendMode === "draft" ? "0 2px 6px rgba(217,119,6,0.3)" : "0 2px 6px rgba(37,99,235,0.25)",
                }}
              >
                {submitting
                  ? "Dispatching Consolidated RFQs..."
                  : sendMode === "draft"
                    ? `🚀 Send Custom Draft RFQ for ${selectedItemIds.length} Items`
                    : `Send RFQ for ${selectedItemIds.length} Items (${channelMode === "all" ? "Email + WeChat" : channelMode === "wechat" ? "WeChat" : "Email"})`}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

function QuotationTermsModal({ quote, onClose }: { quote: Quotation; onClose: () => void }) {
  const curr = (quote.currency || "USD").toUpperCase();
  const currSym = curr === "CNY" ? "¥" : curr === "INR" ? "₹" : curr === "EUR" ? "€" : "$";

  const rfqSentDate = quote.rfq_sent_at
    ? new Date(quote.rfq_sent_at).toLocaleString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;

  const receivedDate = quote.created_at
    ? new Date(quote.created_at).toLocaleString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";

  let turnaroundText: string | null = null;
  if (quote.rfq_sent_at && quote.created_at) {
    const diffMs = new Date(quote.created_at).getTime() - new Date(quote.rfq_sent_at).getTime();
    if (diffMs > 0) {
      const mins = Math.round(diffMs / (1000 * 60));
      if (mins < 60) {
        turnaroundText = `${mins} min${mins === 1 ? "" : "s"}`;
      } else {
        const hours = Math.floor(mins / 60);
        const remMins = mins % 60;
        turnaroundText = `${hours}h ${remMins}m`;
      }
    }
  }

  const isAutoEmail = quote.remarks?.toLowerCase().includes("auto-extracted") || quote.quote_number?.startsWith("QT-AUTO");
  const extractedEmailMatch = quote.remarks?.match(/from\s+([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i);
  const senderEmail = extractedEmailMatch ? extractedEmailMatch[1] : null;

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 100020, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ position: "absolute", inset: 0, background: "rgba(15,23,42,0.45)", backdropFilter: "blur(2px)" }} onClick={onClose} />
      <div style={{ position: "relative", width: "520px", maxWidth: "92vw", background: "#ffffff", borderRadius: "12px", padding: "24px", boxShadow: "0 20px 40px rgba(0,0,0,0.2)", maxHeight: "90vh", overflowY: "auto" }}>
        
        {/* Modal Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px", borderBottom: "1px solid #e2e8f0", paddingBottom: "12px" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
              Quotation Details — {quote.quote_number}
            </h3>
            <div style={{ fontSize: "12px", color: "#64748b", marginTop: "2px" }}>
              Supplier: <strong>{quote.supplier_name || "—"}</strong>
            </div>
          </div>
          <button type="button" onClick={onClose} style={{ background: "none", border: "none", fontSize: "18px", cursor: "pointer", color: "#64748b" }}>✕</button>
        </div>

        {/* Communication & Procurement Timeline Box */}
        <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px", marginBottom: "16px" }}>
          <div style={{ fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "8px", textTransform: "uppercase", letterSpacing: "0.5px" }}>
            Communication & Procurement Timeline
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px", fontSize: "12.5px" }}>
            <div>
              <span style={{ color: "#64748b" }}>RFQ Sent Date:</span>
              <div style={{ fontWeight: 600, color: "#0f172a", marginTop: "1px" }}>
                {rfqSentDate ? rfqSentDate : "Dispatched via Bulk RFQ"}
              </div>
            </div>
            <div>
              <span style={{ color: "#64748b" }}>Quote Received Date:</span>
              <div style={{ fontWeight: 600, color: "#0f172a", marginTop: "1px" }}>{receivedDate}</div>
            </div>
            {turnaroundText && (
              <div>
                <span style={{ color: "#64748b" }}>Supplier Turnaround:</span>
                <div style={{ fontWeight: 600, color: "#166534", marginTop: "1px" }}>{turnaroundText}</div>
              </div>
            )}
            <div>
              <span style={{ color: "#64748b" }}>Expected Receiving (Lead Time):</span>
              <div style={{ fontWeight: 600, color: "#0f172a", marginTop: "1px" }}>{quote.expected_receiving_date || "Earliest Possible"}</div>
            </div>
            <div style={{ gridColumn: "span 2" }}>
              <span style={{ color: "#64748b" }}>Source Channel:</span>
              <div style={{ fontWeight: 600, color: isAutoEmail ? "#166534" : "#475569", marginTop: "2px", display: "flex", alignItems: "center", gap: "6px" }}>
                {isAutoEmail ? (
                  <span style={{ background: "#dcfce7", color: "#166534", padding: "2px 8px", borderRadius: "6px", fontSize: "11px", border: "1px solid #bbf7d0" }}>
                    Inbound Supplier Email {senderEmail ? `(${senderEmail})` : ""}
                  </span>
                ) : (
                  <span style={{ background: "#f1f5f9", color: "#475569", padding: "2px 8px", borderRadius: "6px", fontSize: "11px", border: "1px solid #e2e8f0" }}>
                    Manual ERP Entry
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Pricing & Commercial Details */}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", fontSize: "13px", marginBottom: "16px" }}>
          <div>
            <span style={{ color: "#64748b" }}>Quoted Quantity:</span>
            <div style={{ fontWeight: 700, color: "#0f172a" }}>{quote.quantity} units</div>
          </div>
          <div>
            <span style={{ color: "#64748b" }}>Unit Price:</span>
            <div style={{ fontWeight: 700, color: "#0f172a" }}>{currSym}{quote.unit_price.toLocaleString()} {curr}</div>
          </div>
          <div style={{ gridColumn: "span 2", background: "#f1f5f9", padding: "8px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
            <span style={{ color: "#475569", fontSize: "12px" }}>Total Quoted Value:</span>
            <div style={{ fontWeight: 700, fontSize: "15px", color: "#0f172a" }}>
              {currSym}{quote.total_cost.toLocaleString()} {curr}
            </div>
          </div>
        </div>

        {/* Terms & Conditions */}
        <div style={{ fontSize: "13px", marginBottom: "12px" }}>
          <strong style={{ color: "#334155" }}>Terms & Conditions:</strong>
          <div style={{ background: "#f8fafc", padding: "10px", borderRadius: "6px", marginTop: "4px", border: "1px solid #e2e8f0", whiteSpace: "pre-wrap", color: quote.terms_and_conditions ? "#1e293b" : "#94a3b8", fontSize: "12.5px", fontStyle: quote.terms_and_conditions ? "normal" : "italic" }}>
            {quote.terms_and_conditions || "Not specified by supplier in quotation response."}
          </div>
        </div>

        {/* Remarks */}
        {quote.remarks && (
          <div style={{ fontSize: "13px" }}>
            <strong style={{ color: "#334155" }}>Remarks & Extraction Audit:</strong>
            <div style={{ background: "#f8fafc", padding: "10px", borderRadius: "6px", marginTop: "4px", border: "1px solid #e2e8f0", whiteSpace: "pre-wrap", color: "#475569", fontSize: "12px" }}>
              {quote.remarks}
            </div>
          </div>
        )}

        {/* Footer */}
        <div style={{ marginTop: "20px", textAlign: "right" }}>
          <button type="button" onClick={onClose} className="btn btn-secondary" style={{ padding: "6px 16px", fontSize: "13px" }}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function EditQuotationModal({
  quote,
  onClose,
  onSaved,
  onError,
}: {
  quote: Quotation;
  onClose: () => void;
  onSaved: () => void;
  onError: (err: any) => void;
}) {
  const [quantity, setQuantity] = useState(String(quote.quantity || 1));
  const [unitPrice, setUnitPrice] = useState(String(quote.unit_price || 0));
  const [totalCost, setTotalCost] = useState(String(quote.total_cost || 0));
  const [currency, setCurrency] = useState(quote.currency || "USD");
  const [expDate, setExpDate] = useState(quote.expected_receiving_date || "");
  const [terms, setTerms] = useState(quote.terms_and_conditions || "");
  const [remarks, setRemarks] = useState(quote.remarks || "");
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const handleUnitPriceChange = (val: string) => {
    setUnitPrice(val);
    const q = parseFloat(quantity);
    const u = parseFloat(val);
    if (!isNaN(q) && !isNaN(u)) {
      setTotalCost((q * u).toFixed(2));
    }
  };

  const handleQuantityChange = (val: string) => {
    setQuantity(val);
    const q = parseFloat(val);
    const u = parseFloat(unitPrice);
    if (!isNaN(q) && !isNaN(u)) {
      setTotalCost((q * u).toFixed(2));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const newErrors: Record<string, string> = {};
    const q = parseFloat(quantity);
    const u = parseFloat(unitPrice);
    if (isNaN(q) || q <= 0) newErrors.quantity = "Valid quantity is required";
    if (isNaN(u) || u < 0) newErrors.unitPrice = "Valid unit price is required";

    if (Object.keys(newErrors).length > 0) {
      setErrors(newErrors);
      return;
    }

    setSaving(true);
    try {
      await apiPatch(`/inquiries/quotations/${quote.id}`, {
        quantity: q,
        unit_price: u,
        total_cost: parseFloat(totalCost) || (q * u),
        currency: currency.toUpperCase(),
        expected_receiving_date: expDate || null,
        terms_and_conditions: terms.trim() || null,
        remarks: remarks.trim() || null,
      });
      onSaved();
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };

  const curr = currency.toUpperCase();
  const currSym = curr === "CNY" ? "¥" : curr === "INR" ? "₹" : curr === "EUR" ? "€" : "$";

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 100020, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ position: "absolute", inset: 0, background: "rgba(15,23,42,0.45)", backdropFilter: "blur(2px)" }} onClick={onClose} />
      <div style={{ position: "relative", width: "540px", maxWidth: "94vw", background: "#ffffff", borderRadius: "12px", padding: "24px", boxShadow: "0 20px 40px rgba(0,0,0,0.2)", maxHeight: "90vh", overflowY: "auto" }}>
        
        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "18px", borderBottom: "1px solid #e2e8f0", paddingBottom: "12px" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
              Edit Quotation — {quote.quote_number}
            </h3>
            <div style={{ fontSize: "12px", color: "#64748b", marginTop: "2px" }}>
              Supplier: <strong>{quote.supplier_name || "—"}</strong>
            </div>
          </div>
          <button type="button" onClick={onClose} style={{ background: "none", border: "none", fontSize: "18px", cursor: "pointer", color: "#64748b" }}>✕</button>
        </div>

        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
          {/* Quantity & Unit Price */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
            <div>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                Quantity *
              </label>
              <input
                type="number"
                min="0.01"
                step="any"
                value={quantity}
                onChange={(e) => handleQuantityChange(e.target.value)}
                style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: `1px solid ${errors.quantity ? "#ef4444" : "#cbd5e1"}`, fontSize: "13px" }}
              />
              {errors.quantity && <span style={{ color: "#ef4444", fontSize: "11px" }}>{errors.quantity}</span>}
            </div>

            <div>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                Unit Price *
              </label>
              <input
                type="number"
                min="0"
                step="any"
                value={unitPrice}
                onChange={(e) => handleUnitPriceChange(e.target.value)}
                style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: `1px solid ${errors.unitPrice ? "#ef4444" : "#cbd5e1"}`, fontSize: "13px" }}
              />
              {errors.unitPrice && <span style={{ color: "#ef4444", fontSize: "11px" }}>{errors.unitPrice}</span>}
            </div>
          </div>

          {/* Currency & Total Value */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
            <div>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                Currency
              </label>
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
                style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
              >
                <option value="USD">USD ($)</option>
                <option value="CNY">CNY (¥)</option>
                <option value="INR">INR (₹)</option>
                <option value="EUR">EUR (€)</option>
              </select>
            </div>

            <div>
              <label style={{ display: "block", fontSize: "12.5px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                Total Quoted Value
              </label>
              <div style={{ padding: "7px 10px", borderRadius: "6px", background: "#f1f5f9", border: "1px solid #e2e8f0", fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                {currSym}{parseFloat(totalCost || "0").toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} {curr}
              </div>
            </div>
          </div>

          {/* Expected Receiving Date */}
          <div>
            <label style={{ display: "block", fontSize: "12.5px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
              Expected Receiving / Lead Time Date
            </label>
            <input
              type="date"
              min={new Date().toISOString().split("T")[0]}
              value={expDate}
              onChange={(e) => setExpDate(e.target.value)}
              style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
            />
          </div>

          {/* Terms & Conditions */}
          <div>
            <label style={{ display: "block", fontSize: "12.5px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
              Terms & Conditions
            </label>
            <textarea
              rows={2}
              value={terms}
              onChange={(e) => setTerms(e.target.value)}
              placeholder="e.g. 30% deposit, balance before shipment, FOB Ningbo"
              style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", resize: "vertical" }}
            />
          </div>

          {/* Negotiation & Sales Remarks */}
          <div>
            <label style={{ display: "block", fontSize: "12.5px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
              Negotiation & Sales Remarks
            </label>
            <textarea
              rows={2}
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              placeholder="e.g. Final price negotiated down from 750 to 700"
              style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", resize: "vertical" }}
            />
          </div>

          {/* Footer Actions */}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "10px", borderTop: "1px solid #e2e8f0", paddingTop: "14px" }}>
            <button type="button" onClick={onClose} disabled={saving} className="btn btn-secondary" style={{ padding: "7px 16px", fontSize: "13px" }}>
              Cancel
            </button>
            <button type="submit" disabled={saving} className="btn btn-primary" style={{ padding: "7px 20px", fontSize: "13px" }}>
              {saving ? "Saving..." : "Save Changes"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function ProductInfoModal({ item, onClose }: { item: InquiryItem | null; onClose: () => void }) {
  if (!item) return null;
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 100020, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ position: "absolute", inset: 0, background: "rgba(15,23,42,0.45)", backdropFilter: "blur(2px)" }} onClick={onClose} />
      <div style={{ position: "relative", width: "500px", maxWidth: "92vw", background: "#ffffff", borderRadius: "12px", padding: "24px", boxShadow: "0 20px 40px rgba(0,0,0,0.2)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px", borderBottom: "1px solid #e2e8f0", paddingBottom: "10px" }}>
          <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
            📦 Product Info — {item.product_name || item.product_name_tally}
          </h3>
          <button type="button" onClick={onClose} style={{ background: "none", border: "none", fontSize: "18px", cursor: "pointer", color: "#64748b" }}>✕</button>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", fontSize: "13px" }}>
          <div><strong>Product Code:</strong> {item.product_code || "—"}</div>
          <div><strong>Quantity:</strong> {item.quantity} {item.uom_name || item.uom_code || ""}</div>
          <div><strong>Pkg Qty:</strong> {item.packaging_quantity || 10}</div>
          <div><strong>Pkg Unit Weight:</strong> {item.packaging_gross_weight || 20} KG</div>
          <div><strong>Pkg Unit CBM:</strong> {item.packaging_unit_cbm || 3.5} CBM</div>
          <div><strong>Status:</strong> {statusLabel(item.status)}</div>
          {item.brand_preference && <div style={{ gridColumn: "span 2" }}><strong>Brand Preference:</strong> {item.brand_preference}</div>}
          {item.product_specs_remarks && <div style={{ gridColumn: "span 2" }}><strong>Specs / Remarks:</strong> {item.product_specs_remarks}</div>}
          {item.requires_license && (
            <div style={{ gridColumn: "span 2", color: "#dc2626", fontWeight: 600 }}>
              ⚠️ Requires License/Certificate: {item.license_details || "Yes"}
            </div>
          )}
        </div>

        <div style={{ marginTop: "20px", textAlign: "right" }}>
          <button type="button" onClick={onClose} className="btn btn-secondary" style={{ padding: "6px 14px", fontSize: "13px" }}>Close</button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Modals                                                              */
/* ------------------------------------------------------------------ */

function AddItemModal({
  defaultBuyerId,
  defaultConsignmentCodeId,
  onClose,
  onSaved,
  onError,
}: {
  defaultBuyerId: string;
  defaultConsignmentCodeId?: string;
  onClose: () => void;
  onSaved: () => void;
  onError: (err: unknown) => void;
}) {
  const [form, setForm] = useState({
    ...EMPTY_ITEM_FORM,
    buyer_id: defaultBuyerId || "",
    consignment_code_id: defaultConsignmentCodeId || "",
  });
  const [status, setStatus] = useState<"proposed" | "approved">("proposed");
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [selectedUom, setSelectedUom] = useState<string>("");
  const [selectedProductLicense, setSelectedProductLicense] = useState<string | null>(null);

  // Sync buyer_id if defaultBuyerId changes
  useEffect(() => {
    if (defaultBuyerId && !form.buyer_id) {
      setForm((f) => ({ ...f, buyer_id: defaultBuyerId }));
    }
  }, [defaultBuyerId, form.buyer_id]);

  const codeFetcher = useCallback(
    async (term: string, signal: AbortSignal): Promise<DropdownOption[]> => {
      try {
        const query = defaultBuyerId ? toQueryString({ buyer_id: defaultBuyerId }) : "";
        const { data } = await apiGet<any>(`/inquiries/consignment-codes${query}`, { signal });
        const list = Array.isArray(data) ? data : data?.data || [];
        return list
          .filter((c: any) => (c.code || "").toLowerCase().includes(term.toLowerCase()))
          .map((c: any) => ({ value: c.id, label: c.code }));
      } catch {
        return [];
      }
    },
    [defaultBuyerId]
  );

  const codeLabel = useCallback(
    async (id: string) => {
      try {
        const query = defaultBuyerId ? toQueryString({ buyer_id: defaultBuyerId }) : "";
        const { data } = await apiGet<any>(`/inquiries/consignment-codes${query}`);
        const list = Array.isArray(data) ? data : data?.data || [];
        return list.find((c: any) => c.id === id)?.code || id;
      } catch {
        return id;
      }
    },
    [defaultBuyerId]
  );

  const productFetcher = useCallback(
    async (term: string, signal: AbortSignal): Promise<DropdownOption[]> => {
      try {
        let cleanTerm = term.trim();
        const codeMatch = cleanTerm.match(/\(([^)]+)\)$/);
        if (codeMatch && codeMatch[1]) {
          cleanTerm = codeMatch[1].trim();
        } else if (cleanTerm.includes("—")) {
          cleanTerm = cleanTerm.split("—")[0].trim();
        }
        const { data } = await apiGet<any>(
          "/masters/products" + toQueryString({ search: cleanTerm, page: 1, page_size: 20, sort_order: "asc", status: "active" }),
          { signal }
        );
        const list = Array.isArray(data) ? data : data?.data || [];
        return list.map((d: any) => ({
          value: d.id,
          label: `${d.product_code || ""} — ${d.product_name || d.product_name_tally || "Product"}`,
        }));
      } catch {
        return [];
      }
    },
    []
  );

  const productLabel = useCallback(async (id: string) => {
    try {
      const { data } = await apiGet<any>(`/masters/products/${id}`);
      return `${data.product_code || ""} — ${data.product_name || data.product_name_tally || id}`;
    } catch {
      return id;
    }
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;

    if (!form.consignment_code_id) {
      setModalError("Consignment Code is required.");
      return;
    }
    if (!form.product_id) {
      setModalError("Product Name is required.");
      return;
    }
    if (!form.quantity || Number(form.quantity) <= 0) {
      setModalError("Quantity must be greater than 0.");
      return;
    }

    const resolvedBuyerId = form.buyer_id || defaultBuyerId;
    if (!resolvedBuyerId) {
      setModalError("Buyer ID is missing. Please re-open the modal or re-select consignment code.");
      return;
    }

    setSubmitting(true);
    setModalError(null);
    try {
      await apiPost("/inquiries/items", {
        buyer_id: resolvedBuyerId,
        consignment_code_id: form.consignment_code_id,
        product_id: form.product_id,
        quantity: Number(form.quantity),
        brand_preference: form.brand_preference || null,
        product_specs_remarks: form.product_specs_remarks || null,
        status,
      });
      onSaved();
    } catch (err: any) {
      const msg = err?.response?.data?.message || err?.message || "Failed to add inquiry item. Please check the inputs.";
      setModalError(msg);
      onError(err);
    } finally {
      setSubmitting(false);
    }
  }

  const handleProductSelect = async (v: string | null) => {
    const prodId = v || "";
    setForm((f) => ({ ...f, product_id: prodId }));
    setModalError(null);

    if (prodId) {
      try {
        const { data: prod } = await apiGet<any>(`/masters/products/${prodId}`);
        if (prod) {
          const uomStr = prod.uom?.name || prod.uom?.code || prod.uom_name || "";
          setSelectedUom(uomStr);
          if (prod.license_certificate_required && prod.license_certificate_required.trim()) {
            setSelectedProductLicense(prod.license_certificate_required);
          } else {
            setSelectedProductLicense(null);
          }
          setForm((f) => ({
            ...f,
            product_id: prodId,
            product_specs_remarks: prod.specification || prod.description || f.product_specs_remarks,
            brand_preference: prod.brand?.name || prod.brand_name || f.brand_preference,
          }));
        }
      } catch {
        /* ignore */
      }
    } else {
      setSelectedUom("");
      setSelectedProductLicense(null);
    }
  };

  return (
    <ModalShell title="Add Inquiry Item" onClose={onClose}>
      <form onSubmit={handleSubmit}>
        {modalError && (
          <div
            style={{
              background: "#fef2f2",
              border: "1px solid #fecaca",
              color: "#dc2626",
              padding: "9px 13px",
              borderRadius: "8px",
              fontSize: "12.5px",
              marginBottom: "14px",
              display: "flex",
              alignItems: "center",
              gap: "8px",
            }}
          >
            <span>⚠️</span>
            <span>{modalError}</span>
          </div>
        )}

        <label style={labelStyle}>Consignment Code *</label>
        <SearchableDropdown
          value={form.consignment_code_id}
          onChange={(v) => {
            setForm((f) => ({ ...f, consignment_code_id: v || "" }));
            setModalError(null);
          }}
          placeholder="e.g. FB1"
          fetchOptions={codeFetcher}
          fetchLabelForValue={codeLabel}
        />

        <label style={{ ...labelStyle, marginTop: 12 }}>Product Name *</label>
        <SearchableDropdown
          value={form.product_id}
          onChange={(v) => handleProductSelect(v)}
          placeholder="Search products…"
          fetchOptions={productFetcher}
          fetchLabelForValue={productLabel}
        />

        {selectedProductLicense && (
          <div
            style={{
              marginTop: "8px",
              background: "#fee2e2",
              border: "1px solid #fca5a5",
              color: "#b91c1c",
              padding: "7px 12px",
              borderRadius: "6px",
              fontSize: "12px",
              fontWeight: 700,
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            ⚠️ License / Certificate Needed: {selectedProductLicense}
          </div>
        )}

        <div style={{ marginTop: 12 }}>
          <TextField
            id="quantity"
            label={selectedUom ? `Quantity * (${selectedUom})` : "Quantity *"}
            required
            type="number"
            value={form.quantity}
            onChange={(v) => {
              setForm((f) => ({ ...f, quantity: v }));
              setModalError(null);
            }}
          />
        </div>
        <div style={{ marginTop: 12 }}>
          <TextField
            id="brand_preference"
            label="Brand Preference (optional)"
            value={form.brand_preference}
            onChange={(v) => setForm((f) => ({ ...f, brand_preference: v }))}
          />
        </div>
        <div style={{ marginTop: 12 }}>
          <TextAreaField
            id="product_specs_remarks"
            label="Product Specs / Remarks (optional)"
            rows={2}
            value={form.product_specs_remarks}
            onChange={(v) => setForm((f) => ({ ...f, product_specs_remarks: v }))}
          />
        </div>
        <div style={{ marginTop: 12 }}>
          <SelectField id="status" label="Status" value={status} onChange={(v) => setStatus(v as "proposed" | "approved")}>
            <option value="proposed">Proposed</option>
            <option value="approved">Approved</option>
          </SelectField>
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting}
            style={submitting ? { cursor: "default", opacity: 0.7 } : undefined}
          >
            {submitting ? "Adding…" : "Add Item"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

function ShiftItemModal({
  buyerId,
  item,
  onClose,
  onShifted,
  onError,
}: {
  buyerId: string;
  item: InquiryItem;
  onClose: () => void;
  onShifted: () => void;
  onError: (err: unknown) => void;
}) {
  const [targetCodeId, setTargetCodeId] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const codeFetcher = useCallback(
    async (term: string, signal: AbortSignal): Promise<DropdownOption[]> => {
      const { data } = await apiGet<ConsignmentCode[]>(`/inquiries/consignment-codes${toQueryString({ buyer_id: buyerId })}`, { signal });
      return data.filter((c) => c.code.toLowerCase().includes(term.toLowerCase())).map((c) => ({ value: c.id, label: c.code }));
    },
    [buyerId]
  );

  const codeLabel = useCallback(async (id: string) => {
    const { data } = await apiGet<ConsignmentCode[]>(`/inquiries/consignment-codes${toQueryString({ buyer_id: buyerId })}`);
    return data.find((c) => c.id === id)?.code || id;
  }, [buyerId]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return; // Phase 7: ignore a second click while the first save is still in flight
    if (!targetCodeId) return;
    setSubmitting(true);
    try {
      await apiPost(`/inquiries/${item.inquiry_id}/items/${item.id}/shift`, { to_consignment_code_id: targetCodeId });
      onShifted();
    } catch (err) {
      onError(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalShell title="Shift Item to Another Consignment" onClose={onClose}>
      <form onSubmit={handleSubmit}>
        <label style={labelStyle}>Move to Consignment Code *</label>
        <SearchableDropdown value={targetCodeId} onChange={(v) => setTargetCodeId(v || "")} placeholder="e.g. FB2" fetchOptions={codeFetcher} fetchLabelForValue={codeLabel} />
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting}
            style={submitting ? { cursor: "default", opacity: 0.7 } : undefined}
          >
            {submitting ? "Shifting…" : "Shift Item"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

function ProcurementRemarksModal({
  inquiryId,
  item,
  onClose,
  onSaved,
  onError,
}: {
  inquiryId: string;
  item: InquiryItem;
  onClose: () => void;
  onSaved: () => void;
  onError: (err: unknown) => void;
}) {
  const [remarks, setRemarks] = useState(item.procurement_remarks || "");
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return; // Phase 7: ignore a second click while the first save is still in flight
    setSubmitting(true);
    try {
      await apiPatch(`/inquiries/${inquiryId}/items/${item.id}/procurement-remarks`, { remarks: remarks || null });
      onSaved();
    } catch (err) {
      onError(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalShell title="Procurement Team Remarks" onClose={onClose}>
      <form onSubmit={handleSubmit}>
        <TextAreaField id="remarks" label="Remarks (by Yinglima China Procurement Team)" rows={4} value={remarks} onChange={setRemarks} />
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting}
            style={submitting ? { cursor: "default", opacity: 0.7 } : undefined}
          >
            {submitting ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

function ModalShell({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 70, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ position: "absolute", inset: 0, background: "rgba(15,23,42,0.35)" }} onClick={onClose} />
      <div style={{ position: "relative", width: 480, maxWidth: "92vw", maxHeight: "88vh", overflowY: "auto", background: "#fff", borderRadius: 10, boxShadow: "0 12px 32px rgba(0,0,0,0.18)", padding: 22 }}>
        <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 14 }}>{title}</div>
        {children}
      </div>
    </div>
  );
}

interface QuickItemRow {
  id: string;
  product_id: string;
  product_name: string;
  uom_name: string;
  quantity: string;
  brand_preference: string;
  product_specs_remarks: string;
  requires_license: boolean;
  license_details?: string | null;
}

function QuickInquiryDrawer({
  initialBuyerId = "",
  onClose,
  onSaved,
  onError,
}: {
  initialBuyerId?: string;
  onClose: () => void;
  onSaved: () => void;
  onError: (err: unknown) => void;
}) {
  const { profile } = useAuth();
  const [companies, setCompanies] = useState<any[]>([]);
  const [uoms, setUoms] = useState<any[]>([]);

  const [selectedBuyerId, setSelectedBuyerId] = useState(initialBuyerId || "");
  const [consignmentCodes, setConsignmentCodes] = useState<ConsignmentCode[]>([]);
  const [selectedCodeId, setSelectedCodeId] = useState("");
  const [customNewCode, setCustomNewCode] = useState("");
  const [isCreatingNewCode, setIsCreatingNewCode] = useState(false);

  const [items, setItems] = useState<QuickItemRow[]>([
    {
      id: `row_${Date.now()}_1`,
      product_id: "",
      product_name: "",
      uom_name: "",
      quantity: "",
      brand_preference: "",
      product_specs_remarks: "",
      requires_license: false,
    },
  ]);

  const [saving, setSaving] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [trashConflict, setTrashConflict] = useState<TrashConflictInfo | null>(null);

  const stampedDateStr = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" });
  const stampedUserName = String(profile?.display_name || profile?.full_name || [profile?.first_name, profile?.last_name].filter(Boolean).join(" ").trim() || profile?.email || "Salesperson");

  useEffect(() => {
    (async () => {
      try {
        const [compRes, uomRes] = await Promise.all([
          apiGet<any>("/buyers?page_size=200&is_active=true"),
          apiGet<any[]>("/masters/uom"),
        ]);
        const buyersList = Array.isArray(compRes.data) ? compRes.data : compRes.data?.data || [];
        const formattedBuyers = buyersList.map((b: any) => ({
          ...b,
          name: b.company_name || b.name || "Unnamed Buyer",
        }));
        setCompanies(formattedBuyers);
        setUoms(uomRes.data);
      } catch (err) {
        onError(err);
      }
    })();
  }, [onError]);

  const [allConsignmentCodes, setAllConsignmentCodes] = useState<ConsignmentCode[]>([]);

  useEffect(() => {
    (async () => {
      try {
        const { data } = await apiGet<ConsignmentCode[]>("/inquiries/consignment-codes");
        setAllConsignmentCodes(data);
      } catch {
        setAllConsignmentCodes([]);
      }
    })();
  }, [selectedBuyerId]);

  useEffect(() => {
    if (!selectedBuyerId) {
      setConsignmentCodes([]);
      setSelectedCodeId("");
      return;
    }
    (async () => {
      try {
        const { data } = await apiGet<ConsignmentCode[]>(`/inquiries/consignment-codes${toQueryString({ buyer_id: selectedBuyerId })}`);
        setConsignmentCodes(data);
        if (data.length > 0 && initialBuyerId === selectedBuyerId) {
          setSelectedCodeId(data[0].id);
          setIsCreatingNewCode(false);
        } else {
          setSelectedCodeId("__NEW__");
          setIsCreatingNewCode(true);
        }
      } catch {
        setConsignmentCodes([]);
        setSelectedCodeId("__NEW__");
        setIsCreatingNewCode(true);
      }
    })();
  }, [selectedBuyerId, initialBuyerId]);

  useEffect(() => {
    if (!selectedBuyerId || !selectedCodeId || selectedCodeId === "__NEW__") {
      setItems([
        {
          id: `row_${Date.now()}_1`,
          product_id: "",
          product_name: "",
          uom_name: "",
          quantity: "",
          brand_preference: "",
          product_specs_remarks: "",
          requires_license: false,
        },
      ]);
      return;
    }
    (async () => {
      try {
        const { data: consignments } = await apiGet<any[]>(`/inquiries/companies/${selectedBuyerId}`);
        const matchingInquiry = consignments.find((c) => c.consignment_code_id === selectedCodeId);
        if (matchingInquiry) {
          const { data: inqItems } = await apiGet<any[]>(`/inquiries/${matchingInquiry.id}/items`);
          if (Array.isArray(inqItems) && inqItems.length > 0) {
            const mappedRows: QuickItemRow[] = inqItems.map((item) => {
              return {
                id: item.id,
                product_id: item.product_id,
                product_name: item.product_name || item.product_name_tally || "",
                uom_name: item.uom_name || "",
                quantity: String(item.quantity || ""),
                brand_preference: item.brand_preference || "",
                product_specs_remarks: item.product_specs_remarks || "",
                requires_license: Boolean(item.requires_license),
                license_details: item.license_details || null,
              };
            });
            setItems(mappedRows);
          }
        }
      } catch {
      }
    })();
  }, [selectedBuyerId, selectedCodeId]);

  const [selectedBuyer, setSelectedBuyer] = useState<any | null>(null);

  useEffect(() => {
    if (!selectedBuyerId) {
      setSelectedBuyer(null);
      return;
    }
    const found = companies.find((c) => c.id === selectedBuyerId);
    if (found) {
      setSelectedBuyer(found);
      return;
    }
    (async () => {
      try {
        const { data } = await apiGet<any>(`/buyers/${selectedBuyerId}`);
        if (data) {
          const formatted = {
            ...data,
            name: data.company_name || data.name || "Unnamed Buyer",
          };
          setSelectedBuyer(formatted);
          setCompanies((prev) => [formatted, ...prev.filter((p) => p.id !== data.id)]);
        }
      } catch {
        /* ignore */
      }
    })();
  }, [selectedBuyerId, companies]);

  const recommendedCode = useMemo(() => {
    if (!selectedBuyer) return "";
    const name = String(selectedBuyer.name || selectedBuyer.company_name || "").trim();
    const code = selectedBuyer.code;

    let prefix = "";
    if (code && String(code).trim()) {
      prefix = String(code).trim().toUpperCase();
    } else {
      const lower = name.toLowerCase();
      if (lower.includes("yinglima")) prefix = "YG";
      else if (lower.includes("food") || lower.includes("f&b") || lower.includes("f & b")) prefix = "FB";
      else if (lower.includes("one stop") || lower.includes("onestop")) prefix = "OS";
      else if (lower.includes("inhyma")) prefix = "INM";
      else {
        const words = name.replace(/[^a-zA-Z0-9\s]/g, "").trim().split(/\s+/).filter(Boolean);
        const alphaWords = words.filter((w) => /^[a-zA-Z]/.test(w));
        if (alphaWords.length >= 2) {
          prefix = alphaWords.map((w) => w[0]).join("").toUpperCase();
        } else if (alphaWords.length === 1 && alphaWords[0].length >= 3) {
          prefix = alphaWords[0].slice(0, 3).toUpperCase();
        } else if (words.length >= 1) {
          prefix = words[0].slice(0, 2).toUpperCase();
        } else {
          prefix = "CS";
        }
      }
    }

    if (!prefix) prefix = "CS";

    const matchingCodes = allConsignmentCodes.filter((c) => c.code && c.code.toUpperCase().startsWith(prefix));
    let maxNum = 0;
    matchingCodes.forEach((c) => {
      const num = parseInt(c.code.toUpperCase().replace(prefix, ""), 10);
      if (!isNaN(num) && num > maxNum) maxNum = num;
    });
    return `${prefix}${maxNum + 1}`;
  }, [selectedBuyer, allConsignmentCodes]);

  useEffect(() => {
    if (recommendedCode && isCreatingNewCode) {
      setCustomNewCode(recommendedCode);
    }
  }, [recommendedCode, isCreatingNewCode]);

  const handleAddItemRow = () => {
    setItems((prev) => [
      ...prev,
      {
        id: `row_${Date.now()}_${prev.length + 1}`,
        product_id: "",
        product_name: "",
        uom_name: "",
        quantity: "",
        brand_preference: "",
        product_specs_remarks: "",
        requires_license: false,
      },
    ]);
  };

  const handleRemoveItemRow = (index: number) => {
    if (items.length <= 1) return;
    setItems((prev) => prev.filter((_, i) => i !== index));
  };

  const handleProductSelect = async (index: number, productId: string, directProduct?: any) => {
    if (!productId && !directProduct) {
      const updated = [...items];
      updated[index] = {
        ...updated[index],
        product_id: "",
        product_name: "",
        uom_name: "",
        requires_license: false,
      };
      setItems(updated);
      return;
    }

    if (directProduct) {
      const uomObj = uoms.find((u) => u.id === directProduct.uom_id);
      const licReq = directProduct.license_certificate_required;
      const updated = [...items];
      updated[index] = {
        ...updated[index],
        product_id: directProduct.id,
        product_name: directProduct.product_name_tally || directProduct.product_name,
        uom_name: uomObj ? `${uomObj.name} (${uomObj.code})` : (directProduct.uom?.name || "NOS"),
        brand_preference: updated[index].brand_preference || directProduct.brand_name || directProduct.brand?.name || "",
        product_specs_remarks: directProduct.specification || directProduct.description || "",
        requires_license: Boolean(licReq && licReq.trim()),
        license_details: licReq || null,
      };
      setItems(updated);
      return;
    }

    let pickedProduct: any = null;
    try {
      const { data } = await apiGet<any>(`/masters/products/${productId}`);
      pickedProduct = data;
    } catch {
    }

    if (pickedProduct) {
      const uomObj = uoms.find((u) => u.id === pickedProduct.uom_id);
      const licReq = pickedProduct.license_certificate_required;
      const updated = [...items];
      updated[index] = {
        ...updated[index],
        product_id: pickedProduct.id,
        product_name: pickedProduct.product_name_tally || pickedProduct.product_name,
        uom_name: uomObj ? `${uomObj.name} (${uomObj.code})` : (pickedProduct.uom?.name || ""),
        brand_preference: updated[index].brand_preference || pickedProduct.brand_name || "",
        product_specs_remarks: pickedProduct.specification || pickedProduct.description || "",
        requires_license: Boolean(licReq && licReq.trim()),
        license_details: licReq || null,
      };
      setItems(updated);
    }
  };

  const handleUpdateItemField = (index: number, field: keyof QuickItemRow, val: any) => {
    const updated = [...items];
    updated[index] = { ...updated[index], [field]: val };
    setItems(updated);
  };

  const buyerFetcher: FetchOptions = useCallback(
    async (term, signal) => {
      const { data } = await apiGet<any>("/buyers" + toQueryString({ search: term, limit: 20, status: "active" }), { signal });
      const list = Array.isArray(data) ? data : (data?.data || []);
      return list.map((b: any) => ({
        value: b.id,
        label: b.company_name || b.name || "Unnamed Buyer",
      }));
    },
    []
  );

  const buyerLabel = useCallback(async (id: string) => {
    try {
      const { data } = await apiGet<any>(`/buyers/${id}`);
      return data.company_name || data.name || id;
    } catch {
      return id;
    }
  }, []);

  const productFetcher: FetchOptions = useCallback(
    async (term, signal) => {
      let cleanTerm = term.trim();
      const codeMatch = cleanTerm.match(/\(([^)]+)\)$/);
      if (codeMatch && codeMatch[1]) {
        cleanTerm = codeMatch[1].trim();
      } else if (cleanTerm.includes("—")) {
        cleanTerm = cleanTerm.split("—")[0].trim();
      }
      const { data } = await apiGet<any[]>(
        "/masters/products" + toQueryString({ search: cleanTerm, page: 1, page_size: 20, sort_order: "asc", status: "active" }),
        { signal }
      );
      const list = Array.isArray(data) ? data : (data as any)?.data || [];
      return list.map((d: any) => ({
        value: d.id,
        label: `${d.product_name_tally || d.product_name} (${d.product_code || "NO-CODE"})`,
      }));
    },
    []
  );

  const productLabel = useCallback(async (id: string) => {
    try {
      const { data } = await apiGet<any>(`/masters/products/${id}`);
      return `${data.product_name_tally || data.product_name} (${data.product_code || "NO-CODE"})`;
    } catch {
      return id;
    }
  }, []);

  const handleSubmit = async (submitStatus: "proposed" | "approved") => {
    setDrawerError(null);
    if (!selectedBuyerId) {
      setDrawerError("Please select a Buyer Company.");
      return;
    }
    const validItems = items.filter((i) => i.product_id && parseFloat(i.quantity) > 0);
    if (validItems.length === 0) {
      setDrawerError("Please add at least one product with valid quantity.");
      return;
    }

    setSaving(true);
    try {
      let finalCodeId = selectedCodeId;

      if (isCreatingNewCode || !finalCodeId || finalCodeId === "__NEW__") {
        const codeToCreate = (customNewCode.trim() || recommendedCode || "").toUpperCase();
        if (!codeToCreate) {
          setDrawerError("Please enter a Consignment Code (e.g. INM1, FB1, T1).");
          setSaving(false);
          return;
        }

        // Check if this consignment code already exists locally or globally
        const existingCodeObj =
          (consignmentCodes || []).find((c) => (c.code || "").toUpperCase() === codeToCreate) ||
          (allConsignmentCodes || []).find((c) => (c.code || "").toUpperCase() === codeToCreate);

        if (existingCodeObj) {
          if (existingCodeObj.buyer_id && existingCodeObj.buyer_id !== selectedBuyerId) {
            setDrawerError(`Consignment code "${codeToCreate}" is already owned by another buyer company. Please choose a different code.`);
            setSaving(false);
            return;
          }
          finalCodeId = existingCodeObj.id;
        } else {
          try {
            const createRes = await apiPost<ConsignmentCode>("/inquiries/consignment-codes", {
              code: codeToCreate,
              label: `${selectedBuyer?.name || ""} Consignment ${codeToCreate}`,
              buyer_id: selectedBuyerId,
              branch_id: null,
            });
            finalCodeId = createRes.data.id;
          } catch (createErr: any) {
            // If backend says already exists (409 Conflict), re-fetch and link to existing code
            const { data: refreshedCodes } = await apiGet<ConsignmentCode[]>("/inquiries/consignment-codes");
            const found = (refreshedCodes || []).find((c) => (c.code || "").toUpperCase() === codeToCreate);
            if (found) {
              if (found.buyer_id && found.buyer_id !== selectedBuyerId) {
                setDrawerError(`Consignment code "${codeToCreate}" belongs to another buyer company.`);
                setSaving(false);
                return;
              }
              finalCodeId = found.id;
            } else {
              throw createErr;
            }
          }
        }
      }

      // Check if an existing inquiry consignment exists for this buyer & code
      let matchingInquiry: any = null;
      if (finalCodeId && finalCodeId !== "__NEW__") {
        try {
          const { data: consignments } = await apiGet<any[]>(`/inquiries/companies/${selectedBuyerId}`);
          matchingInquiry = (consignments || []).find((c) => c.consignment_code_id === finalCodeId);
        } catch {
          matchingInquiry = null;
        }
      }

      if (matchingInquiry) {
        // Safe, non-destructive update: Update existing items, append new items, and preserve quotes/chats
        const existingRows = validItems.filter((i) => !i.id.startsWith("row_"));
        const newRows = validItems.filter((i) => i.id.startsWith("row_"));

        // 1. Update existing items in place
        for (const er of existingRows) {
          try {
            await apiPatch(`/inquiries/${matchingInquiry.id}/items/${er.id}`, {
              quantity: parseFloat(er.quantity),
              brand_preference: er.brand_preference.trim() || null,
              product_specs_remarks: er.product_specs_remarks.trim() || null,
            });
          } catch (patchErr) {
            console.error("Failed to patch item", er.id, patchErr);
          }
        }

        // 2. Append newly added items to this consignment
        if (newRows.length > 0) {
          const bulkPayload = {
            buyer_id: selectedBuyerId,
            consignment_code_id: finalCodeId,
            items: newRows.map((item) => ({
              product_id: item.product_id,
              quantity: parseFloat(item.quantity),
              brand_preference: item.brand_preference.trim() || null,
              product_specs_remarks: item.product_specs_remarks.trim() || null,
              status: submitStatus,
            })),
          };
          await apiPost("/inquiries/items/bulk", bulkPayload);
        }

        // 3. Remove only items that were deleted by the user in this session
        try {
          const { data: currentItemsInDb } = await apiGet<any[]>(`/inquiries/${matchingInquiry.id}/items`);
          const currentValidIds = new Set(existingRows.map((r) => r.id));
          const removedItems = (currentItemsInDb || []).filter((ci: any) => !currentValidIds.has(ci.id));
          if (removedItems.length > 0) {
            await Promise.all(removedItems.map((ri: any) => apiDelete(`/inquiries/${matchingInquiry.id}/items/${ri.id}`)));
          }
        } catch {
          /* ignore delete errors */
        }
      } else {
        // Brand new consignment: Create all items in bulk
        const bulkPayload = {
          buyer_id: selectedBuyerId,
          consignment_code_id: finalCodeId,
          items: validItems.map((item) => ({
            product_id: item.product_id,
            quantity: parseFloat(item.quantity),
            brand_preference: item.brand_preference.trim() || null,
            product_specs_remarks: item.product_specs_remarks.trim() || null,
            status: submitStatus,
          })),
        };
        await apiPost("/inquiries/items/bulk", bulkPayload);
      }

      onSaved();
    } catch (err: any) {
      if (err?.details?.in_trash) {
        setTrashConflict({
          ...err.details,
          custom_action_label: "Restore & Append My Items",
        });
        return;
      }
      const msg = err?.response?.data?.message || err?.message || "Failed to save inquiry. Please check the inputs.";
      setDrawerError(msg);
      onError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleTrashRestored = async () => {
    setTrashConflict(null);
    await handleSubmit("proposed");
  };

  return (
    <>
      <div style={{ position: "fixed", inset: 0, zIndex: 100000, display: "flex", justifyContent: "flex-end" }}>
        <div style={{ position: "absolute", inset: 0, background: "rgba(15,23,42,0.45)", backdropFilter: "blur(3px)" }} onClick={onClose} />

        <div
          style={{
            position: "relative",
            width: "680px",
            maxWidth: "96vw",
            height: "100%",
            background: "#ffffff",
            boxShadow: "-8px 0 24px rgba(0,0,0,0.15)",
            display: "flex",
            flexDirection: "column",
            zIndex: 1,
            animation: "slideLeft 0.25s ease-out",
          }}
        >
          <div style={{ padding: "20px 24px", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <h3 style={{ margin: 0, fontSize: "18px", fontWeight: 800, color: "#0f172a", display: "flex", alignItems: "center", gap: "8px" }}>
                ⚡ Create Quick Inquiry
              </h3>
              <p style={{ margin: "4px 0 0", fontSize: "12px", color: "#64748b" }}>
                Quickly add products &amp; generate consignment requirements.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              style={{ background: "none", border: "none", fontSize: "20px", cursor: "pointer", color: "#64748b", padding: "4px 8px" }}
            >
              ✕
            </button>
          </div>

          <div style={{ flex: 1, overflowY: "auto", padding: "24px", display: "flex", flexDirection: "column", gap: "20px" }}>
            {drawerError && (
              <div
                style={{
                  background: "#fef2f2",
                  border: "1px solid #fecaca",
                  color: "#dc2626",
                  padding: "11px 14px",
                  borderRadius: "8px",
                  fontSize: "13px",
                  fontWeight: 500,
                  display: "flex",
                  alignItems: "center",
                  gap: "10px",
                }}
              >
                <span style={{ fontSize: "16px" }}>⚠️</span>
                <span style={{ flex: 1 }}>{drawerError}</span>
                <button
                  type="button"
                  onClick={() => setDrawerError(null)}
                  style={{ background: "none", border: "none", cursor: "pointer", color: "#dc2626", fontSize: "16px" }}
                >
                  ✕
                </button>
              </div>
            )}
            <div style={{ background: "#f1f5f9", padding: "16px", borderRadius: "10px", border: "1px solid #cbd5e1" }}>
              <div style={{ marginBottom: "14px" }}>
                <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
                  Inquiry By (Buyer Company) *
                </label>
                <SearchableDropdown
                  value={selectedBuyerId}
                  onChange={(val) => setSelectedBuyerId(val || "")}
                  placeholder="Search Buyer Company..."
                  fetchOptions={buyerFetcher}
                  fetchLabelForValue={buyerLabel}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px", alignItems: "center" }}>
                <div>
                  <label style={{ display: "block", fontSize: "12.5px", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
                    Consignment Code *
                  </label>
                  {!isCreatingNewCode && consignmentCodes.length > 0 ? (
                    <div style={{ display: "flex", gap: "8px" }}>
                      <select
                        value={selectedCodeId}
                        onChange={(e) => {
                          if (e.target.value === "__NEW__") {
                            setCustomNewCode(recommendedCode);
                            setIsCreatingNewCode(true);
                          } else {
                            setSelectedCodeId(e.target.value);
                          }
                        }}
                        style={{ flex: 1, padding: "8px 12px", borderRadius: "6px", border: "1px solid #0061f2", fontSize: "13.5px", fontWeight: 700, color: "#0061f2", background: "#eff6ff" }}
                      >
                        <option value="__NEW__">➕ Create New Code ({recommendedCode || "Auto"})</option>
                        {consignmentCodes.map((c) => (
                          <option key={c.id} value={c.id}>📦 Existing Code ({c.code})</option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <div style={{ display: "flex", gap: "8px" }}>
                      <input
                        type="text"
                        placeholder={`e.g. ${recommendedCode}`}
                        value={customNewCode}
                        onChange={(e) => setCustomNewCode(e.target.value.toUpperCase())}
                        style={{ flex: 1, padding: "8px 12px", borderRadius: "6px", border: "1.5px solid #0061f2", fontSize: "13.5px", fontWeight: 700, color: "#0f172a", background: "#f8fafc" }}
                      />
                      {consignmentCodes.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setIsCreatingNewCode(false)}
                          style={{ padding: "6px 10px", background: "#e2e8f0", border: "none", borderRadius: "6px", fontSize: "12px", cursor: "pointer" }}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Date & User Auto Stamping Badge */}
                <div>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "6px" }}>
                    Auto Stamping (Date &amp; User)
                  </label>
                  <div style={{ background: "#ffffff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", fontWeight: 600, color: "#334155", display: "flex", alignItems: "center", gap: "8px" }}>
                    <span>📅 {stampedDateStr}</span>
                    <span style={{ color: "#94a3b8" }}>|</span>
                    <span>👤 {stampedUserName}</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Product Items Repeater Section */}
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
                <h4 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>📦 Product Line Items</h4>
                <button
                  type="button"
                  onClick={handleAddItemRow}
                  style={{ background: "#e0f2fe", color: "#0369a1", border: "1px solid #bae6fd", borderRadius: "6px", padding: "6px 12px", fontSize: "12.5px", fontWeight: 700, cursor: "pointer" }}
                >
                  + Add Item
                </button>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
                {items.map((row, idx) => (
                  <div
                    key={row.id}
                    style={{
                      background: row.requires_license ? "#fef2f2" : "#ffffff",
                      border: row.requires_license ? "2px solid #ef4444" : "1px solid #e2e8f0",
                      borderRadius: "10px",
                      padding: "16px",
                      boxShadow: "0 2px 4px rgba(0,0,0,0.03)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "12px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#64748b" }}>Item #{idx + 1}</span>
                      {items.length > 1 && (
                        <button
                          type="button"
                          onClick={() => handleRemoveItemRow(idx)}
                          style={{ background: "none", border: "none", color: "#ef4444", fontSize: "16px", cursor: "pointer" }}
                          title="Remove Item"
                        >
                          🗑️
                        </button>
                      )}
                    </div>

                    {/* 🔴 RED License Warning Banner */}
                    {row.requires_license && (
                      <div style={{ background: "#fee2e2", border: "1px solid #fca5a5", color: "#b91c1c", padding: "8px 12px", borderRadius: "6px", fontSize: "12px", fontWeight: 700, display: "flex", alignItems: "center", gap: "6px" }}>
                        ⚠️ License / Certificate Needed: {row.license_details || "Import Certificate Required"}
                      </div>
                    )}

                    {/* Product Search & Quantity */}
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: "12px" }}>
                      <div>
                        <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                          Product Name *
                        </label>
                        <SearchableDropdown
                          value={row.product_id}
                          onChange={(val) => handleProductSelect(idx, val || "")}
                          placeholder="Search products…"
                          fetchOptions={productFetcher}
                          fetchLabelForValue={productLabel}
                        />
                      </div>

                      <div>
                        <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                          Quantity {row.uom_name ? `(${row.uom_name})` : ""} *
                        </label>
                        <input
                          type="number"
                          placeholder="e.g. 50"
                          value={row.quantity}
                          onChange={(e) => handleUpdateItemField(idx, "quantity", e.target.value)}
                          style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e0", fontSize: "13px" }}
                        />
                      </div>
                    </div>

                    {/* Brand Preference & Product Specs */}
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                      <div>
                        <label style={{ display: "block", fontSize: "11.5px", color: "#64748b", marginBottom: "4px" }}>
                          Brand Preference (optional)
                        </label>
                        <input
                          type="text"
                          placeholder="Default from master"
                          value={row.brand_preference}
                          onChange={(e) => handleUpdateItemField(idx, "brand_preference", autoTitleCase(e.target.value))}
                          style={{ width: "100%", padding: "6px 10px", borderRadius: "5px", border: "1px solid #cbd5e0", fontSize: "12.5px" }}
                        />
                      </div>

                      <div>
                        <label style={{ display: "block", fontSize: "11.5px", color: "#64748b", marginBottom: "4px" }}>
                          Specs / Remarks (optional)
                        </label>
                        <input
                          type="text"
                          placeholder="Default specs"
                          value={row.product_specs_remarks}
                          onChange={(e) => handleUpdateItemField(idx, "product_specs_remarks", autoTitleCase(e.target.value))}
                          style={{ width: "100%", padding: "6px 10px", borderRadius: "5px", border: "1px solid #cbd5e0", fontSize: "12.5px" }}
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Drawer Footer Actions */}
          <div style={{ padding: "16px 24px", background: "#f8fafc", borderTop: "1px solid #e2e8f0", display: "flex", justifyContent: "flex-end", gap: "12px" }}>
            <button
              type="button"
              onClick={onClose}
              style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "9px 18px", fontSize: "13px", fontWeight: 600, color: "#475569", cursor: "pointer" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => handleSubmit("proposed")}
              style={{ background: "#0061f2", border: "none", borderRadius: "6px", padding: "9px 18px", fontSize: "13px", fontWeight: 600, color: "#ffffff", cursor: "pointer" }}
            >
              {saving ? "Saving..." : "Save as Proposed"}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => handleSubmit("approved")}
              style={{ background: "#16a34a", border: "none", borderRadius: "6px", padding: "9px 18px", fontSize: "13px", fontWeight: 600, color: "#ffffff", cursor: "pointer" }}
            >
              {saving ? "Saving..." : "Save & Approve"}
            </button>
          </div>
        </div>
      </div>

      <TrashConflictModal
        isOpen={Boolean(trashConflict)}
        conflictInfo={trashConflict}
        onClose={() => setTrashConflict(null)}
        onRestored={handleTrashRestored}
      />
    </>
  );
}

const thStyle: React.CSSProperties = {
  padding: "11px 12px",
  textAlign: "left",
  borderBottom: "2px solid #CBD5E1",
  background: "#F8FAFC",
  color: "#0F172A",
  fontWeight: 700,
  fontSize: "12px",
  textTransform: "uppercase",
  letterSpacing: "0.04em",
};
const tdStyle: React.CSSProperties = { padding: "10px 12px", borderBottom: "1px solid #E2E8F0", verticalAlign: "middle" };
const labelStyle: React.CSSProperties = { display: "block", fontSize: 13, fontWeight: 600, color: "#334155", marginBottom: 6 };