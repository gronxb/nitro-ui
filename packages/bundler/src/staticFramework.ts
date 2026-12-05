import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { URL } from 'node:url'
import { build, type OutputChunk, type Plugin, type ResolvedId } from 'rolldown'
import { buildOptions } from './buildOptions'
import type { BundleOptions } from './bundle'

/** The packages a Release build compiles into the static framework. */
const frameworkPackageNames = ['react', 'nitro-ui-core', 'nitro-ui-navigation', 'nitro-ui-renderer', 'nitro-ui-runtime']
const frameworkPackages = /^(?:react|nitro-ui-(?:core|navigation|renderer|runtime))(?:\/|$)/
const surfaceId = '\0nitro-ui-framework-surface'
const jsxRuntime = 'react/jsx-runtime'

type Manifest = { dependencies: string[]; subpaths: string[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readManifest(file: string): Promise<Manifest> {
  const manifest: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (!isRecord(manifest)) throw new Error(`${file} is not a package manifest.`)
  const dependencies = isRecord(manifest.dependencies) ? Object.keys(manifest.dependencies) : []
  const { exports } = manifest
  // An exports map whose keys are conditions, not subpaths, exports only the package root.
  const subpathKeys = isRecord(exports) && Object.keys(exports).every((key) => key.startsWith('.')) ? Object.keys(exports) : ['.']
  const subpaths = subpathKeys.filter((key) => key !== './package.json' && !key.includes('*') && (!isRecord(exports) || exports[key] !== null))
  return { dependencies: dependencies, subpaths: subpaths }
}

/** The app: the nearest directory above the entry whose package.json lists a framework package, and its dependencies. */
async function readProject(entry: string): Promise<{ root: string; dependencies: Set<string> }> {
  let directory = dirname(entry)
  for (;;) {
    const file = join(directory, 'package.json')
    if (existsSync(file)) {
      const dependencies = new Set((await readManifest(file)).dependencies)
      if (frameworkPackageNames.some((name) => dependencies.has(name))) return { root: directory, dependencies: dependencies }
    }
    const parent = dirname(directory)
    if (parent === directory) throw new Error(`No package.json above ${entry} lists react or a nitro-ui package in its dependencies.`)
    directory = parent
  }
}

/** Node's lookup of a package's manifest, without its exports, which may not list it. */
function findManifest(name: string, from: string): string | undefined {
  return createRequire(from).resolve.paths(name)?.map((directory) => join(directory, name, 'package.json')).find((file) => existsSync(file))
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * The public entry points of the packages the app lists that the framework holds: the framework packages and the
 * packages they depend on, directly or not, such as nitro-core.
 */
async function frameworkEntryPoints(root: string, dependencies: Set<string>): Promise<string[]> {
  const project = join(root, 'package.json')
  const visited = new Set<string>()
  const listed: string[] = []
  const visit = async (name: string, from: string) => {
    if (visited.has(name)) return
    visited.add(name)
    const file = findManifest(name, from)
    if (file === undefined) return
    if (dependencies.has(name)) listed.push(name)
    for (const dependency of (await readManifest(file)).dependencies) await visit(dependency, file)
  }
  for (const name of frameworkPackageNames) if (dependencies.has(name)) await visit(name, project)
  // React first, as the framework packages import it.
  listed.sort((a, b) => (a === 'react' ? -1 : b === 'react' ? 1 : compareCodeUnits(a, b)))
  const specifiers: string[] = []
  for (const name of listed) {
    // The copy the app's imports resolve to.
    const file = findManifest(name, project)
    if (file === undefined) continue
    for (const subpath of (await readManifest(file)).subpaths.sort(compareCodeUnits)) specifiers.push(subpath === '.' ? name : `${name}${subpath.slice(1)}`)
  }
  // The JSX transform puts its runtime's import ahead of the entry's imports, so the surface imports it first too.
  return specifiers.sort((a, b) => Number(b === jsxRuntime) - Number(a === jsxRuntime))
}

/** Where an import can go in the entry: after its hashbang and directive prologue, which must come first. */
function importOffset(code: string, program: { hashbang?: { end: number } | null; body: Array<{ type: string; end: number; directive?: string | null }> }) {
  let offset = 0
  if (program.hashbang != null) {
    const lineEnd = code.indexOf('\n', program.hashbang.end)
    offset = lineEnd === -1 ? code.length : lineEnd + 1
  }
  for (const statement of program.body) {
    if (statement.type !== 'ExpressionStatement' || statement.directive == null) break
    offset = statement.end
  }
  return offset
}

function exactly(text: string): RegExp {
  return new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`)
}

/** Some entry points hold only types or other files that aren't code. */
function isScript(resolved: ResolvedId | null): resolved is ResolvedId {
  return resolved !== null && !resolved.external && /\.[cm]?[jt]sx?$/.test(resolved.id)
}

/**
 * Keeps every export of the framework's entry points, whatever the app imports, so app code never changes the
 * framework or its ID. The entry imports this module before its own imports, so the framework's modules come in its
 * order. For each entry point, one app module re-exports all of it and another its namespace, so the framework exports
 * each binding and the namespace to the app, and requires it, so the framework also exports it to `require` calls.
 * The condition is never true, so nothing evaluates because of it, and the modules escape into a global, so the bundler
 * keeps all of them.
 *
 * A `require` of an entry point, such as the code Nitrogen generates calling `require('nitro-core')`, gets its ES module
 * too, so the framework holds one copy of each package, not a CommonJS copy beside it.
 */
function frameworkSurface(entry: string, specifiers: string[]): Plugin {
  const modules = new Map<string, string>()
  const scripts = new Set<string>()
  let entryId: string | undefined
  return {
    name: 'nitro-ui-static-framework-surface',
    async buildStart() {
      entryId = (await this.resolve(entry, undefined, { isEntry: true }))?.id
      modules.clear()
      scripts.clear()
      for (const [index, specifier] of specifiers.entries()) {
        if (!isScript(await this.resolve(specifier, entryId))) continue
        const source = JSON.stringify(specifier)
        modules.set(`${surfaceId}:${index}`, `export * from ${source}\n`)
        modules.set(`${surfaceId}:${index}:namespace`, `export * as namespace from ${source}\n`)
        scripts.add(specifier)
      }
      const sources = [...[...modules.keys()].map((id) => JSON.stringify(id)), ...[...scripts].map((specifier) => JSON.stringify(specifier))]
      const required = sources.map((source) => `require(${source})`).join(', ')
      modules.set(surfaceId, `if (globalThis.__nitroUIFrameworkExports === true) globalThis.__nitroUIFrameworkExports = [${required}]\nexport {}\n`)
    },
    resolveId: {
      filter: { id: [/^\0nitro-ui-framework-surface/, ...specifiers.map((specifier) => exactly(specifier))] },
      handler(source, importer, options) {
        if (source.startsWith(surfaceId)) return source
        if (options.kind !== 'require-call' || !scripts.has(source)) return null
        return this.resolve(source, importer, { ...options, kind: 'import-statement', skipSelf: true })
      },
    },
    load: {
      filter: { id: /^\0nitro-ui-framework-surface/ },
      handler: (id) => modules.get(id),
    },
    transform: {
      // Last, so no import another plugin adds comes before it.
      order: 'post',
      handler(code, id, meta) {
        if (id !== entryId) return null
        const lang = meta.moduleType
        if (lang !== 'js' && lang !== 'jsx' && lang !== 'ts' && lang !== 'tsx') throw new Error(`The entry ${id} is not a script.`)
        const offset = importOffset(code, this.parse(code, { lang: lang }))
        // The import shares a line with the entry's code, so the entry's line numbers stay the same.
        return `${code.slice(0, offset)};import ${JSON.stringify(surfaceId)};${code.slice(offset)}`
      },
    },
  }
}

/** Resolve package imports through the app's dependency graph, including symlinked workspaces. */
function collectFrameworkRoots(roots: Set<string>): Plugin {
  return {
    name: 'nitro-ui-static-framework',
    resolveId: {
      filter: { id: frameworkPackages },
      async handler(source, importer, options) {
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
        if (resolved !== null) roots.add(resolved.id)
        return resolved
      },
    },
  }
}

function collectNativeChunks(chunks: Map<string, OutputChunk>, roots: Set<string>): Set<OutputChunk> {
  const native = new Set<OutputChunk>()
  function visit(chunk: OutputChunk): void {
    if (native.has(chunk)) return
    if (chunk.isEntry) throw new Error('The native framework imports the application entry.')
    native.add(chunk)
    for (const id of [...chunk.imports, ...chunk.dynamicImports]) {
      const dependency = chunks.get(id)
      if (dependency === undefined) throw new Error(`The native framework could not resolve chunk ${id}.`)
      visit(dependency)
    }
  }
  for (const chunk of chunks.values()) {
    if (chunk.isEntry) continue
    const hasFrameworkRoot = chunk.moduleIds.some((id) => roots.has(id))
    if (hasFrameworkRoot) visit(chunk)
  }
  return native
}

function chunkFactories(chunks: OutputChunk[]): string {
  const factories = chunks.map((chunk) => {
    const name = JSON.stringify(`./${chunk.fileName}`)
    return `${name}: function(require, module, exports) {\n${chunk.code}\n}`
  })
  return factories.join(',\n')
}

export function splitStaticFramework(entry: string, options: BundleOptions) {
  return buildStaticFramework(entry, options, [])
}

/**
 * The ID {@linkcode splitStaticFramework} gives the framework of an app with this entry. App code doesn't change the
 * framework, so this builds it with an empty module in the entry's place.
 */
export async function staticFrameworkId(entry: string, options: BundleOptions): Promise<string> {
  const empty = join(dirname(entry), '\0nitro-ui-framework-id.js')
  const app: Plugin = {
    name: 'nitro-ui-static-framework-id',
    resolveId: (source) => (source === empty ? empty : null),
    load: (id) => (id === empty ? 'export {}\n' : null),
  }
  return (await buildStaticFramework(empty, options, [app])).id
}

async function buildStaticFramework(entry: string, options: BundleOptions, entryPlugins: Plugin[]) {
  const roots = new Set<string>()
  const input = buildOptions(entry, options)
  const collectRoots = collectFrameworkRoots(roots)
  const project = await readProject(entry)
  const surface = frameworkSurface(entry, await frameworkEntryPoints(project.root, project.dependencies))
  const result = await build({
    ...input,
    // Module paths in the output are relative to it, so the framework ID doesn't depend on where the build runs.
    cwd: project.root,
    plugins: [...entryPlugins, surface, input.plugins, collectRoots],
    write: false,
    output: {
      format: 'cjs',
      entryFileNames: 'app.js',
      chunkFileNames: '[name]-[hash].js',
      strictExecutionOrder: true,
      dynamicImportInCjs: false,
      codeSplitting: { groups: [{ name: 'framework', test: (id) => roots.has(id), includeDependenciesRecursively: true }] },
    },
  })

  const chunks = new Map<string, OutputChunk>()
  let entryChunk: OutputChunk | undefined
  for (const output of result.output) {
    if (output.type !== 'chunk') continue
    chunks.set(output.fileName, output)
    if (output.isEntry) entryChunk = output
  }
  if (entryChunk === undefined) throw new Error('The release bundle is missing its entry chunk.')

  const native = collectNativeChunks(chunks, roots)
  const allChunks = Array.from(chunks.values())
  const app = allChunks.filter((chunk) => !native.has(chunk))
  const frameworkFactories = chunkFactories([...native])
  const appFactories = chunkFactories(app)
  const loaderURL = new URL('./runtime/staticFramework.js', import.meta.url)
  const loader = await readFile(loaderURL, 'utf8')
  const frameworkCode = `${loader}
const requireFramework = createChunkLoader({${frameworkFactories}})
function start(factories, entry) {
  const requireApp = createChunkLoader(factories, requireFramework)
  return requireApp(entry)
}`
  const hash = createHash('sha256')
  hash.update(frameworkCode)
  const fingerprint = hash.digest('hex')
  const id = JSON.stringify(fingerprint)
  const entryId = JSON.stringify(`./${entryChunk.fileName}`)
  const hasExports = entryChunk.exports.length > 0
  const assignExports = hasExports ? 'var NitroExample = ' : ''
  const returnExports = hasExports ? 'return ' : ''
  return {
    id: fingerprint,
    framework: `(function () {\n${frameworkCode}\nglobalThis.__nitroUIFramework = { id: ${id}, start: start }\n})()\n`,
    app: `${assignExports}(function () {
  const framework = globalThis.__nitroUIFramework
  if (framework?.id !== ${id}) throw new Error('Rebuild the app and its bytecode with the same native framework.')
  ${returnExports}framework.start({${appFactories}}, ${entryId})
})()\n`,
  }
}
