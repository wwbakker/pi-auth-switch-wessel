import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  chmodSync,
} from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import { getAuthDir } from "./profiles.js"

/** Model remembered for a profile, so switching can restore it. */
export interface StoredModel {
  provider: string
  id: string
}

/**
 * Directory→profile preferences, stored next to the credential files in
 * ~/.pi/agent/auth-profiles.json.
 *
 * Deliberately kept in the agent dir (not in the project) so a cloned repo
 * cannot nominate which credentials pi should use.
 */
export interface AuthPreferences {
  /** Profile used when a directory has no mapping of its own. */
  default: string | null
  /** Absolute directory → profile name. Sparse: entries equal to the default are dropped. */
  byPath: Record<string, string>
  /** Profile name → last model used while that profile was active. */
  models: Record<string, StoredModel>
}

/** Where a resolved profile came from. */
export type ProfileSource = "path" | "default" | "none"

export interface ResolvedProfile {
  profile: string | null
  source: ProfileSource
  /** The mapped directory that matched, for source "path". */
  matchedPath?: string
}

const PREFERENCES_FILENAME = "auth-profiles.json"

/** Fresh empty preferences. Must be a new object each time: callers mutate it. */
function emptyPreferences(): AuthPreferences {
  return { default: null, byPath: {}, models: {} }
}

/** Absolute path to the preferences file */
export function getPreferencesPath(): string {
  return join(getAuthDir(), PREFERENCES_FILENAME)
}

function isStoredModel(value: unknown): value is StoredModel {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.provider === "string" && typeof candidate.id === "string"
}

function toStringRecord(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null) return {}
  const result: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string" && entry.length > 0) result[key] = entry
  }
  return result
}

function toModelRecord(value: unknown): Record<string, StoredModel> {
  if (typeof value !== "object" || value === null) return {}
  const result: Record<string, StoredModel> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isStoredModel(entry)) result[key] = { provider: entry.provider, id: entry.id }
  }
  return result
}

/**
 * Read the preferences file. A missing or malformed file yields empty
 * preferences rather than an error: this runs on every session start and must
 * never block pi from starting.
 */
export function readPreferences(): AuthPreferences {
  try {
    const raw: unknown = JSON.parse(readFileSync(getPreferencesPath(), "utf-8"))
    if (typeof raw !== "object" || raw === null) return emptyPreferences()
    const data = raw as Record<string, unknown>
    return {
      default: typeof data.default === "string" && data.default.length > 0 ? data.default : null,
      byPath: toStringRecord(data.byPath),
      models: toModelRecord(data.models),
    }
  } catch {
    return emptyPreferences()
  }
}

/** Write the preferences file atomically, owner read/write only. */
export function writePreferences(preferences: AuthPreferences): void {
  const dest = getPreferencesPath()
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(preferences, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, dest)
}

function update(mutate: (preferences: AuthPreferences) => void): AuthPreferences {
  const preferences = readPreferences()
  mutate(preferences)
  writePreferences(preferences)
  return preferences
}

/**
 * Resolve symlinks as far as the path exists on disk, keeping any trailing
 * segments that do not exist yet. `/tmp/a/b` on macOS becomes `/private/tmp/a/b`
 * even when only `/tmp/a` exists.
 */
function realpathAsFarAsPossible(path: string): string {
  const missing: string[] = []
  let current = path

  for (;;) {
    try {
      const real = realpathSync.native(current)
      return missing.length > 0 ? join(real, ...missing.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return path
      missing.push(basename(current))
      current = parent
    }
  }
}

/**
 * Normalize a directory for use as a map key.
 *
 * Symlinks are resolved because pi reports the real path as `ctx.cwd`: on macOS
 * a session started in /tmp/x arrives as /private/tmp/x, and the two must map
 * to the same entry.
 */
export function normalizeDir(dir: string): string {
  const resolved = realpathAsFarAsPossible(resolve(dir))
  // Strip a trailing separator so "/a/b/" and "/a/b" are the same key.
  return resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved
}

/** Profile used when a directory has no mapping of its own */
export function getDefaultProfile(): string | null {
  return readPreferences().default
}

/**
 * Set (or clear, with null) the default profile.
 * Directory mappings that merely repeat the new default are dropped, so the
 * default keeps meaning "everything not explicitly overridden".
 */
export function setDefaultProfile(name: string | null): void {
  update((preferences) => {
    preferences.default = name
    if (name) {
      for (const [dir, profile] of Object.entries(preferences.byPath)) {
        if (profile === name) delete preferences.byPath[dir]
      }
    }
  })
}

/**
 * Find the mapping that applies to a directory: an exact match first, then the
 * nearest mapped ancestor, so subdirectories of a project inherit its profile.
 */
export function findPathMapping(dir: string): { path: string; profile: string } | null {
  const target = normalizeDir(dir)
  const { byPath } = readPreferences()

  let best: { path: string; profile: string } | null = null
  for (const [mappedDir, profile] of Object.entries(byPath)) {
    const candidate = normalizeDir(mappedDir)
    const applies = target === candidate || target.startsWith(`${candidate}${sep}`)
    if (!applies) continue
    if (!best || candidate.length > best.path.length) best = { path: candidate, profile }
  }
  return best
}

/**
 * Resolve which profile a directory should use: its own mapping, the nearest
 * mapped ancestor, or the default.
 */
export function resolveProfileForPath(dir: string): ResolvedProfile {
  const mapping = findPathMapping(dir)
  if (mapping) {
    return { profile: mapping.profile, source: "path", matchedPath: mapping.path }
  }
  const fallback = getDefaultProfile()
  return fallback ? { profile: fallback, source: "default" } : { profile: null, source: "none" }
}

/**
 * Remember the profile chosen for a directory. Choices that match the default
 * are stored as "no mapping" so the default stays authoritative.
 */
export function rememberPathProfile(dir: string, name: string): void {
  const key = normalizeDir(dir)
  update((preferences) => {
    if (preferences.default === name) {
      delete preferences.byPath[key]
    } else {
      preferences.byPath[key] = name
    }
  })
}

/** Drop the mapping for a directory. Returns true when one was removed. */
export function forgetPathProfile(dir: string): boolean {
  const key = normalizeDir(dir)
  const preferences = readPreferences()
  if (!(key in preferences.byPath)) return false
  delete preferences.byPath[key]
  writePreferences(preferences)
  return true
}

/** Model last used while a profile was active */
export function getProfileModel(name: string): StoredModel | null {
  return readPreferences().models[name] ?? null
}

/** Remember (or forget, with null) the model used with a profile */
export function rememberProfileModel(name: string, model: StoredModel | null): void {
  update((preferences) => {
    if (model) {
      preferences.models[name] = model
    } else {
      delete preferences.models[name]
    }
  })
}

/** Remove every trace of a profile: default, directory mappings, model memory. */
export function forgetProfile(name: string): void {
  update((preferences) => {
    if (preferences.default === name) preferences.default = null
    for (const [dir, profile] of Object.entries(preferences.byPath)) {
      if (profile === name) delete preferences.byPath[dir]
    }
    delete preferences.models[name]
  })
}

/** Directory mappings, sorted by path, for UI display. */
export function listPathMappings(): { path: string; profile: string }[] {
  const { byPath } = readPreferences()
  return Object.entries(byPath)
    .map(([path, profile]) => ({ path, profile }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

/** Remove the preferences file entirely (used by tests). */
export function clearPreferences(): void {
  const path = getPreferencesPath()
  if (existsSync(path)) unlinkSync(path)
}
