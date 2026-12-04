import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { URL } from 'node:url'
import { build, type OutputChunk, type Plugin, type RolldownOutput } from 'rolldown'
import { buildOptions } from './buildOptions'
import type { BundleOptions } from './bundle'

const frameworkPackages = ['react', 'nitro-ui-core', 'nitro-ui-navigation', 'nitro-ui-renderer', 'nitro-ui-runtime']

/** The dependencies of the app that owns the entry. */
async function appDependencies(entry: string): Promise<Set<string>> {
  let directory = dirname(entry)
  for (;;) {
    const file = join(directory, 'package.json')
    if (existsSync(file)) {
      const manifest: { dependencies?: Record<string, string> } = JSON.parse(await readFile(file, 'utf8'))
      return new Set(Object.keys(manifest.dependencies ?? {}))
    }
    const parent = dirname(directory)
    if (parent === directory) return new Set()
    directory = parent
  }
}

/** The public entry points of the framework packages the app depends on. */
async function frameworkEntryPoints(entry: string): Promise<string[]> {
  const require = createRequire(entry)
  const dependencies = await appDependencies(entry)
  const specifiers: string[] = []
  for (const name of frameworkPackages) {
    if (!dependencies.has(name)) continue
    let manifest: { exports?: Record<string, unknown> }
    try {
      manifest = require(`${name}/package.json`)
    } catch {
      continue
    }
    const subpaths = manifest.exports === undefined ? ['.'] : Object.keys(manifest.exports)
    for (const subpath of subpaths) {
      if (subpath === './package.json' || subpath.includes('*')) continue
      specifiers.push(subpath === '.' ? name : `${name}${subpath.slice(1)}`)
    }
  }
  return specifiers
}

const sharedPrefix = '\0nitro-ui-shared:'
const exportSeparator = '#'

/** The module that defines an export, and the name it has there. */
type Binding = { target: string; name: string }

/**
 * A module the framework shares with the app, and where each of its exports is defined when it's an ES module. Its
 * exports are open when a star re-export names more than the framework can list, such as one from a CommonJS module.
 */
type SharedModule = { target: string; exports: Record<string, Binding> | undefined; open: boolean }

type ModuleExports = {
  /** The module only imports and re-exports, so a binding it re-exports can be imported from where it's defined. */
  barrel: boolean
  names: Set<string>
  open: boolean
  reexports: Map<string, Binding>
  stars: string[]
}

function parserLanguage(id: string): 'js' | 'jsx' | 'ts' | 'tsx' {
  if (/\.[cm]?tsx$/.test(id)) return 'tsx'
  if (/\.[cm]?ts$/.test(id)) return 'ts'
  return /\.jsx$/.test(id) ? 'jsx' : 'js'
}

