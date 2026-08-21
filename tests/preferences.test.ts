import { describe, it, expect, beforeEach, afterAll } from "vitest"
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

// Same trick as profiles.test.ts: point the agent dir at a temp directory
// before importing the module under test.
const TEST_DIR = join(tmpdir(), "pi-auth-preferences-test-" + Date.now())
const AGENT_DIR = join(TEST_DIR, "agent")

process.env.PI_CODING_AGENT_DIR = AGENT_DIR

import {
  clearPreferences,
  findPathMapping,
  forgetPathProfile,
  forgetProfile,
  getDefaultProfile,
  getPreferencesPath,
  getProfileModel,
  listPathMappings,
  normalizeDir,
  readPreferences,
  rememberPathProfile,
  rememberProfileModel,
  resolveProfileForPath,
  setDefaultProfile,
  writePreferences,
} from "../src/preferences.js"

const PROJECT = join(TEST_DIR, "projects", "work")
const PROJECT_SUB = join(PROJECT, "src", "main")
const OTHER = join(TEST_DIR, "projects", "personal")

beforeEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
  mkdirSync(AGENT_DIR, { recursive: true })
})

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
})

describe("readPreferences", () => {
  it("returns empty preferences when the file is missing", () => {
    expect(readPreferences()).toEqual({ default: null, byPath: {}, models: {} })
  })

  it("returns empty preferences for malformed JSON instead of throwing", () => {
    writeFileSync(getPreferencesPath(), "not json")
    expect(readPreferences()).toEqual({ default: null, byPath: {}, models: {} })
  })

  it("drops entries with unexpected shapes", () => {
    writeFileSync(
      getPreferencesPath(),
      JSON.stringify({
        default: 42,
        byPath: { "/a": "work", "/b": 7, "/c": "" },
        models: { work: { provider: "anthropic", id: "sonnet" }, bad: { provider: "x" } },
      })
    )
    expect(readPreferences()).toEqual({
      default: null,
      byPath: { "/a": "work" },
      models: { work: { provider: "anthropic", id: "sonnet" } },
    })
  })
})

describe("writePreferences", () => {
  it("writes owner-only permissions", () => {
    writePreferences({ default: "work", byPath: {}, models: {} })
    expect(statSync(getPreferencesPath()).mode & 0o777).toBe(0o600)
  })

  it("leaves no temp file behind", () => {
    writePreferences({ default: "work", byPath: {}, models: {} })
    const leftovers = readFileSync(getPreferencesPath(), "utf-8")
    expect(JSON.parse(leftovers).default).toBe("work")
  })
})

describe("default profile", () => {
  it("is null until set", () => {
    expect(getDefaultProfile()).toBe(null)
  })

  it("round-trips", () => {
    setDefaultProfile("personal")
    expect(getDefaultProfile()).toBe("personal")
  })

  it("can be cleared", () => {
    setDefaultProfile("personal")
    setDefaultProfile(null)
    expect(getDefaultProfile()).toBe(null)
  })

  it("drops directory mappings that merely repeat the new default", () => {
    rememberPathProfile(PROJECT, "work")
    rememberPathProfile(OTHER, "personal")

    setDefaultProfile("work")

    expect(listPathMappings()).toEqual([{ path: normalizeDir(OTHER), profile: "personal" }])
  })
})

describe("rememberPathProfile", () => {
  it("stores a normalized absolute path", () => {
    rememberPathProfile(`${PROJECT}/`, "work")
    expect(listPathMappings()).toEqual([{ path: normalizeDir(PROJECT), profile: "work" }])
  })

  it("overwrites the mapping for the same directory", () => {
    rememberPathProfile(PROJECT, "work")
    rememberPathProfile(PROJECT, "personal")
    expect(findPathMapping(PROJECT)).toEqual({ path: normalizeDir(PROJECT), profile: "personal" })
  })

  it("stores nothing when the choice equals the default", () => {
    setDefaultProfile("personal")
    rememberPathProfile(PROJECT, "personal")
    expect(listPathMappings()).toEqual([])
  })

  it("removes an existing mapping when the choice equals the default", () => {
    rememberPathProfile(PROJECT, "work")
    setDefaultProfile("personal")
    rememberPathProfile(PROJECT, "personal")
    expect(listPathMappings()).toEqual([])
  })
})

