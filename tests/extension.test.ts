import { describe, it, expect, beforeEach, afterAll } from "vitest"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

// Agent dir must be set before the extension (and the modules it imports) load.
const TEST_DIR = join(tmpdir(), "pi-auth-extension-test-" + Date.now())
const AGENT_DIR = join(TEST_DIR, "agent")
const PROJECT = join(TEST_DIR, "projects", "work")

process.env.PI_CODING_AGENT_DIR = AGENT_DIR

const { getActiveProfile } = await import("../src/profiles.js")
const { getDefaultProfile, listPathMappings, normalizeDir, rememberProfileModel, setDefaultProfile } =
  await import("../src/preferences.js")
const extension = (await import("../extensions/index.js")).default

const WORK_AUTH = { anthropic: { type: "api_key", key: "sk-work" } }
const PERSONAL_AUTH = { openai: { type: "api_key", key: "sk-personal" } }

interface Notification {
  message: string
  type: string
}

interface FakeModel {
  provider: string
  id: string
}

/**
 * Minimal stand-ins for the pieces of ExtensionAPI/ExtensionCommandContext the
 * extension touches. Typed loosely on purpose: the point is to exercise the
 * extension's own logic, not pi's types (tsc checks those separately).
 */
function createHarness(options: { cwd?: string; model?: FakeModel; catalog?: FakeModel[] } = {}) {
  const notifications: Notification[] = []
  const commands: Record<string, { handler: (args: string, ctx: any) => Promise<void> }> = {}
  const events: { channel: string; data: unknown }[] = []
  const sessionStartHandlers: ((event: unknown, ctx: any) => Promise<void>)[] = []
  const catalog = options.catalog ?? []
  let refreshCount = 0
  let model: FakeModel | undefined = options.model

  const ctx: any = {
    mode: "print",
    cwd: options.cwd ?? PROJECT,
    get model() {
      return model
    },
    modelRegistry: {
      async refresh(): Promise<unknown> {
        refreshCount++
        return { aborted: false, errors: new Map() }
      },
      find(provider: string, id: string): FakeModel | undefined {
        return catalog.find((entry) => entry.provider === provider && entry.id === id)
      },
    },
    ui: {
      notify: (message: string, type = "info") => notifications.push({ message, type }),
      confirm: async () => true,
    },
  }

  const pi: any = {
    registerCommand: (name: string, options_: { handler: (args: string, ctx: any) => Promise<void> }) => {
      commands[name] = options_
    },
    on: (event: string, handler: (event: unknown, ctx: any) => Promise<void>) => {
      if (event === "session_start") sessionStartHandlers.push(handler)
    },
    events: { emit: (channel: string, data: unknown) => events.push({ channel, data }) },
    setModel: async (next: FakeModel) => {
      model = next
      return true
    },
  }

  extension(pi)

  return {
    ctx,
    notifications,
    events,
    get refreshCount(): number {
      return refreshCount
    },
    get model(): FakeModel | undefined {
      return model
    },
    run: (name: string, args = ""): Promise<void> => commands[name].handler(args, ctx),
    startSession: async (reason = "startup"): Promise<void> => {
      for (const handler of sessionStartHandlers) {
        await handler({ type: "session_start", reason }, ctx)
      }
    },
    messages: (): string[] => notifications.map((n) => n.message),
  }
}

function writeProfile(name: string, data: object): void {
  writeFileSync(join(AGENT_DIR, `auth.json.${name}`), JSON.stringify(data, null, 2))
}

function activeAuth(): unknown {
  return JSON.parse(readFileSync(join(AGENT_DIR, "auth.json"), "utf-8"))
}

beforeEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
  mkdirSync(AGENT_DIR, { recursive: true })
  mkdirSync(PROJECT, { recursive: true })
  writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify(WORK_AUTH, null, 2))
  writeProfile("work", WORK_AUTH)
  writeProfile("personal", PERSONAL_AUTH)
})

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
})

