import { describe, it, expect, beforeEach, afterAll } from "vitest"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  rmSync,
} from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

// We test the core functions by pointing PI_DIR at a temp directory.
// Import after setting env so getAuthDir() picks it up.
const TEST_DIR = join(tmpdir(), "pi-auth-profiles-test-" + Date.now())
const AGENT_DIR = join(TEST_DIR, "agent")

// Must set before importing the module
process.env.PI_DIR = TEST_DIR

import {
  getAuthDir,
  getAuthPath,
  getProfilePath,
  profileExists,
  listProfiles,
  getProviders,
  getProfileCompletions,
  listProfileSummaries,
  getActiveProfile,
  setActiveProfile,
  saveProfile,
  switchProfile,
  deleteProfile,
} from "../src/profiles.js"

const SAMPLE_AUTH = {
  anthropic: {
    type: "oauth",
    refresh: "sk-ant-refresh-test",
    access: "sk-ant-access-test",
    expires: Date.now() + 3600000,
  },
}

const SAMPLE_AUTH_OPENAI = {
  openai: {
    type: "api_key",
    key: "sk-openai-test",
  },
}

function writeAuth(data: object) {
  writeFileSync(join(AGENT_DIR, "auth.json"), JSON.stringify(data, null, 2))
}

/** Minimal mock of AuthStorage.reload() */
function createMockAuthStorage() {
  let reloadCount = 0
  return {
    reload() {
      reloadCount++
    },
    get reloadCallCount() {
      return reloadCount
    },
  }
}

beforeEach(() => {
  // Fresh agent directory for each test
  rmSync(TEST_DIR, { recursive: true, force: true })
  mkdirSync(AGENT_DIR, { recursive: true })
  writeAuth(SAMPLE_AUTH)
})

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
})

describe("getAuthDir / getAuthPath / getProfilePath", () => {
  it("resolves auth dir from PI_DIR", () => {
    expect(getAuthDir()).toBe(AGENT_DIR)
  })

  it("resolves auth.json path", () => {
    expect(getAuthPath()).toBe(join(AGENT_DIR, "auth.json"))
  })

  it("resolves profile path with name suffix", () => {
    expect(getProfilePath("work")).toBe(join(AGENT_DIR, "auth.json.work"))
  })
})

describe("listProfiles", () => {
  it("returns empty when no profiles exist", () => {
    expect(listProfiles()).toEqual([])
  })

  it("returns profile names sorted alphabetically", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    writeFileSync(join(AGENT_DIR, "auth.json.personal"), "{}")
    writeFileSync(join(AGENT_DIR, "auth.json.alt"), "{}")
    expect(listProfiles()).toEqual(["alt", "personal", "work"])
  })

  it("ignores non-profile files", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    writeFileSync(join(AGENT_DIR, "settings.json"), "{}")
    writeFileSync(join(AGENT_DIR, "models.json"), "{}")
    expect(listProfiles()).toEqual(["work"])
  })

  it("ignores auth.json itself (no empty suffix)", () => {
    // auth.json already exists from beforeEach
    expect(listProfiles()).toEqual([])
  })
})

describe("profileExists", () => {
  it("returns false when profile does not exist", () => {
    expect(profileExists("work")).toBe(false)
  })

  it("returns true when profile exists", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    expect(profileExists("work")).toBe(true)
  })
})

describe("getProviders", () => {
  it("extracts provider names from auth file", () => {
    expect(getProviders(join(AGENT_DIR, "auth.json"))).toEqual(["anthropic"])
  })

  it("returns empty array for non-existent file", () => {
    expect(getProviders("/nonexistent/auth.json")).toEqual([])
  })

  it("returns empty array for malformed JSON", () => {
    writeFileSync(join(AGENT_DIR, "bad.json"), "not json")
    expect(getProviders(join(AGENT_DIR, "bad.json"))).toEqual([])
  })

  it("handles multiple providers", () => {
    const multi = { anthropic: {}, openai: {}, google: {} }
    writeFileSync(join(AGENT_DIR, "multi.json"), JSON.stringify(multi))
    expect(getProviders(join(AGENT_DIR, "multi.json"))).toEqual([
      "anthropic",
      "openai",
      "google",
    ])
  })
})

describe("getProfileCompletions", () => {
  it("returns null when no profiles exist", () => {
    expect(getProfileCompletions("")).toBe(null)
  })

  it("returns all profiles for empty prefix", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    writeFileSync(join(AGENT_DIR, "auth.json.personal"), "{}")
    const result = getProfileCompletions("")
    expect(result).toEqual([
      { value: "personal", label: "personal" },
      { value: "work", label: "work" },
    ])
  })

  it("filters by prefix", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    writeFileSync(join(AGENT_DIR, "auth.json.personal"), "{}")
    const result = getProfileCompletions("w")
    expect(result).toEqual([{ value: "work", label: "work" }])
  })

  it("returns null when no profiles match prefix", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    expect(getProfileCompletions("z")).toBe(null)
  })
})

describe("listProfileSummaries", () => {
  it("includes providers and active profile state", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), JSON.stringify(SAMPLE_AUTH))
    writeFileSync(join(AGENT_DIR, "auth.json.personal"), JSON.stringify(SAMPLE_AUTH_OPENAI))
    setActiveProfile("personal")

    expect(listProfileSummaries()).toEqual([
      {
        name: "personal",
        providers: ["openai"],
        isActive: true,
      },
      {
        name: "work",
        providers: ["anthropic"],
        isActive: false,
      },
    ])
  })

  it("returns an empty array when no profiles are saved", () => {
    expect(listProfileSummaries()).toEqual([])
  })
})