describe("resolveProfileForPath", () => {
  it("reports no profile when nothing is configured", () => {
    expect(resolveProfileForPath(PROJECT)).toEqual({ profile: null, source: "none" })
  })

  it("falls back to the default", () => {
    setDefaultProfile("personal")
    expect(resolveProfileForPath(PROJECT)).toEqual({ profile: "personal", source: "default" })
  })

  it("prefers an exact directory mapping over the default", () => {
    setDefaultProfile("personal")
    rememberPathProfile(PROJECT, "work")
    expect(resolveProfileForPath(PROJECT)).toEqual({
      profile: "work",
      source: "path",
      matchedPath: normalizeDir(PROJECT),
    })
  })

  it("inherits the mapping of the nearest mapped ancestor", () => {
    setDefaultProfile("personal")
    rememberPathProfile(PROJECT, "work")
    expect(resolveProfileForPath(PROJECT_SUB)).toEqual({
      profile: "work",
      source: "path",
      matchedPath: normalizeDir(PROJECT),
    })
  })

  it("prefers the deepest matching ancestor", () => {
    rememberPathProfile(PROJECT, "work")
    rememberPathProfile(join(PROJECT, "src"), "alt")
    expect(resolveProfileForPath(PROJECT_SUB).profile).toBe("alt")
  })

  it("does not treat a sibling with a shared prefix as an ancestor", () => {
    rememberPathProfile(PROJECT, "work")
    expect(resolveProfileForPath(`${PROJECT}-other`)).toEqual({ profile: null, source: "none" })
  })

  it("matches through symlinked paths", () => {
    // pi reports the real path as ctx.cwd, so a mapping stored via a symlink
    // (e.g. /tmp on macOS) must still match. Also covers subdirectories that do
    // not exist on disk yet.
    mkdirSync(PROJECT, { recursive: true })
    const link = join(TEST_DIR, "link-to-work")
    symlinkSync(PROJECT, link, "dir")

    rememberPathProfile(link, "work")

    expect(listPathMappings()).toEqual([{ path: normalizeDir(PROJECT), profile: "work" }])
    expect(resolveProfileForPath(PROJECT).profile).toBe("work")
    expect(resolveProfileForPath(join(link, "src", "main")).profile).toBe("work")
  })
})

describe("forgetPathProfile", () => {
  it("removes the mapping and reports it", () => {
    rememberPathProfile(PROJECT, "work")
    expect(forgetPathProfile(PROJECT)).toBe(true)
    expect(listPathMappings()).toEqual([])
  })

  it("reports false when nothing was mapped", () => {
    expect(forgetPathProfile(PROJECT)).toBe(false)
  })

  it("does not remove an inherited ancestor mapping", () => {
    rememberPathProfile(PROJECT, "work")
    expect(forgetPathProfile(PROJECT_SUB)).toBe(false)
    expect(resolveProfileForPath(PROJECT_SUB).profile).toBe("work")
  })
})

describe("profile model memory", () => {
  it("is null until remembered", () => {
    expect(getProfileModel("work")).toBe(null)
  })

  it("round-trips a model", () => {
    rememberProfileModel("work", { provider: "anthropic", id: "claude-sonnet" })
    expect(getProfileModel("work")).toEqual({ provider: "anthropic", id: "claude-sonnet" })
  })

  it("can be forgotten", () => {
    rememberProfileModel("work", { provider: "anthropic", id: "claude-sonnet" })
    rememberProfileModel("work", null)
    expect(getProfileModel("work")).toBe(null)
  })
})

describe("forgetProfile", () => {
  it("removes the default, mappings, and model memory for one profile", () => {
    setDefaultProfile("work")
    rememberPathProfile(PROJECT, "work")
    rememberPathProfile(OTHER, "personal")
    rememberProfileModel("work", { provider: "anthropic", id: "claude-sonnet" })
    rememberProfileModel("personal", { provider: "openai", id: "gpt" })

    forgetProfile("work")

    expect(getDefaultProfile()).toBe(null)
    expect(listPathMappings()).toEqual([{ path: normalizeDir(OTHER), profile: "personal" }])
    expect(getProfileModel("work")).toBe(null)
    expect(getProfileModel("personal")).toEqual({ provider: "openai", id: "gpt" })
  })
})

describe("clearPreferences", () => {
  it("removes the file and is safe to call twice", () => {
    setDefaultProfile("work")
    clearPreferences()
    clearPreferences()
    expect(existsSync(getPreferencesPath())).toBe(false)
    expect(getDefaultProfile()).toBe(null)
  })
})
