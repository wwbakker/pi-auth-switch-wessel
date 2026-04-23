import { existsSync, copyFileSync, chmodSync, unlinkSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AutocompleteItem } from "@mariozechner/pi-tui"

export interface ProfileSummary {
  name: string
  providers: string[]
  isActive: boolean
}

const AUTH_FILENAME = "auth.json"
const PROFILE_PREFIX = `${AUTH_FILENAME}.`
const ACTIVE_PROFILE_FILE = ".auth-profile"

/**
 * Resolve the pi agent directory (~/.pi/agent/).
 * Uses the same env/default logic as pi core.
 */
export function getAuthDir(): string {
  const piDir = process.env.PI_DIR || join(process.env.HOME || "~", ".pi")
  return join(piDir, "agent")
}

/** Absolute path to the active auth.json */
export function getAuthPath(): string {
  return join(getAuthDir(), AUTH_FILENAME)
}

/** Absolute path to a named profile file */
export function getProfilePath(name: string): string {
  return join(getAuthDir(), `${PROFILE_PREFIX}${name}`)
}

/** Check if a named profile exists on disk */
export function profileExists(name: string): boolean {
  return existsSync(getProfilePath(name))
}

/**
 * Scan the auth directory for profile files.
 * Returns an array of profile names (the part after "auth.json.").
 */
export function listProfiles(): string[] {
  const dir = getAuthDir()
  if (!existsSync(dir)) return []

  return readdirSync(dir)
    .filter((f) => f.startsWith(PROFILE_PREFIX) && f.length > PROFILE_PREFIX.length)
    .map((f) => f.slice(PROFILE_PREFIX.length))
    .sort()
}

/**
 * Read a profile (or active auth) and extract provider names.
 * Returns provider names or an empty array on error.
 */
export function getProviders(filePath: string): string[] {
  try {
    const data = JSON.parse(readFileSync(filePath, "utf-8"))
    return Object.keys(data)
  } catch {
    return []
  }
}

/** Get the name of the currently active profile, or null if unknown */
export function getActiveProfile(): string | null {
  try {
    const p = readFileSync(join(getAuthDir(), ACTIVE_PROFILE_FILE), "utf-8").trim()
    return p || null
  } catch {
    return null
  }
}

/** Set the currently active profile name */
export function setActiveProfile(name: string | null): void {
  const filePath = join(getAuthDir(), ACTIVE_PROFILE_FILE)
  if (name) {
    writeFileSync(filePath, name, "utf-8")
  } else if (existsSync(filePath)) {
    unlinkSync(filePath)
  }
}

/**
 * Autocomplete helper for commands that take a profile name argument.
 */
export function getProfileCompletions(prefix: string): AutocompleteItem[] | null {
  const profiles = listProfiles()
  const items = profiles.map((p) => ({ value: p, label: p }))
  const filtered = items.filter((i) => i.value.startsWith(prefix))
  return filtered.length > 0 ? filtered : null
}

/**
 * List profile metadata for UI display.
 */
export function listProfileSummaries(): ProfileSummary[] {
  const activeProfile = getActiveProfile()

  return listProfiles().map((name) => ({
    name,
    providers: getProviders(getProfilePath(name)),
    isActive: name === activeProfile,
  }))
}

/**
 * Copy the active auth.json to a named profile.
 * Sets file mode to 0600.
 */
export function saveProfile(name: string): void {
  const src = getAuthPath()
  if (!existsSync(src)) {
    throw new Error("No auth.json found. Login first with /login.")
  }
  const dest = getProfilePath(name)
  copyFileSync(src, dest)
  chmodSync(dest, 0o600)
}

/**
 * Copy a named profile to auth.json and reload the AuthStorage cache.
 * Returns the providers found in the switched profile.
 */
export function switchProfile(
  name: string,
  authStorage: { reload(): void }
): string[] {
  const src = getProfilePath(name)
  if (!existsSync(src)) {
    throw new Error(`Profile "${name}" not found.`)
  }
  const dest = getAuthPath()
  copyFileSync(src, dest)
  chmodSync(dest, 0o600)
  setActiveProfile(name)
  authStorage.reload()
  return getProviders(dest)
}

/** Delete a named profile */
export function deleteProfile(name: string): void {
  const path = getProfilePath(name)
  if (!existsSync(path)) {
    throw new Error(`Profile "${name}" not found.`)
  }
  unlinkSync(path)

  if (getActiveProfile() === name) {
    setActiveProfile(null)
  }
}
