import { existsSync } from 'node:fs'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { spawn } from 'bun'
import { bundle, type BundleOptions } from './bundle'
import type { BundlePlatform } from './inlinePlatform'
import type { AppPlugins } from './plugins'
import { splitStaticFramework } from './staticFramework'

const compilerFlags = ['-O', '-g0', '-Xes6-block-scoping', '-Xasync-generators']

/** Build a single optimized Hermes bytecode bundle with the matching compiler. */
export function bundleRelease(entry: string, file: string, assetCatalog?: string, androidAssetsDirectory?: string, platform?: BundlePlatform, reactCompiler?: boolean, appPlugins?: AppPlugins) {
  return buildRelease(entry, file, { mode: 'production', assetCatalog: assetCatalog, androidAssetsDirectory: androidAssetsDirectory, platform: platform, reactCompiler: reactCompiler, appPlugins: appPlugins })
}

type StaticFramework = { source: string } | { installedId: string }

/**
 * Emit application bytecode and its matching native framework for a Release build.
 * Returns the framework's ID, which {@linkcode staticFrameworkId} also computes.
 */
export function bundleStaticFramework(entry: string, file: string, frameworkSource: string, assetsDirectory: string, platform: BundlePlatform = 'ios', reactCompiler?: boolean, appPlugins?: AppPlugins) {
  const assets = platform === 'ios' ? { assetCatalog: assetsDirectory } : { androidAssetsDirectory: assetsDirectory }
  return buildRelease(entry, file, { ...assets, mode: 'production', platform: platform, reactCompiler: reactCompiler, appPlugins: appPlugins }, { source: frameworkSource })
}

/**
 * Emit application bytecode that runs on an installed Release build whose static framework has `frameworkId`.
 * Throws when these sources compile a different framework, such as after a framework package update.
 */
export function bundleForStaticFramework(entry: string, file: string, frameworkId: string, options: BundleOptions = {}) {
  return buildRelease(entry, file, { ...options, mode: 'production' }, { installedId: frameworkId })
}

/** The ID of the static framework a Release build of this entry compiles, as {@linkcode bundleStaticFramework} names it. */
export async function staticFrameworkId(entry: string, platform: BundlePlatform = 'ios', reactCompiler?: boolean, appPlugins?: AppPlugins) {
  const directory = await mkdtemp(join(tmpdir(), 'nitro-ui-framework-'))
  try {
    const assets = platform === 'ios' ? { assetCatalog: join(directory, 'Images.xcassets') } : { androidAssetsDirectory: join(directory, 'assets') }
    const split = await splitStaticFramework(entry, { ...assets, mode: 'production', platform: platform, reactCompiler: reactCompiler, appPlugins: appPlugins })
    return split.id
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function compile(compiler: string, flags: string[], directory: string) {
  if (!existsSync(compiler)) throw new Error(`${compiler} does not exist. Reinstall nitro-hermes to restore the matching compiler`)
  const process = spawn([compiler, ...compilerFlags, ...flags], { cwd: directory, stdout: 'inherit', stderr: 'inherit' })
  const status = await process.exited
  if (status !== 0) {
    const name = basename(compiler)
    throw new Error(`${name} exited with status ${status}`)
  }
}

async function buildRelease(entry: string, file: string, options: BundleOptions, framework?: StaticFramework) {
  const { hermescPath, shermesPath } = await import('nitro-hermes')
  const parent = dirname(file)
  await mkdir(parent, { recursive: true })
  const prefix = join(parent, '.bundle-')
  const directory = await mkdtemp(prefix)
  try {
    const source = join(directory, 'main.js')
    const bytecode = join(directory, 'main.hbc')
    const unit = join(directory, 'framework.c')
    let frameworkId: string | undefined
    if (framework === undefined) {
      await bundle(entry, source, options)
    } else {
      const split = await splitStaticFramework(entry, options)
      frameworkId = split.id
      if ('installedId' in framework && split.id !== framework.installedId) {
        throw new Error(`The app needs static framework ${split.id}, but the installed build has ${framework.installedId}. Rebuild the app.`)
      }
      await writeFile(source, split.app)
      if ('source' in framework) {
        const frameworkFile = join(directory, 'framework.js')
        await writeFile(frameworkFile, split.framework)
        await compile(shermesPath, ['-w', '-emit-c', '-exported-unit=nitro_framework', '-o', 'framework.c', 'framework.js'], directory)
        if (options.platform === 'ios') {
          await appendFile(unit, `
#include <NitroUIRuntimeCxx/StaticFramework.h>

__attribute__((constructor)) static void registerNitroUIFramework(void) {
  NitroUIRegisterStaticFramework(sh_export_nitro_framework);
}
`)
        }
      }
    }

    await compile(hermescPath, ['-emit-binary', '-out', 'main.hbc', 'main.js'], directory)
    if (framework !== undefined && 'source' in framework) await publishFrameworkSource(unit, framework.source)
    await rename(bytecode, file)
    return frameworkId
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

// The Xcode script runs on every build. Preserve the C file's timestamp when
// only application code changed, so Clang can reuse the compiled framework.
async function publishFrameworkSource(unit: string, destination: string) {
  if (existsSync(destination)) {
    const current = await readFile(destination)
    const generated = await readFile(unit)
    if (current.equals(generated)) return
  }
  const parent = dirname(destination)
  await mkdir(parent, { recursive: true })
  const prefix = join(parent, '.framework-')
  const directory = await mkdtemp(prefix)
  try {
    const staged = join(directory, 'framework.c')
    await copyFile(unit, staged)
    await rename(staged, destination)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
