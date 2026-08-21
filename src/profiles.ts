import {
  existsSync,
  copyFileSync,
  chmodSync,
  renameSync,
  unlinkSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { AutocompleteItem } from "@earendil-works/pi-tui"

export interface ProfileSummary {
  name: string
  providers: string[]
  isActive: boolean
}

/**
 * Minimal view of pi's ModelRegistry: everything this extension needs after
 * replacing auth.json is a credential/model refresh.
 *
 * `AuthStorage` itself is no longer reachable from `ExtensionContext` (pi
 * exposes the synchronous `ModelRegistry` facade instead), and it reloads
 * auth.json on its own whenever the file revision changes. What still needs an
 * explicit nudge is the composed provider/availability snapshot.
 */
export interface CredentialRefresher {
  refresh(options?: { allowNetwork?: boolean }): Promise<unknown>
}

const AUTH_FILENAME = "auth.json"
const PROFILE_PREFIX = `${AUTH_FILENAME}.`
const ACTIVE_PROFILE_FILE = ".auth-profile"
/** Transient files written by switchProfile(); never valid profile names. */
const TEMP_SUFFIX_PATTERN = /^switch-\d+-\d+$/

/**
 * Resolve the pi agent directory (~/.pi/agent/).
 * Mirrors `getAgentDir()` in pi core: PI_CODING_AGENT_DIR wins, otherwise
 * ~/.pi/agent.
 */
export function getAuthDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR
  if (envDir) {
    return envDir.startsWith("~") ? join(homedir(), envDir.slice(1)) : envDir
  }
  return join(homedir(), ".pi", "agent")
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
    .filter((name) => !TEMP_SUFFIX_PATTERN.test(name))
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
 * Copy a named profile over auth.json and refresh pi's model/auth snapshot.
 * The copy goes through a temp file + rename so readers never observe a
 * half-written auth.json.
 * Returns the providers found in the switched profile.
 */
export async function switchProfile(
  name: string,
  registry: CredentialRefresher
): Promise<string[]> {
  const src = getProfilePath(name)
  if (!existsSync(src)) {
    throw new Error(`Profile "${name}" not found.`)
  }
  const dest = getAuthPath()
  const tmp = `${dest}.switch-${process.pid}-${Date.now()}`
  copyFileSync(src, tmp)
  chmodSync(tmp, 0o600)
  renameSync(tmp, dest)
  setActiveProfile(name)

  // Recompose providers and re-check availability against the new credentials.
  // No network: the catalog is unchanged, only the auth state is.
  await registry.refresh({ allowNetwork: false })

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
