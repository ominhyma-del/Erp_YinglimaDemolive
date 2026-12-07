import {
  bindCentralSessionWithExchangeCode,
  establishCentralEcosystemSession,
  requestEcosystemExchangeCode,
  setEcosystemCookie,
} from "@/lib/ecosystemSession";
/**
 * Sign-in page. Exact replica of INHYMA ERP Login Page.
 */

import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate } from "react-router-dom";
import { apiGet, apiPost } from "@/lib/api";
import { Auth } from "@/lib/auth";
import { controlPlaneUrl, createSsoHandoverUrlFromSession, processIncomingSsoHandover, routeForCentralSession } from "@/lib/ssoBridge";
import { getCachedBrandLogo, resolveImageUrl, setBrandLogo, setBrandName, subscribeBrandLogo } from "@/lib/brand";
import { ErrorBanner } from "@/components/ui";
import type { Profile, TokenPair } from "@/types";

const DEFAULT_LOGIN_BRAND = "ERP Portal";

interface PublicOrgInfo {
  company_name: string;
  legal_name?: string | null;
  logo_url?: string | null;
  logo_data?: string | null;
}

function EyeIcon({ visible }: { visible: boolean }) {
  return visible ? (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} width={18} height={18}>
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} width={18} height={18}>
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

/** Vector illustration matching INHYMA ERP login screen: woman working on laptop at desk with chat bubbles */
function LoginIllustration() {
  return (
    <img
      src="/login-illustration.png"
      alt="ERP Login Illustration"
      style={{
        width: "100%",
        maxWidth: "400px",
        height: "auto",
        objectFit: "contain",
        display: "block",
      }}
    />
  );
}

const BRAND_CACHE_KEY = "erp_brand_name";