function isPackageSpecifier(source: string): boolean {
  return /^(?:@[^/]+\/)?[a-z0-9][^:#]*$/i.test(source)
}

function moduleId(specifier: string, name?: string): string {
  return name === undefined ? `${sharedPrefix}${specifier}` : `${sharedPrefix}${specifier}${exportSeparator}${name}`
}

function chunkName(specifier: string, name?: string): string {
  const base = `shared_${specifier.replaceAll('/', '_')}`
  return name === undefined ? base : `${base}__${name}`
}

function exportName(node: { type: string; name?: string; value?: unknown }): string {
  return node.type === 'Identifier' ? String(node.name) : String(node.value)
}

function facadeCode(shared: SharedModule, name: string | undefined): string {
  if (name === undefined) return `export * as namespace from ${JSON.stringify(shared.target)}`
  const binding = shared.exports?.[name]
  if (binding === undefined) throw new Error(`The native framework has no export ${name} of ${shared.target}.`)
  const imported = /^[A-Za-z_$][\w$]*$/.test(binding.name) ? binding.name : JSON.stringify(binding.name)
  return `export { ${imported} as value } from ${JSON.stringify(binding.target)}`
}

function loadFacades(modules: Map<string, SharedModule>): Plugin['load'] {
  return {
    filter: { id: /^\0nitro-ui-shared:/ },
    handler(id) {
      const rest = id.slice(sharedPrefix.length)
      const separator = rest.indexOf(exportSeparator)
      const specifier = separator === -1 ? rest : rest.slice(0, separator)
      const shared = modules.get(specifier)
      if (shared === undefined) throw new Error(`The native framework has no module ${specifier}.`)
      return facadeCode(shared, separator === -1 ? undefined : rest.slice(separator + 1))
    },
  }
}

/**
 * Finds every package the framework entry points import by name, and where each export of an ES module among them is
 * defined. An app binding then initializes the module that defines it, not a whole package through its index, as a
 * single build that tree-shakes the package would.
 */
async function scanSharedModules(entry: string, options: BundleOptions, specifiers: string[]) {
  const input = buildOptions(entry, options)
  const modules = new Map<string, SharedModule>()
  const scan: Plugin = {
    name: 'nitro-ui-static-framework-scan',
    resolveId: {
      order: 'post',
      async handler(source, importer, resolveOptions) {
        if (source.startsWith(sharedPrefix)) return source
        if (importer === undefined || importer.startsWith(sharedPrefix) || !isPackageSpecifier(source) || modules.has(source)) return null
        const resolved = await this.resolve(source, importer, { ...resolveOptions, skipSelf: true })
        if (resolved === null || resolved.external) return resolved
        modules.set(source, { target: resolved.id, exports: undefined, open: false })
        return resolved
      },
    },
    async buildStart() {
      for (const specifier of specifiers) {
        const resolved = await this.resolve(specifier, entry)
        if (resolved === null || resolved.external) throw new Error(`The native framework could not resolve ${specifier}.`)
        modules.set(specifier, { target: resolved.id, exports: undefined, open: false })
      }
    },
    load: loadFacades(modules),
    async buildEnd() {
      const analyzed = new Map<string, Promise<ModuleExports>>()
      const resolveTarget = async (source: string, importer: string) => {
        const resolved = await this.resolve(source, importer)
        return resolved === null || resolved.external ? undefined : resolved.id
      }
      // Rolldown lists a module's own exports and a `*` for each star re-export, so this follows those to their modules.
      const analyze = (id: string): Promise<ModuleExports> => {
        const cached = analyzed.get(id)
        if (cached !== undefined) return cached
        const result = (async (): Promise<ModuleExports> => {
          const info = this.getModuleInfo(id)
          const exports: ModuleExports = { barrel: false, names: new Set(), open: true, reexports: new Map(), stars: [] }
          if (info === null || info.inputFormat !== 'es' || info.code === null) return exports
          exports.open = false
          for (const name of info.exports) if (name !== '*') exports.names.add(name)
          exports.barrel = true
          const imports = new Map<string, { source: string; name: string }>()
          const program = this.parse(info.code, { lang: parserLanguage(id) })
          for (const statement of program.body) {
            if (statement.type === 'ImportDeclaration') {
              if (statement.importKind === 'type') continue
              if (statement.specifiers.length === 0) exports.barrel = false
              for (const specifier of statement.specifiers) {
                const name = specifier.type === 'ImportSpecifier' ? exportName(specifier.imported) : specifier.type === 'ImportDefaultSpecifier' ? 'default' : '*'
                imports.set(specifier.local.name, { source: statement.source.value, name: name })
              }
            } else if (statement.type === 'ExportNamedDeclaration') {
              if (statement.exportKind === 'type') continue
              const declaration = statement.declaration
              if (declaration != null) {
                if (declaration.type !== 'TSTypeAliasDeclaration' && declaration.type !== 'TSInterfaceDeclaration') exports.barrel = false
                continue
              }
              for (const specifier of statement.specifiers) {
                if (specifier.exportKind === 'type') continue
                const local = exportName(specifier.local)
                const imported = statement.source == null ? imports.get(local) : { source: statement.source.value, name: local }
                if (imported === undefined || imported.name === '*') continue
                const target = await resolveTarget(imported.source, id)
                if (target !== undefined) exports.reexports.set(exportName(specifier.exported), { target: target, name: imported.name })
              }
            } else if (statement.type === 'ExportAllDeclaration') {
              if (statement.exportKind === 'type' || statement.exported != null) continue
              const target = await resolveTarget(statement.source.value, id)
              if (target === undefined) {
                exports.open = true
                continue
              }
              exports.stars.push(target)
              const star = await analyze(target)
              for (const name of star.names) if (name !== 'default') exports.names.add(name)
              exports.open ||= star.open
            } else if (statement.type !== 'TSTypeAliasDeclaration' && statement.type !== 'TSInterfaceDeclaration') {
              exports.barrel = false
            }
          }
          return exports
        })()
        analyzed.set(id, result)
        return result
      }
      const define = async (id: string, name: string, depth: number): Promise<Binding> => {
        const exports = await analyze(id)
        if (!exports.barrel || depth > 32) return { target: id, name: name }
        const reexport = exports.reexports.get(name)
        if (reexport !== undefined) return define(reexport.target, reexport.name, depth + 1)
        if (name !== 'default') {
          for (const star of exports.stars) if ((await analyze(star)).names.has(name)) return define(star, name, depth + 1)
        }
        return { target: id, name: name }
      }
      for (const shared of modules.values()) {
        if (this.getModuleInfo(shared.target)?.inputFormat !== 'es') continue
        const { names, open } = await analyze(shared.target)
        const bindings: Record<string, Binding> = {}
        for (const name of [...names].sort()) bindings[name] = await define(shared.target, name, 0)
        shared.exports = bindings
        shared.open = open
      }
    },
  }
  const entries: Record<string, string> = {}
  for (const specifier of specifiers) entries[chunkName(specifier)] = moduleId(specifier)
  await build({ ...input, input: entries, cwd: dirname(entry), plugins: [input.plugins, scan], write: false, output: { format: 'cjs' } })
  return modules
}

function chunkFactories(chunks: OutputChunk[]): string {
  const factories = chunks.map((chunk) => {
    const name = JSON.stringify(`./${chunk.fileName}`)
    return `${name}: function(require, module, exports) {\n${chunk.code}\n}`
  })
  return factories.join(',\n')
}

function chunksOf(output: RolldownOutput['output']): OutputChunk[] {
  const chunks: OutputChunk[] = []
  for (const item of output) if (item.type === 'chunk') chunks.push(item)
  return chunks.sort((a, b) => a.fileName.localeCompare(b.fileName))
}

/** Where the framework keeps a shared module: its namespace, and each export of an ES module it can list. */
type SharedFiles = { namespace: string; exports?: Record<string, string>; open?: true }

/**
 * Builds the framework apart from the app, like shared modules in Module Federation. Each framework entry point,
 * and each package it imports by name, has an entry that exports its namespace, and an ES module has one more entry
 * per export, so the app initializes only the modules behind the bindings it imports, as in a single build.
 * The app leaves those specifiers external, so its code never changes the framework or its ID.
 */
async function buildFramework(entry: string, options: BundleOptions) {
  const modules = await scanSharedModules(entry, options, await frameworkEntryPoints(entry))
  const input = buildOptions(entry, options)
  const entries: Record<string, string> = {}
  const specifiers = [...modules.keys()].sort()
  for (const specifier of specifiers) {
    entries[chunkName(specifier)] = moduleId(specifier)
    for (const name of Object.keys(modules.get(specifier)?.exports ?? {})) entries[chunkName(specifier, name)] = moduleId(specifier, name)
  }
  const share: Plugin = {
    name: 'nitro-ui-static-framework-shared',
    resolveId: {
      filter: { id: /^\0nitro-ui-shared:/ },
      handler: (source) => source,
    },
    load: loadFacades(modules),
  }
  const result = await build({
    ...input,
    input: entries,
    // Module paths in the output are relative to it, so the framework ID doesn't depend on where the build runs.
    cwd: dirname(entry),
    plugins: [input.plugins, share],
    preserveEntrySignatures: 'strict',
    write: false,
    output: {
      format: 'cjs',
      entryFileNames: '[name].js',
      chunkFileNames: '[name]-[hash].js',
      strictExecutionOrder: true,
      dynamicImportInCjs: false,
    },
  })
  const chunks = chunksOf(result.output)
  const files = new Map<string, string>()
  for (const chunk of chunks) {
    if (chunk.facadeModuleId?.startsWith(sharedPrefix)) files.set(chunk.facadeModuleId, `./${chunk.fileName}`)
  }
  const fileOf = (id: string) => {
    const file = files.get(id)
    if (file === undefined) throw new Error(`The native framework is missing its entry for ${id.slice(sharedPrefix.length)}.`)
    return file
  }
  const shared: Record<string, SharedFiles> = {}
  for (const specifier of specifiers) {
    const module = modules.get(specifier)
    const files: SharedFiles = { namespace: fileOf(moduleId(specifier)) }
    if (module?.exports !== undefined) {
      const exports: Record<string, string> = {}
      for (const name of Object.keys(module.exports)) exports[name] = fileOf(moduleId(specifier, name))
      files.exports = exports
      if (module.open) files.open = true
    }
    shared[specifier] = files
  }
  return { chunks: chunks, shared: shared }
}

/** Collects the bindings app modules import from each shared module. A namespace, a bare import, `import()` and `require()` take all of it. */
function collectImports(shared: Record<string, SharedFiles>, imports: Map<string, Set<string>>): Plugin {
  const add = (specifier: unknown, name: string) => {
    if (typeof specifier !== 'string' || !Object.hasOwn(shared, specifier)) return
    const names = imports.get(specifier) ?? new Set<string>()
    names.add(name)
    imports.set(specifier, names)
  }
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    if (typeof node !== 'object' || node === null) return
    const value: Record<string, unknown> = { ...node }
    if (value.type === 'ImportExpression') {
      const source: { value?: unknown } = { ...(value.source ?? {}) }
      add(source.value, '*')
    }
    if (value.type === 'CallExpression') {
      const callee: { type?: unknown; name?: unknown } = { ...(value.callee ?? {}) }
      const [argument] = Array.isArray(value.arguments) ? value.arguments : []
      const source: { value?: unknown } = { ...(argument ?? {}) }
      if (callee.type === 'Identifier' && callee.name === 'require') add(source.value, '*')
    }
    for (const key of Object.keys(value)) if (key !== 'type') visit(value[key])
  }
  return {
    name: 'nitro-ui-static-framework-imports',
    transform: {
      order: 'post',
      handler(code, _id, meta) {
        const lang = meta.moduleType
        if (lang !== 'js' && lang !== 'jsx' && lang !== 'ts' && lang !== 'tsx') return null
        const program = this.parse(code, { lang: lang })
        for (const statement of program.body) {
          if (statement.type === 'ImportDeclaration' && statement.importKind !== 'type') {
            const specifiers = statement.specifiers.filter((specifier) => specifier.type !== 'ImportSpecifier' || specifier.importKind !== 'type')
            if (statement.specifiers.length === 0) add(statement.source.value, '*')
            for (const specifier of specifiers) {
              if (specifier.type === 'ImportDefaultSpecifier') add(statement.source.value, 'default')
              else if (specifier.type === 'ImportNamespaceSpecifier') add(statement.source.value, '*')
              else add(statement.source.value, exportName(specifier.imported))
            }
          } else if (statement.type === 'ExportNamedDeclaration' && statement.source != null && statement.exportKind !== 'type') {
            for (const specifier of statement.specifiers) {
              if (specifier.exportKind !== 'type') add(statement.source.value, exportName(specifier.local))
            }
          } else if (statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type') {
            add(statement.source.value, '*')
          }
        }
        visit(program.body)
        return null
      },
    },
  }
}

