import { join, resolve } from 'node:path'
import { bundle } from 'nitro-ui-bundler'
import { bundleForStaticFramework, bundleRelease, bundleStaticFramework, staticFrameworkId } from 'nitro-ui-bundler/release'
import { readAppConfig } from './appConfig'
import { writeChanged } from './files'
import { platformSchema } from './upgrade'

export async function bundleApp(options: {
  root: string
  release: boolean
  output: string | undefined
  entry: string | undefined
  assetCatalog: string | undefined
  androidAssetsDirectory: string | undefined
  staticFrameworkOutput?: string
  staticFrameworkId?: string
  platform: string | undefined
  xcode: boolean
}): Promise<void> {
  const { root, release, output, entry, assetCatalog, androidAssetsDirectory, staticFrameworkOutput, staticFrameworkId: frameworkId, xcode } = options
  const platform = platformSchema.optional().parse(options.platform)
  const config = await readAppConfig(root)
  const entryPath = resolve(root, entry ?? config.entry)
  const { reactCompiler } = config
  const appPlugins = { root: root, entries: config.bundler.plugins }
  if (xcode) {
    const directory = process.env.TARGET_BUILD_DIR
    const resources = process.env.UNLOCALIZED_RESOURCES_FOLDER_PATH
    const derivedFiles = process.env.DERIVED_FILE_DIR
    if (directory === undefined || resources === undefined || derivedFiles === undefined) throw new Error('The --xcode option requires an Xcode build environment.')
    if (staticFrameworkOutput !== undefined) throw new Error('Xcode sets the native framework output in DERIVED_FILE_DIR.')
    if (frameworkId !== undefined) throw new Error('An Xcode build compiles its own static framework, so it takes no --static-framework-id.')
    if (androidAssetsDirectory !== undefined) throw new Error('Select one native asset output: --asset-catalog or --android-assets-dir.')
    const frameworkSource = join(derivedFiles, 'NitroUIFramework.c')
    const assetCatalogPath = join(derivedFiles, 'NitroUIImages.xcassets')
    if (process.env.CONFIGURATION === 'Debug') {
      const destination = join(directory, resources, 'main.js')
      await writeChanged(frameworkSource, '')
      await bundle(entryPath, destination, { assetCatalog: assetCatalogPath, platform: 'ios', reactCompiler: reactCompiler, appPlugins: appPlugins })
    } else {
      const destination = join(directory, resources, 'main.hbc')
      await bundleStaticFramework(entryPath, destination, frameworkSource, assetCatalogPath, 'ios', reactCompiler, appPlugins)
    }
    return
  }

  if (output === undefined) throw new Error('Specify --output or --xcode.')
  const destination = resolve(root, output)
  let assetCatalogPath: string | undefined
  if (assetCatalog !== undefined) assetCatalogPath = resolve(root, assetCatalog)
  let androidAssetsPath: string | undefined
  if (androidAssetsDirectory !== undefined) androidAssetsPath = resolve(root, androidAssetsDirectory)
  if (frameworkId !== undefined) {
    if (release === false || platform === undefined || staticFrameworkOutput !== undefined) {
      throw new Error('--static-framework-id requires a Release bundle with --platform and no --static-framework-output.')
    }
    await bundleForStaticFramework(entryPath, destination, frameworkId, { assetCatalog: assetCatalogPath, androidAssetsDirectory: androidAssetsPath, platform: platform, reactCompiler: reactCompiler, appPlugins: appPlugins })
  } else if (staticFrameworkOutput !== undefined) {
    if (release === false || platform !== 'android' || androidAssetsPath === undefined || assetCatalogPath !== undefined) {
      throw new Error('--static-framework-output requires an Android Release bundle with --android-assets-dir.')
    }
    const frameworkSource = resolve(root, staticFrameworkOutput)
    await bundleStaticFramework(entryPath, destination, frameworkSource, androidAssetsPath, 'android', reactCompiler, appPlugins)
  } else if (release) {
    await bundleRelease(entryPath, destination, assetCatalogPath, androidAssetsPath, platform, reactCompiler, appPlugins)
  } else {
    await bundle(entryPath, destination, { assetCatalog: assetCatalogPath, androidAssetsDirectory: androidAssetsPath, platform: platform, reactCompiler: reactCompiler, appPlugins: appPlugins })
  }
}

/** Prints the ID of the static framework a Release build of the app compiles. */
export async function printStaticFrameworkId(options: { root: string; entry: string | undefined; platform: string | undefined; json: boolean }): Promise<void> {
  const platform = platformSchema.parse(options.platform)
  const config = await readAppConfig(options.root)
  const entryPath = resolve(options.root, options.entry ?? config.entry)
  const appPlugins = { root: options.root, entries: config.bundler.plugins }
  const id = await staticFrameworkId(entryPath, platform, config.reactCompiler, appPlugins)
  console.log(options.json ? JSON.stringify({ platform: platform, id: id }, undefined, 2) : id)
}