describe("saveProfile", () => {
  it("copies auth.json to auth.json.<name>", () => {
    saveProfile("work")
    const saved = JSON.parse(
      readFileSync(join(AGENT_DIR, "auth.json.work"), "utf-8")
    )
    expect(saved).toEqual(SAMPLE_AUTH)
  })

  it("sets file permissions to 0600", () => {
    saveProfile("work")
    const mode = statSync(join(AGENT_DIR, "auth.json.work")).mode & 0o777
    expect(mode).toBe(0o600)
  })

  it("overwrites existing profile", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), '{"old": true}')
    saveProfile("work")
    const saved = JSON.parse(
      readFileSync(join(AGENT_DIR, "auth.json.work"), "utf-8")
    )
    expect(saved).toEqual(SAMPLE_AUTH)
  })

  it("throws when auth.json does not exist", () => {
    rmSync(join(AGENT_DIR, "auth.json"))
    expect(() => saveProfile("work")).toThrow("No auth.json found")
  })
})

describe("switchProfile", () => {
  it("copies profile to auth.json and calls reload", () => {
    // Save a different profile first
    writeFileSync(
      join(AGENT_DIR, "auth.json.openai"),
      JSON.stringify(SAMPLE_AUTH_OPENAI)
    )
    const mock = createMockAuthStorage()

    const providers = switchProfile("openai", mock)

    // auth.json should now contain the openai profile
    const active = JSON.parse(
      readFileSync(join(AGENT_DIR, "auth.json"), "utf-8")
    )
    expect(active).toEqual(SAMPLE_AUTH_OPENAI)
    expect(providers).toEqual(["openai"])
    expect(mock.reloadCallCount).toBe(1)
  })

  it("sets file permissions to 0600 on auth.json", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    const mock = createMockAuthStorage()
    switchProfile("work", mock)
    const mode = statSync(join(AGENT_DIR, "auth.json")).mode & 0o777
    expect(mode).toBe(0o600)
  })

  it("throws when profile does not exist", () => {
    const mock = createMockAuthStorage()
    expect(() => switchProfile("nonexistent", mock)).toThrow(
      'Profile "nonexistent" not found'
    )
    expect(mock.reloadCallCount).toBe(0)
  })

  it("preserves original auth.json when switching back", () => {
    // Save current as "original"
    saveProfile("original")

    // Write a different profile and switch to it
    writeFileSync(
      join(AGENT_DIR, "auth.json.other"),
      JSON.stringify(SAMPLE_AUTH_OPENAI)
    )
    const mock = createMockAuthStorage()
    switchProfile("other", mock)

    // Switch back
    switchProfile("original", mock)
    const restored = JSON.parse(
      readFileSync(join(AGENT_DIR, "auth.json"), "utf-8")
    )
    expect(restored).toEqual(SAMPLE_AUTH)
    expect(mock.reloadCallCount).toBe(2)
  })
})

describe("getActiveProfile / setActiveProfile", () => {
  it("returns null when no active profile is set", () => {
    expect(getActiveProfile()).toBe(null)
  })

  it("returns the active profile name after setting", () => {
    setActiveProfile("work")
    expect(getActiveProfile()).toBe("work")
  })

  it("updates when switching active profile", () => {
    setActiveProfile("work")
    setActiveProfile("personal")
    expect(getActiveProfile()).toBe("personal")
  })

  it("returns null after clearing", () => {
    setActiveProfile("work")
    setActiveProfile(null)
    expect(getActiveProfile()).toBe(null)
  })
})

describe("switchProfile sets active profile", () => {
  it("records active profile name on switch", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), JSON.stringify(SAMPLE_AUTH))
    const mock = createMockAuthStorage()
    switchProfile("work", mock)
    expect(getActiveProfile()).toBe("work")
  })

  it("updates active profile on subsequent switch", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), JSON.stringify(SAMPLE_AUTH))
    writeFileSync(join(AGENT_DIR, "auth.json.personal"), JSON.stringify(SAMPLE_AUTH_OPENAI))
    const mock = createMockAuthStorage()
    switchProfile("work", mock)
    switchProfile("personal", mock)
    expect(getActiveProfile()).toBe("personal")
  })
})

describe("deleteProfile", () => {
  it("removes the profile file", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    deleteProfile("work")
    expect(existsSync(join(AGENT_DIR, "auth.json.work"))).toBe(false)
  })

  it("throws when profile does not exist", () => {
    expect(() => deleteProfile("nonexistent")).toThrow(
      'Profile "nonexistent" not found'
    )
  })

  it("does not affect auth.json or other profiles", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    writeFileSync(join(AGENT_DIR, "auth.json.personal"), "{}")
    deleteProfile("work")
    expect(existsSync(join(AGENT_DIR, "auth.json"))).toBe(true)
    expect(existsSync(join(AGENT_DIR, "auth.json.personal"))).toBe(true)
  })

  it("clears the active profile marker when deleting the active profile", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    setActiveProfile("work")

    deleteProfile("work")

    expect(getActiveProfile()).toBe(null)
  })

  it("keeps the active profile marker when deleting a different profile", () => {
    writeFileSync(join(AGENT_DIR, "auth.json.work"), "{}")
    writeFileSync(join(AGENT_DIR, "auth.json.personal"), "{}")
    setActiveProfile("personal")

    deleteProfile("work")

    expect(getActiveProfile()).toBe("personal")
  })
})