async function buildApp(entry: string, options: BundleOptions, shared: Record<string, SharedFiles>) {
  const input = buildOptions(entry, options)
  const collected = new Map<string, Set<string>>()
  const result = await build({
    ...input,
    external: (id) => Object.hasOwn(shared, id),
    cwd: dirname(entry),
    plugins: [input.plugins, collectImports(shared, collected)],
    write: false,
    output: {
      format: 'cjs',
      entryFileNames: 'app.js',
      chunkFileNames: '[name]-[hash].js',
      strictExecutionOrder: true,
      dynamicImportInCjs: false,
    },
  })
  const chunks = chunksOf(result.output)
  const entryChunk = chunks.find((chunk) => chunk.isEntry)
  if (entryChunk === undefined) throw new Error('The release bundle is missing its entry chunk.')
  const imports: Record<string, string[]> = {}
  for (const specifier of [...collected.keys()].sort()) {
    const names = [...(collected.get(specifier) ?? [])]
    const files = shared[specifier]
    const exports = files?.exports
    const missing = exports === undefined ? undefined : names.find((name) => name !== '*' && !Object.hasOwn(exports, name))
    if (missing !== undefined && files?.open !== true) throw new Error(`The app imports ${missing} from ${specifier}, which doesn't export it.`)
    imports[specifier] = exports === undefined || missing !== undefined || names.includes('*') ? ['*'] : names
  }
  return { chunks: chunks, entry: entryChunk, imports: imports }
}

