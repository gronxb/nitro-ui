declare global {
  var __nitroUIFramework: { readonly id: string } | undefined
}

/**
 * The ID of the static framework this Release build installed, as `nitro-ui framework-id` prints it.
 * Undefined in a Debug build, which has none.
 */
export function staticFrameworkId(): string | undefined {
  return globalThis.__nitroUIFramework?.id
}
