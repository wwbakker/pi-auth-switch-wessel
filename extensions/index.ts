import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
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

async function switchToProfile(
  name: string,
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI
): Promise<void> {
  try {
    // pi no longer exposes AuthStorage to extensions; ModelRegistry is the
    // supported handle for re-resolving credentials after auth.json changes.
    const providers = await switchProfile(name, ctx.modelRegistry)
    emitAuthProfileChanged(pi, name, providers)
    ctx.ui.notify(
      `🔄 Switched to profile "${name}" (${formatProviders(providers)})`,
      "info"
    )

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

  const items: SelectItem[] = profiles.map((profile) => ({
    value: profile.name,
    label: profile.isActive ? `${profile.name} (active)` : profile.name,
    description: formatProviders(profile.providers),
  }))

  const selectedProfile = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
    const container = new Container()
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)))
    container.addChild(new Text(theme.fg("accent", theme.bold("Select Auth Profile"))))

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

  if (!selectedProfile) {
    return
  }

  await switchToProfile(selectedProfile, ctx, pi)
}

export default function (pi: ExtensionAPI) {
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

  // ── /auth-switch <name> ───────────────────────────────────────────
  pi.registerCommand("auth-switch", {
    description: "Switch to a saved auth profile, or open an interactive selector",
    getArgumentCompletions: (prefix: string) => getProfileCompletions(prefix),
    handler: async (args, ctx) => {
      const name = args?.trim()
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

      await switchToProfile(name, ctx, pi)
    },
  })

  // ── /auth-list ────────────────────────────────────────────────────
  pi.registerCommand("auth-list", {
    description: "List saved auth profiles",
    handler: async (_args, ctx) => {
      const profiles = listProfiles()

      if (profiles.length === 0) {
        ctx.ui.notify(
          "No profiles saved. Use /auth-save <name> to save the current credentials.",
          "info"
        )
        return
      }

      const lines = listProfileSummaries().map((profile) => {
        const marker = profile.isActive ? " ◀ active" : ""
        return `  ${profile.name} (${formatProviders(profile.providers)})${marker}`
      })

      ctx.ui.notify(`📋 Auth profiles:\n${lines.join("\n")}`, "info")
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