export function LoginPage() {
  const navigate = useNavigate();
  const [brand, setBrand] = useState(() => {
    try {
      return localStorage.getItem(BRAND_CACHE_KEY) || DEFAULT_LOGIN_BRAND;
    } catch {
      return DEFAULT_LOGIN_BRAND;
    }
  });
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [signingIn, setSigningIn] = useState(() => {
    try {
      return sessionStorage.getItem("ihm_handover_pending") === "1";
    } catch {
      return false;
    }
  });
  const [brandLogo, setBrandLogoState] = useState<string | null>(() => getCachedBrandLogo());
  const [logoLoadError, setLogoLoadError] = useState(false);
  const identifierRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setLogoLoadError(false);
  }, [brandLogo]);

  useEffect(() => {
    return subscribeBrandLogo(setBrandLogoState);
  }, []);

  useEffect(() => {
    let cancelled = false;
    document.title = `Sign In — ${brand}`;

    // Fast background pre-warm & brand check
    (async () => {
      try {
        const { data } = await apiGet<PublicOrgInfo>("/organizations/public");
        if (cancelled || !data) return;
        if (data.company_name) {
          setBrand(data.company_name);
          setBrandName(data.company_name);
          try {
            localStorage.setItem(BRAND_CACHE_KEY, data.company_name);
          } catch {
            /* ignore */
          }
          document.title = `Sign In — ${data.company_name}`;
        }
        const logo = (data.logo_data && data.logo_data.startsWith("data:") ? data.logo_data : data.logo_url) || data.logo_data || null;
        setBrandLogo(logo, data.logo_url || null);
        setBrandLogoState(logo);
      } catch {
        /* fallback to default */
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    identifierRef.current?.focus();
    // If an automatic sign-in (switching ERPs) could not complete, say why instead of showing a bare login page.
    try {
      const notice = sessionStorage.getItem("ihm_login_notice");
      if (notice) {
        sessionStorage.removeItem("ihm_login_notice");
        setError(new Error(notice));
      }
    } catch {
      /* storage unavailable */
    }
    processIncomingSsoHandover().then((result) => {
      setSigningIn(false);
      if (result === "logged-in" || result === "already-logged-in") {
        navigate("/dashboard", { replace: true });
      }
    });
  }, [navigate]);

  if (Auth.isLoggedIn()) {
    return <Navigate to="/dashboard" replace />;
  }

  if (signingIn) {
    return (
      <div
        role="status"
        style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fafc", color: "#334155", fontFamily: "inherit" }}
      >
        <div style={{ textAlign: "center" }}>
          <div style={{ width: 36, height: 36, margin: "0 auto 16px", border: "3px solid #e2e8f0", borderTopColor: "#0284c7", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
          <div style={{ fontSize: "14px", color: "#64748b", fontWeight: 500 }}>ERP loading</div>
        </div>
      </div>
    );
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!identifier.trim() || !password) return;
    setError(null);
    setSubmitting(true);

    const ERP_KEY = "yinglima";
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem("ihm_explicit_logout");
    }
    const typed = identifier.trim();
    const email = typed.includes("@") ? typed : `${typed}@example.com`;

    try {
      // 1. Local sign-in on THIS ERP (works for anyone provisioned here).
      let tokens: TokenPair | null = null;
      let localError: unknown = null;
      try {
        const { data } = await apiPost<TokenPair>("/auth/login", { identifier: typed, password });
        tokens = data;
      } catch (e) {
        localError = e;
      }

      // 2. Ask ERP_Main who this person is and which ERPs they may use.
      //    If the ERP already opened THIS login's central session (session_mode "central"), just read it: its id is
      //    inside the tokens, so signing out later ends exactly this login.  Otherwise (ERP_Main was unreachable for
      //    the ERP, or the local password did not match) fall back to proving identity with the password, as before.
      //    Every password login is its own session: a session id of another login is never reused.
      let central: Awaited<ReturnType<typeof establishCentralEcosystemSession>> = null;
      //    Best: bind this browser with ERP_Main's single-use exchange code (no password goes to ERP_Main, whose
      //    password can differ from this ERP's -- that mismatch is what made the old checks fail with 401).
      if (tokens?.session_mode === "central" && tokens.session_id && tokens.central_exchange_code) {
        central = await bindCentralSessionWithExchangeCode({
          session_id: tokens.session_id,
          email: tokens.central_email || tokens.user?.email || email,
          exchange_code: tokens.central_exchange_code,
        });
      }
      if (!central && tokens?.session_mode === "central" && tokens.session_id) {
        central = await establishCentralEcosystemSession({
          email,
          source_erp: ERP_KEY,
          existing_session_id: tokens.session_id,
        });
      }
      if (!central) {
        central = await establishCentralEcosystemSession({ email, password, source_erp: ERP_KEY });
      }

      if (central) {
        const route = routeForCentralSession(ERP_KEY, central);
        if (route.kind === "redirect" || route.kind === "none") {
          const freshCode = central.exchange_code || (await requestEcosystemExchangeCode(central.session_id));
          const handoffSession = freshCode ? { ...central, exchange_code: freshCode } : central;
          if (route.kind === "redirect") {
            const freshRoute = routeForCentralSession(ERP_KEY, handoffSession);
            window.location.href = freshRoute.kind === "redirect" ? freshRoute.url : route.url;
            return;
          }
          // No ERP access (or no known address for where they belong): the ERP Dashboard -- never a guessed address.
          const dashboard = controlPlaneUrl(handoffSession);
          if (!dashboard) {
            throw new Error("This account cannot open this ERP, and the ERP Dashboard address is not configured. Please contact your administrator.");
          }
          window.location.href = createSsoHandoverUrlFromSession(dashboard, handoffSession);
          return;
        }
        // This ERP is allowed.  If the local password did not match (for example a password change that has
        // not reached this ERP yet) the verified central session is enough: sign in through the handover.
        if (!tokens) {
          window.location.href = createSsoHandoverUrlFromSession(`${window.location.origin}/dashboard`, central);
          return;
        }
      }
      if (!tokens) throw localError ?? new Error("Invalid credentials.");

      const sessionId =
        central?.session_id ||
        (tokens.session_mode === "central" ? tokens.session_id : undefined) ||
        `ihm-sess-${Date.now()}`;
      let resolvedUser: Profile | undefined = tokens.user;
      if (tokens.user) {
        Auth.setSession(tokens, tokens.user, sessionId);
      } else {
        Auth.setSession(tokens, undefined, sessionId);
        try {
          const { data: profile } = await apiGet<Profile>("/auth/profile");
          Auth.updateProfile(profile);
          resolvedUser = profile;
        } catch {
          /* navigate to dashboard regardless */
        }
      }

      if (!central) {
        const sessionData = {
          session_id: sessionId,
          email: resolvedUser?.email || email,
          display_name:
            resolvedUser?.display_name ||
            resolvedUser?.full_name ||
            [resolvedUser?.first_name, resolvedUser?.last_name].filter(Boolean).join(" ").trim() ||
            resolvedUser?.email ||
            email.split("@")[0],
          role: (tokens.user?.role === "super_admin" ? "super_admin" : "admin") as any,
          user_type: (tokens.user?.role === "super_admin" ? "platform_admin" : "global_user") as any,
          allowed_erps: ["yinglima"],
        };
        setEcosystemCookie(sessionData);
      }

      navigate("/dashboard", { replace: true });
    } catch (err) {
      setError(err);
      setSubmitting(false);
    }
  }

  return (
    <div style={{ minHeight: "100vh", width: "100%", background: "#f8fafc", display: "flex", flexDirection: "column" }}>
      {/* Top Header Logo */}
      <header style={{ padding: "10px 32px", background: "#ffffff", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", minHeight: "60px", boxSizing: "border-box" }}>
        {brandLogo && !logoLoadError && resolveImageUrl(brandLogo) ? (
          <Link to="/dashboard" style={{ display: "inline-flex", alignItems: "center", textDecoration: "none", cursor: "pointer" }}>
            <img
              src={resolveImageUrl(brandLogo)}
              alt={`${brand || "ERP"} Logo`}
              crossOrigin="anonymous"
              onError={() => setLogoLoadError(true)}
              style={{ height: "40px", width: "auto", maxWidth: "200px", objectFit: "contain" }}
            />
          </Link>
        ) : (
          <div style={{ height: "40px" }} aria-hidden="true" />
        )}
      </header>

      {/* Main Login Content */}
      <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", padding: "40px 60px" }}>
        <div style={{ width: "100%", maxWidth: "1350px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "160px", flexWrap: "wrap" }}>

          {/* Left Illustration Pane */}
          <div style={{ flex: 1, minWidth: "320px", display: "flex", justifyContent: "center" }}>
            <LoginIllustration />
          </div>

          {/* Right Sign In Form Pane */}
          <div style={{ width: "100%", maxWidth: "380px", background: "transparent", padding: "0", borderRadius: "0", boxShadow: "none", border: "none" }}>
            <h2 style={{ fontSize: "24px", fontWeight: 800, color: "#1e293b", margin: "0 0 6px" }}>Sign In</h2>
            <p style={{ fontSize: "13px", color: "#64748b", margin: "0 0 24px" }}>Welcome Back! Please Signin To Continue.</p>

            <ErrorBanner error={error} />

            <form onSubmit={handleSubmit}>
              <div style={{ marginBottom: "18px" }}>
                <label htmlFor="identifier" style={{ display: "block", fontSize: "13px", fontWeight: "600", color: "#334155", marginBottom: "6px" }}>
                  Username, Email or Mobile Number
                </label>
                <input
                  ref={identifierRef}
                  id="identifier"
                  type="text"
                  placeholder="Username, email, or mobile number"
                  autoComplete="username"
                  required
                  style={{ width: "100%", padding: "10px 14px", fontSize: "14px", borderRadius: "6px", border: "1px solid #cbd5e1", outline: "none" }}
                  value={identifier}
                  onChange={(e) => {
                    setIdentifier(e.target.value);
                    if (error) setError(null);
                  }}
                />
              </div>

              <div style={{ marginBottom: "18px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <label htmlFor="password" style={{ fontSize: "13px", fontWeight: "600", color: "#334155" }}>
                    Password
                  </label>
                  <a
                    href="#"
                    onClick={(e) => {
                      e.preventDefault();
                      alert("Please contact your system administrator to reset your password.");
                    }}
                    style={{ fontSize: "12px", color: "#0061f2", fontWeight: 600, textDecoration: "none" }}
                  >
                    Forgot Password?
                  </a>
                </div>
                <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                  <input
                    id="password"
                    type={passwordVisible ? "text" : "password"}
                    placeholder="Enter your password"
                    required
                    style={{ width: "100%", padding: "10px 40px 10px 14px", fontSize: "14px", borderRadius: "6px", border: "1px solid #cbd5e1", outline: "none" }}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (error) setError(null);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setPasswordVisible((v) => !v)}
                    style={{ position: "absolute", right: "12px", background: "none", border: "none", color: "#64748b", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                  >
                    <EyeIcon visible={passwordVisible} />
                  </button>
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", marginBottom: "24px" }}>
                <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "13px", color: "#475569" }}>
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    style={{ width: "16px", height: "16px", borderRadius: "4px" }}
                  />
                  Remember Me
                </label>
              </div>

              <button
                type="submit"
                disabled={submitting}
                style={{
                  width: "100%",
                  padding: "12px",
                  background: submitting ? "#1e40af" : "#003399",
                  color: "#ffffff",
                  fontSize: "14px",
                  fontWeight: 700,
                  border: "none",
                  borderRadius: "6px",
                  cursor: submitting ? "not-allowed" : "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "8px",
                  transition: "background 0.2s ease",
                }}
              >
                {submitting ? (
                  <>
                    <svg
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      style={{ animation: "spin 0.8s linear infinite" }}
                    >
                      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                    </svg>
                    <span>Signing In...</span>
                  </>
                ) : (
                  "Sign In"
                )}
              </button>
            </form>
          </div>
        </div>
      </div>

      {/* Footer */}
      <footer style={{ padding: "16px 40px", borderTop: "1px solid #e2e8f0", background: "#ffffff", fontSize: "12px", color: "#64748b", textTransform: "uppercase" }}>
        © 2026 CREATED BY <span style={{ fontWeight: 700, color: "#0061f2" }}>INHYMA</span>
      </footer>
    </div>
  );
}