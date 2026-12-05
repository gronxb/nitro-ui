import { existsSync } from 'node:fs'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { spawn } from 'bun'
import { bundle, type BundleOptions } from './bundle'
import type { BundlePlatform } from './inlinePlatform'
import type { AppPlugins } from './plugins'
import { splitStaticFramework, staticFrameworkId as frameworkId } from './staticFramework'

const compilerFlags = ['-O', '-g0', '-Xes6-block-scoping', '-Xasync-generators']

/** Build a single optimized Hermes bytecode bundle with the matching compiler. */
export function bundleRelease(entry: string, file: string, assetCatalog?: string, androidAssetsDirectory?: string, platform?: BundlePlatform, reactCompiler?: boolean, appPlugins?: AppPlugins) {
  return buildRelease(entry, file, { mode: 'production', assetCatalog: assetCatalog, androidAssetsDirectory: androidAssetsDirectory, platform: platform, reactCompiler: reactCompiler, appPlugins: appPlugins })
}

/** Emit application bytecode and its matching native framework for a Release build. */
export function bundleStaticFramework(entry: string, file: string, frameworkSource: string, assetsDirectory: string, platform: BundlePlatform = 'ios', reactCompiler?: boolean, appPlugins?: AppPlugins) {
  const assets = platform === 'ios' ? { assetCatalog: assetsDirectory } : { androidAssetsDirectory: assetsDirectory }
  return buildRelease(entry, file, { ...assets, mode: 'production', platform: platform, reactCompiler: reactCompiler, appPlugins: appPlugins }, frameworkSource)
}

/**
 * The ID {@linkcode bundleStaticFramework} gives the native framework of an app with this entry, which the app's bytecode
 * checks before it starts. App code doesn't change it, so this doesn't build the app.
 */
export function staticFrameworkId(entry: string, platform: BundlePlatform = 'ios', reactCompiler?: boolean, appPlugins?: AppPlugins) {
  return frameworkId(entry, { mode: 'production', platform: platform, reactCompiler: reactCompiler, appPlugins: appPlugins })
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

async function buildRelease(entry: string, file: string, options: BundleOptions, frameworkSource?: string) {
  const { hermescPath, shermesPath } = await import('nitro-hermes')
  const parent = dirname(file)
  await mkdir(parent, { recursive: true })
  const prefix = join(parent, '.bundle-')
  const directory = await mkdtemp(prefix)
  try {
    const source = join(directory, 'main.js')
    const bytecode = join(directory, 'main.hbc')
    const unit = join(directory, 'framework.c')
    if (frameworkSource === undefined) {
      await bundle(entry, source, options)
    } else {
      const split = await splitStaticFramework(entry, options)
      const framework = join(directory, 'framework.js')
      await writeFile(framework, split.framework)
      await writeFile(source, split.app)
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

    await compile(hermescPath, ['-emit-binary', '-out', 'main.hbc', 'main.js'], directory)
    if (frameworkSource !== undefined) await publishFrameworkSource(unit, frameworkSource)
    await rename(bytecode, file)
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