describe("session_start", () => {
  it("does nothing when no default and no mapping exist", async () => {
    const harness = createHarness()
    await harness.startSession()
    expect(harness.refreshCount).toBe(0)
    expect(harness.notifications).toEqual([])
  })

  it("applies the default profile in an unmapped directory", async () => {
    setDefaultProfile("personal")
    const harness = createHarness()

    await harness.startSession()

    expect(activeAuth()).toEqual(PERSONAL_AUTH)
    expect(getActiveProfile()).toBe("personal")
    expect(harness.refreshCount).toBe(1)
    expect(harness.messages()[0]).toContain('Auth profile "personal" (default)')
  })

  it("applies the directory profile instead of the default", async () => {
    setDefaultProfile("work")
    const mapper = createHarness()
    await mapper.run("auth-switch", "personal")

    // Another directory (or another pi session) leaves "work" in auth.json.
    const elsewhere = createHarness({ cwd: join(TEST_DIR, "projects", "other") })
    await elsewhere.run("auth-switch", "work --once")

    const applied = createHarness()
    await applied.startSession()

    expect(activeAuth()).toEqual(PERSONAL_AUTH)
    expect(applied.messages().join("\n")).toContain("this directory")
  })

  it("inherits the mapping of a parent directory", async () => {
    const harness = createHarness()
    await harness.run("auth-switch", "personal")

    const elsewhere = createHarness({ cwd: join(TEST_DIR, "projects", "other") })
    await elsewhere.run("auth-switch", "work --once")

    const child = createHarness({ cwd: join(PROJECT, "src", "main") })
    await child.startSession()

    expect(activeAuth()).toEqual(PERSONAL_AUTH)
  })

  it("does not switch when the wanted profile is already active", async () => {
    setDefaultProfile("personal")
    const first = createHarness()
    await first.startSession()

    const second = createHarness()
    await second.startSession()

    expect(second.refreshCount).toBe(0)
    expect(second.notifications).toEqual([])
  })

  it("warns and keeps credentials when the wanted profile is gone", async () => {
    setDefaultProfile("gone")
    const harness = createHarness()

    await harness.startSession()

    expect(activeAuth()).toEqual(WORK_AUTH)
    expect(harness.refreshCount).toBe(0)
    expect(harness.notifications[0].type).toBe("warning")
  })

  it("restores the model remembered for the profile", async () => {
    setDefaultProfile("personal")
    rememberProfileModel("personal", { provider: "openai", id: "gpt-5" })
    const harness = createHarness({
      model: { provider: "anthropic", id: "sonnet" },
      catalog: [{ provider: "openai", id: "gpt-5" }],
    })

    await harness.startSession()

    expect(harness.model).toEqual({ provider: "openai", id: "gpt-5" })
  })

  it("keeps the session model when resuming, even if a different one is remembered", async () => {
    // Regression: resuming must not clobber the model persisted in the session
    // file with the (possibly stale) model remembered for the profile.
    setDefaultProfile("personal")
    rememberProfileModel("personal", { provider: "openai", id: "gpt-5" })
    const harness = createHarness({
      model: { provider: "moonshot", id: "kimi-k2" },
      catalog: [
        { provider: "openai", id: "gpt-5" },
        { provider: "moonshot", id: "kimi-k2" },
      ],
    })

    await harness.startSession("resume")

    expect(harness.model).toEqual({ provider: "moonshot", id: "kimi-k2" })
  })

  it("keeps the session model when resuming with the profile already active", async () => {
    // Same regression, via the no-op branch: marker already matches, so no auth
    // switch happens — but the model must still not be overridden on resume.
    setDefaultProfile("work")
    const first = createHarness()
    await first.startSession()
    rememberProfileModel("work", { provider: "anthropic", id: "sonnet" })

    const resumed = createHarness({
      model: { provider: "moonshot", id: "kimi-k2" },
      catalog: [{ provider: "anthropic", id: "sonnet" }],
    })
    await resumed.startSession("resume")

    expect(resumed.model).toEqual({ provider: "moonshot", id: "kimi-k2" })
  })

  it("warns on resume when the session model's provider has no credentials under the new profile", async () => {
    setDefaultProfile("personal")
    const harness = createHarness({ model: { provider: "anthropic", id: "sonnet" } })

    await harness.startSession("resume")

    expect(activeAuth()).toEqual(PERSONAL_AUTH)
    expect(harness.model).toEqual({ provider: "anthropic", id: "sonnet" })
    expect(harness.notifications.some((n) => n.type === "warning")).toBe(true)
  })

  it("leaves the model alone when the remembered one is not in the catalog", async () => {
    setDefaultProfile("personal")
    rememberProfileModel("personal", { provider: "openai", id: "retired" })
    const harness = createHarness({ model: { provider: "anthropic", id: "sonnet" } })

    await harness.startSession()

    expect(harness.model).toEqual({ provider: "anthropic", id: "sonnet" })
  })
})

