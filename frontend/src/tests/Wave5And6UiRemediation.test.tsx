import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RouteGuard } from "@/App";
import { Auth } from "@/lib/auth";
import * as hooks from "@/lib/hooks";
import {
  isLocalStandaloneSessionId,
  verifyCentralEcosystemSession,
} from "@/lib/ecosystemSession";

describe("Yinglima Waves 4, 5 & 6 Frontend Remediations (AUD-043, AUD-046)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("AUD-043: RouteGuard redirects unauthenticated /inquiries to /login with zero child mount", () => {
    vi.spyOn(Auth, "isLoggedIn").mockReturnValue(false);
    const mounted = vi.fn();
    function InquiriesProbe() {
      mounted();
      return <div>Inquiries Mounted</div>;
    }

    render(
      <MemoryRouter initialEntries={["/inquiries"]}>
        <Routes>
          <Route path="/login" element={<div>Login Screen</div>} />
          <Route
            path="/inquiries"
            element={
              <RouteGuard permission="inquiry.view">
                <InquiriesProbe />
              </RouteGuard>
            }
          />
        </Routes>
      </MemoryRouter>
    );

    expect(mounted).not.toHaveBeenCalled();
    expect(screen.getByText("Login Screen")).toBeTruthy();
  });

  it("AUD-043: RouteGuard blocks unauthorized /planning user without mounting page or firing WS", () => {
    vi.spyOn(Auth, "isLoggedIn").mockReturnValue(true);
    vi.spyOn(hooks, "useAuth").mockReturnValue({
      profile: { id: "u1", username: "emp", full_name: "Emp" } as any,
      isSuperAdmin: false,
      permissions: new Set<string>(["dashboard.view"]),
      hasPermission: () => false,
    } as any);

    const mounted = vi.fn();
    function PlanningProbe() {
      mounted();
      return <div>Planning Grid</div>;
    }

    render(
      <MemoryRouter initialEntries={["/planning"]}>
        <RouteGuard permission="planning.view">
          <PlanningProbe />
        </RouteGuard>
      </MemoryRouter>
    );

    expect(mounted).not.toHaveBeenCalled();
    expect(screen.queryByText("Planning Grid")).toBeNull();
  });

  it("AUD-046: local ylm-sess-* skips central verify and terminal 401 prevents retry storm", async () => {
    expect(isLocalStandaloneSessionId("ylm-sess-abc123")).toBe(true);
    expect(isLocalStandaloneSessionId("loc-abc123")).toBe(true);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ detail: "Unauthorized" }),
    } as Response);

    const localRes = await verifyCentralEcosystemSession("ylm-sess-local-7");
    expect(localRes.active).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();

    const dead1 = await verifyCentralEcosystemSession("central-ylm-dead-401");
    expect(dead1.active).toBe(true);
    expect(dead1.revoked).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const dead2 = await verifyCentralEcosystemSession("central-ylm-dead-401");
    expect(dead2.active).toBe(true);
    expect(dead2.revoked).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
