import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent"
import { DynamicBorder } from "@earendil-works/pi-coding-agent"
import { Container, type SelectItem, SelectList, Text } from "@earendil-works/pi-tui"
import {
  saveProfile,
  switchProfile,
  deleteProfile,
  listProfiles,
  listProfileSummaries,
  profileExists,
  getActiveProfile,
  getProviders,
  getProfilePath,
  getProfileCompletions,
} from "../src/profiles.js"
import {
  forgetPathProfile,
  forgetProfile,
  getDefaultProfile,
  getProfileModel,
  listPathMappings,
  normalizeDir,
  rememberPathProfile,
  rememberProfileModel,
  resolveProfileForPath,
  setDefaultProfile,
  type StoredModel,
} from "../src/preferences.js"

function formatProviders(providers: string[]): string {
  return providers.length > 0 ? providers.join(", ") : "empty"
}

function emitAuthProfileChanged(
  pi: ExtensionAPI,
  name: string | null,
  providers: string[]
): void {
  pi.events.emit("auth-profile:changed", { name, providers })
}

function currentModel(ctx: ExtensionContext): StoredModel | null {
  const model = ctx.model
  return model ? { provider: model.provider, id: model.id } : null
}

/**
 * Remember which model was in use for the profile we are leaving, so that
 * switching back to it can restore the model as well as the credentials.
 */
function rememberOutgoingModel(ctx: ExtensionContext): void {
  const active = getActiveProfile()
  const model = currentModel(ctx)
  if (active && model) rememberProfileModel(active, model)
}

/**
 * Restore the model remembered for a profile, if it is still in the catalog.
 * Returns the model id when it was applied.
 *
 * Only used for fresh sessions and explicit switches: a resumed or forked
 * session brings its own model from the session file, and that always wins.
 */
async function restoreModelForProfile(
  name: string,
  ctx: ExtensionContext,
  pi: ExtensionAPI
): Promise<string | null> {
  const remembered = getProfileModel(name)
  if (!remembered) return null

  const current = currentModel(ctx)
  if (current && current.provider === remembered.provider && current.id === remembered.id) {
    return null
  }

  const model = ctx.modelRegistry.find(remembered.provider, remembered.id)
  if (!model) return null

  const applied = await pi.setModel(model)
  return applied ? `${remembered.provider}/${remembered.id}` : null
}

/**
 * Switch credentials and, unless told otherwise, remember the choice for this
 * directory so the next session here starts on the same profile.
 */
async function switchToProfile(
  name: string,
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  options: { remember: boolean } = { remember: true }
): Promise<void> {
  try {
    rememberOutgoingModel(ctx)

    // pi no longer exposes AuthStorage to extensions; ModelRegistry is the
    // supported handle for re-resolving credentials after auth.json changes.
    const providers = await switchProfile(name, ctx.modelRegistry)
    if (options.remember) rememberPathProfile(ctx.cwd, name)
    emitAuthProfileChanged(pi, name, providers)

    const scope = options.remember ? "" : " (this session only)"
    ctx.ui.notify(
      `🔄 Switched to profile "${name}" (${formatProviders(providers)})${scope}`,
      "info"
    )

    const restored = await restoreModelForProfile(name, ctx, pi)
    if (restored) {
      ctx.ui.notify(`Model restored to ${restored}`, "info")
      return
    }

    const currentProvider = ctx.model?.provider
    if (currentProvider && !providers.includes(currentProvider)) {
      ctx.ui.notify(
        `Current model uses "${currentProvider}", which this profile has no credentials for. Use /model to pick another model.`,
        "warning"
      )
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.ui.notify(`Failed to switch profile: ${message}`, "error")
  }
}

/** Shared profile picker. Returns null when cancelled. */
async function pickProfile(
  ctx: ExtensionContext,
  title: string,
  items: SelectItem[]
): Promise<string | null> {
  return ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
    const container = new Container()
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)))
    container.addChild(new Text(theme.fg("accent", theme.bold(title))))

    const selectList = new SelectList(items, Math.min(items.length, 10), {
      selectedPrefix: (text: string) => theme.fg("accent", text),
      selectedText: (text: string) => theme.fg("accent", text),
      description: (text: string) => theme.fg("muted", text),
      scrollInfo: (text: string) => theme.fg("dim", text),
      noMatch: (text: string) => theme.fg("warning", text),
    })

    selectList.onSelect = (item) => done(item.value)
    selectList.onCancel = () => done(null)

    container.addChild(selectList)
    container.addChild(new Text(theme.fg("dim", "↑↓ navigate • enter select • esc cancel")))
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)))

    return {
      render(width: number) {
        return container.render(width)
      },
      invalidate() {
        container.invalidate()
      },
      handleInput(data: string) {
        selectList.handleInput(data)
        tui.requestRender()
      },
    }
  })
}