describe("/auth-switch", () => {
  it("switches and remembers the profile for this directory", async () => {
    const harness = createHarness()

    await harness.run("auth-switch", "personal")

    expect(activeAuth()).toEqual(PERSONAL_AUTH)
    expect(listPathMappings()).toEqual([{ path: normalizeDir(PROJECT), profile: "personal" }])
    expect(harness.events[0]).toEqual({
      channel: "auth-profile:changed",
      data: { name: "personal", providers: ["openai"] },
    })
  })

  it("does not remember the directory with --once", async () => {
    const harness = createHarness()

    await harness.run("auth-switch", "personal --once")

    expect(activeAuth()).toEqual(PERSONAL_AUTH)
    expect(listPathMappings()).toEqual([])
    expect(harness.messages()[0]).toContain("this session only")
  })

  it("remembers the model in use for the profile being left", async () => {
    const harness = createHarness({
      model: { provider: "anthropic", id: "sonnet" },
      catalog: [{ provider: "anthropic", id: "sonnet" }],
    })
    await harness.run("auth-switch", "work")
    await harness.run("auth-switch", "personal")

    // Switching back restores the model that was active under "work".
    await harness.run("auth-switch", "work")

    expect(harness.model).toEqual({ provider: "anthropic", id: "sonnet" })
  })

  it("reports unknown profiles without touching auth.json", async () => {
    const harness = createHarness()

    await harness.run("auth-switch", "nope")

    expect(activeAuth()).toEqual(WORK_AUTH)
    expect(harness.notifications[0].type).toBe("error")
  })

  it("warns when the active model's provider is missing from the profile", async () => {
    const harness = createHarness({ model: { provider: "anthropic", id: "sonnet" } })

    await harness.run("auth-switch", "personal")

    expect(harness.notifications.some((n) => n.type === "warning")).toBe(true)
  })
})

describe("/auth-default", () => {
  it("sets the default and drops mappings that repeat it", async () => {
    const harness = createHarness()
    await harness.run("auth-switch", "personal")

    await harness.run("auth-default", "personal")

    expect(getDefaultProfile()).toBe("personal")
    expect(listPathMappings()).toEqual([])
  })

  it("clears the default", async () => {
    const harness = createHarness()
    await harness.run("auth-default", "personal")

    await harness.run("auth-default", "--clear")

    expect(getDefaultProfile()).toBe(null)
  })

  it("rejects unknown profiles", async () => {
    const harness = createHarness()

    await harness.run("auth-default", "nope")

    expect(getDefaultProfile()).toBe(null)
    expect(harness.notifications[0].type).toBe("error")
  })
})

describe("/auth-forget", () => {
  it("removes the mapping so the default applies again", async () => {
    const harness = createHarness()
    await harness.run("auth-default", "work")
    await harness.run("auth-switch", "personal")

    await harness.run("auth-forget")

    expect(listPathMappings()).toEqual([])
    expect(harness.messages().at(-1)).toContain('default "work"')
  })

  it("reports when nothing was remembered", async () => {
    const harness = createHarness()

    await harness.run("auth-forget")

    expect(harness.messages()[0]).toContain("No auth profile is remembered")
  })
})

describe("/auth-delete", () => {
  it("removes the profile and every preference pointing at it", async () => {
    const harness = createHarness()
    await harness.run("auth-switch", "personal")
    await harness.run("auth-default", "personal")

    await harness.run("auth-delete", "personal")

    expect(getDefaultProfile()).toBe(null)
    expect(listPathMappings()).toEqual([])
  })
})

describe("/auth-list", () => {
  it("shows the default, the active profile, and the directory mapping", async () => {
    const harness = createHarness()
    await harness.run("auth-default", "work")
    await harness.run("auth-switch", "personal")

    await harness.run("auth-list")

    const output = harness.messages().at(-1) ?? ""
    expect(output).toContain("work (anthropic) ◀ default")
    expect(output).toContain("personal (openai) ◀ active")
    expect(output).toContain(`This directory: personal (from ${normalizeDir(PROJECT)})`)
  })
})