export async function splitStaticFramework(entry: string, options: BundleOptions) {
  const framework = await buildFramework(entry, options)
  const app = await buildApp(entry, options, framework.shared)
  const loaderURL = new URL('./runtime/staticFramework.js', import.meta.url)
  const loader = await readFile(loaderURL, 'utf8')
  const frameworkCode = `${loader}
const requireFramework = createChunkLoader({${chunkFactories(framework.chunks)}})
const sharedModules = ${JSON.stringify(framework.shared)}
function requireShared(specifier, names) {
  const shared = sharedModules[specifier]
  if (shared === undefined) throw new Error('The native framework has no module ' + specifier)
  if (shared.exports === undefined || names.includes('*')) return requireFramework(shared.namespace).namespace
  const bindings = Object.defineProperty({}, '__esModule', { value: true })
  for (const name of names) {
    const chunk = requireFramework(shared.exports[name])
    Object.defineProperty(bindings, name, { enumerable: true, get: function () { return chunk.value } })
  }
  return bindings
}
function start(factories, entry, imports) {
  const modules = Object.create(null)
  const requireApp = createChunkLoader(factories, function (specifier) {
    if (!(specifier in modules)) modules[specifier] = requireShared(specifier, imports[specifier] || ['*'])
    return modules[specifier]
  })
  return requireApp(entry)
}`
  const hash = createHash('sha256')
  hash.update(frameworkCode)
  const fingerprint = hash.digest('hex')
  const id = JSON.stringify(fingerprint)
  const entryId = JSON.stringify(`./${app.entry.fileName}`)
  const hasExports = app.entry.exports.length > 0
  const assignExports = hasExports ? 'var NitroExample = ' : ''
  const returnExports = hasExports ? 'return ' : ''
  return {
    id: fingerprint,
    framework: `(function () {\n${frameworkCode}\nglobalThis.__nitroUIFramework = { id: ${id}, start: start }\n})()\n`,
    app: `${assignExports}(function () {
  const framework = globalThis.__nitroUIFramework
  if (framework?.id !== ${id}) throw new Error('Rebuild the app and its bytecode with the same native framework.')
  ${returnExports}framework.start({${chunkFactories(app.chunks)}}, ${entryId}, ${JSON.stringify(app.imports)})
})()\n`,
  }
}