function profileItems(): SelectItem[] {
  const defaultProfile = getDefaultProfile()
  return listProfileSummaries().map((profile) => {
    const markers = [
      profile.isActive ? "active" : undefined,
      profile.name === defaultProfile ? "default" : undefined,
    ].filter((marker): marker is string => marker !== undefined)
    return {
      value: profile.name,
      label: markers.length > 0 ? `${profile.name} (${markers.join(", ")})` : profile.name,
      description: formatProviders(profile.providers),
    }
  })
}

async function showAuthSelector(ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<void> {
  const profiles = listProfileSummaries()

  if (profiles.length === 0) {
    ctx.ui.notify("No profiles saved. Use /auth-save <name> first.", "info")
    return
  }

  if (ctx.mode !== "tui") {
    ctx.ui.notify(
      `Usage: /auth-switch <name>. Available: ${profiles.map((p) => p.name).join(", ")}`,
      "info"
    )
    return
  }

  const selectedProfile = await pickProfile(ctx, "Select Auth Profile", profileItems())
  if (!selectedProfile) return

  await switchToProfile(selectedProfile, ctx, pi)
}

/**
 * Apply the profile this directory should use. Runs on every session start and
 * is deliberately quiet when there is nothing to do.
 *
 * Resumed and forked sessions carry their own model from the session file, so
 * for those the remembered per-profile model is never applied — only a warning
 * when the session model's provider has no credentials under the new profile.
 */
async function applyProfileForCwd(
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  reason: SessionStartEvent["reason"]
): Promise<void> {
  const mayRestoreModel = reason !== "resume" && reason !== "fork"
  const resolved = resolveProfileForPath(ctx.cwd)
  const target = resolved.profile
  if (!target) return

  if (!profileExists(target)) {
    ctx.ui.notify(
      `Auth profile "${target}" (${resolved.source === "default" ? "default" : "set for this directory"}) no longer exists. Keeping current credentials.`,
      "warning"
    )
    return
  }

  // The active-profile marker records what is currently in auth.json, so a
  // matching marker means there is nothing to switch.
  if (getActiveProfile() === target) {
    if (mayRestoreModel) await restoreModelForProfile(target, ctx, pi)
    return
  }

  try {
    rememberOutgoingModel(ctx)
    const providers = await switchProfile(target, ctx.modelRegistry)
    emitAuthProfileChanged(pi, target, providers)
    const scope = resolved.source === "default" ? "default" : "this directory"
    ctx.ui.notify(`🔄 Auth profile "${target}" (${scope}): ${formatProviders(providers)}`, "info")

    if (mayRestoreModel) {
      const restored = await restoreModelForProfile(target, ctx, pi)
      if (restored) ctx.ui.notify(`Model restored to ${restored}`, "info")
      return
    }

    const currentProvider = ctx.model?.provider
    if (currentProvider && !providers.includes(currentProvider)) {
      ctx.ui.notify(
        `Current model uses "${currentProvider}", which this profile has no credentials for. Use /model to pick another model.`,
        "warning"
      )
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.ui.notify(`Failed to apply auth profile "${target}": ${message}`, "error")
  }
}

export default function (pi: ExtensionAPI) {
  // ── Startup: use the profile this directory was last switched to ──
  pi.on("session_start", async (event, ctx) => {
    await applyProfileForCwd(ctx, pi, event.reason)
  })

  // ── /auth-save <name> ─────────────────────────────────────────────
  pi.registerCommand("auth-save", {
    description: "Save current credentials as a named profile",
    handler: async (args, ctx) => {
      const name = args?.trim()
      if (!name) {
        ctx.ui.notify("Usage: /auth-save <name>", "error")
        return
      }

      if (profileExists(name)) {
        const ok = await ctx.ui.confirm(
          "Profile exists",
          `Profile "${name}" already exists. Overwrite?`
        )
        if (!ok) {
          ctx.ui.notify("Save cancelled.", "info")
          return
        }
      }

      try {
        saveProfile(name)
        const providers = getProviders(getProfilePath(name))
        ctx.ui.notify(
          `✅ Saved profile "${name}" (${formatProviders(providers)})`,
          "info"
        )
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        ctx.ui.notify(`Failed to save profile: ${message}`, "error")
      }
    },
  })

  // ── /auth-switch [name] [--once] ──────────────────────────────────
  pi.registerCommand("auth-switch", {
    description:
      "Switch to a saved auth profile and remember it for this directory (--once to skip remembering)",
    getArgumentCompletions: (prefix: string) => getProfileCompletions(prefix),
    handler: async (args, ctx) => {
      const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean)
      const once = tokens.includes("--once")
      const name = tokens.find((token) => !token.startsWith("--"))

      if (!name) {
        await showAuthSelector(ctx, pi)
        return
      }

      if (!profileExists(name)) {
        const available = listProfiles()
        const list = available.length > 0
          ? `Available: ${available.join(", ")}`
          : "No profiles saved. Use /auth-save <name> first."
        ctx.ui.notify(`Profile "${name}" not found. ${list}`, "error")
        return
      }

      await switchToProfile(name, ctx, pi, { remember: !once })
    },
  })

  // ── /auth-default [name|--clear] ──────────────────────────────────
  pi.registerCommand("auth-default", {
    description: "Show or set the auth profile used in directories with no profile of their own",
    getArgumentCompletions: (prefix: string) => getProfileCompletions(prefix),
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim()

      if (arg === "--clear") {
        setDefaultProfile(null)
        ctx.ui.notify("Default auth profile cleared.", "info")
        return
      }

      if (!arg) {
        const current = getDefaultProfile()
        if (ctx.mode !== "tui") {
          ctx.ui.notify(
            current
              ? `Default auth profile: ${current}. Use /auth-default <name> to change it.`
              : "No default auth profile set. Use /auth-default <name>.",
            "info"
          )
          return
        }

        const items = profileItems()
        if (items.length === 0) {
          ctx.ui.notify("No profiles saved. Use /auth-save <name> first.", "info")
          return
        }
        const picked = await pickProfile(ctx, "Default Auth Profile", items)
        if (!picked) return
        setDefaultProfile(picked)
        ctx.ui.notify(`⭐ Default auth profile set to "${picked}"`, "info")
        return
      }

      if (!profileExists(arg)) {
        ctx.ui.notify(`Profile "${arg}" not found.`, "error")
        return
      }

      setDefaultProfile(arg)
      ctx.ui.notify(`⭐ Default auth profile set to "${arg}"`, "info")
    },
  })

  // ── /auth-forget ──────────────────────────────────────────────────
  pi.registerCommand("auth-forget", {
    description: "Forget the auth profile remembered for this directory (falls back to the default)",
    handler: async (_args, ctx) => {
      const removed = forgetPathProfile(ctx.cwd)
      if (!removed) {
        ctx.ui.notify(`No auth profile is remembered for ${normalizeDir(ctx.cwd)}.`, "info")
        return
      }
      const fallback = getDefaultProfile()
      ctx.ui.notify(
        fallback
          ? `Forgot the profile for this directory. Next session here uses the default "${fallback}".`
          : "Forgot the profile for this directory. No default is set.",
        "info"
      )
    },
  })

  // ── /auth-list ────────────────────────────────────────────────────
  pi.registerCommand("auth-list", {
    description: "List saved auth profiles, the default, and directory mappings",
    handler: async (_args, ctx) => {
      const profiles = listProfileSummaries()

      if (profiles.length === 0) {
        ctx.ui.notify(
          "No profiles saved. Use /auth-save <name> to save the current credentials.",
          "info"
        )
        return
      }

      const defaultProfile = getDefaultProfile()
      const lines = profiles.map((profile) => {
        const markers = [
          profile.isActive ? "active" : undefined,
          profile.name === defaultProfile ? "default" : undefined,
        ].filter((marker): marker is string => marker !== undefined)
        const suffix = markers.length > 0 ? ` ◀ ${markers.join(", ")}` : ""
        return `  ${profile.name} (${formatProviders(profile.providers)})${suffix}`
      })

      const resolved = resolveProfileForPath(ctx.cwd)
      const here =
        resolved.source === "path"
          ? `\nThis directory: ${resolved.profile} (from ${resolved.matchedPath})`
          : resolved.source === "default"
            ? `\nThis directory: ${resolved.profile} (default)`
            : "\nThis directory: no profile configured"

      const mappings = listPathMappings()
      const mappingLines =
        mappings.length > 0
          ? `\n\nDirectory mappings:\n${mappings.map((m) => `  ${m.path} → ${m.profile}`).join("\n")}`
          : ""

      ctx.ui.notify(`📋 Auth profiles:\n${lines.join("\n")}${here}${mappingLines}`, "info")
    },
  })

  // ── /auth-delete <name> ───────────────────────────────────────────
  pi.registerCommand("auth-delete", {
    description: "Delete a saved auth profile",
    getArgumentCompletions: (prefix: string) => getProfileCompletions(prefix),
    handler: async (args, ctx) => {
      const name = args?.trim()
      if (!name) {
        ctx.ui.notify("Usage: /auth-delete <name>", "error")
        return
      }

      if (!profileExists(name)) {
        ctx.ui.notify(`Profile "${name}" does not exist.`, "error")
        return
      }

      const ok = await ctx.ui.confirm(
        "Delete profile",
        `Delete profile "${name}"? This cannot be undone.`
      )
      if (!ok) {
        ctx.ui.notify("Delete cancelled.", "info")
        return
      }

      try {
        const wasActive = getActiveProfile() === name
        deleteProfile(name)
        // Drop the default, directory mappings, and model memory for the profile
        // so no session start tries to apply a profile that no longer exists.
        forgetProfile(name)
        if (wasActive) {
          emitAuthProfileChanged(pi, null, [])
        }
        ctx.ui.notify(`🗑️ Deleted profile "${name}"`, "info")
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        ctx.ui.notify(`Failed to delete profile: ${message}`, "error")
      }
    },
  })
}
