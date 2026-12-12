import React, { act } from "react"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Window } from "happy-dom"

import type { WorkspaceStatusItem } from "@/lib/workspace/workspaceLabels"

const items: WorkspaceStatusItem[] = [
  { kind: "run", status: "running" },
  { kind: "task", status: "completed" },
  { kind: "actor", actorKind: "team-lead", status: "running" },
  { kind: "baseline", mode: "snapshot-current-work", status: "ready" },
  { kind: "integration", status: "ready" },
  { kind: "check", status: "pass" },
  { kind: "approval", status: "approved" },
  { kind: "artifact", status: "available" },
]

describe("WorkspaceStatusStrip", () => {
  let dom: Window

  beforeEach(() => {
    dom = new Window({ url: "http://localhost/" })
    Object.assign(globalThis, {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      localStorage: dom.localStorage,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
  })

  afterEach(async () => {
    await dom.happyDOM.close()
  })

  test("renders every workspace status label in Arabic RTL without an English fallback", async () => {
    const { useI18nStore } = await import("@/lib/i18n/store")
    const previousLocale = useI18nStore.getState().locale
    try {
      useI18nStore.getState().setLocale("ar")
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (useI18nStore.getState().loadingLocale !== "ar") break
        await new Promise((resolve) => setTimeout(resolve, 0))
      }

      const { createRoot } = await import("react-dom/client")
      const { I18nProvider } = await import("@/lib/i18n")
      const { WorkspaceStatusStrip } = await import("@/components/workspace/WorkspaceStatusStrip")
      const container = document.createElement("div")
      document.body.append(container)
      const root = createRoot(container)
      await act(async () => {
        root.render(<I18nProvider><WorkspaceStatusStrip items={items} /></I18nProvider>)
      })

      expect(document.documentElement.dir).toBe("rtl")
      expect(container.textContent).toContain("قيد التشغيل")
      expect(container.textContent).toContain("قائد الفريق")
      expect(container.textContent).not.toContain("Team Lead")
      expect(container.textContent).not.toContain("Approved")

      const strip = container.querySelector("[data-workspace-status-strip]")
      expect(strip?.className).toContain("flex-wrap")
      expect(strip?.className).toContain("min-w-0")
      for (const badge of container.querySelectorAll("[data-workspace-status-kind]")) {
        expect(badge.className).toContain("max-w-full")
        expect(badge.className).toContain("min-w-0")
      }
      // No fixed pixel width may force an Arabic label out of a 360px phone.
      expect(/\bw-\[\d+px\]/.test(container.innerHTML)).toBe(false)
      expect(container.querySelectorAll("[style]")).toHaveLength(0)

      await act(async () => root.unmount())
      container.remove()
    } finally {
      useI18nStore.getState().setLocale(previousLocale)
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (useI18nStore.getState().loadingLocale !== previousLocale) break
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }
  })
})
