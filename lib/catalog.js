/**
 * catalog.js —— 从已安装插件发现「休眠工具」，并汇总进管家的目录。
 *
 * 工具在 DSH 里不一定一启动就注册：
 *   - 普通插件：启动时注册进全局层，ctx.tools 直接可见，不需要这里做什么。
 *   - 会话级动态插件：等某个会话发生了某件事才注册进该会话的自由层。管家运行时已经会扫描
 *     活动会话并监听 tools/change，所以任何前缀、任何插件都自动适用，同样不需要这里声明。
 *   - 休眠型插件：工具定义留在插件闭包里，首次技能/动作激活之前，任何工具注册表都查不到。
 *     想让设置页在「一次都还没激活」时也认得出它，插件作者可以按下面的公开协议声明只读目录。
 *
 * ── 给插件作者的休眠目录协议 v1 ──────────────────────────────────────────────
 * 在插件自己的 package.json 的 dsh.toolSteward 下声明（两种方式可同时用）：
 *
 *   "dsh": {
 *     "toolSteward": {
 *       "tools": ["my_tool_a", "my_tool_b"],              // 静态名单
 *       "catalog": "./lib/steward-catalog.js"             // 或：动态目录模块，路径相对包根
 *     }
 *   }
 *
 * 目录模块用 ESM 具名导出 listTools，可为同步或异步函数，返回字符串或带 name 的对象：
 *
 *   export async function listTools() {
 *     return buildMyTools().map((definition) => definition.name)
 *   }
 *
 * 管家只在 profile 已安装的 bundle / 依赖里读取 package.json，调用声明的 listTools（或读取
 * 静态名单）。绝不解锁工具、绝不调用任何工具的 execute。返回的只是「装了哪些名字」的目录，
 * 用于设置页识别、分组和保存校验；实际可见性仍以各会话的 tools.getAll 为准。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 一个目录模块最多想这么久；插件目录是第三方代码，不能让它把管家的启动挂死。 */
export const CATALOG_TIMEOUT_MS = 2000

/** 给第三方声明调用限时；超时/抛错由调用方按「这一项不可用」处理。 */
async function withTimeout(promise, ms) {
  let timer
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('steward catalog provider timed out')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** npm 包名才允许拿来拼 node_modules 路径：挡住依赖字段里的 ../ 逃逸。 */
function installedPackageDir(modulesDir, packageName) {
  if (typeof packageName !== 'string' || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(packageName)) return undefined
  return join(modulesDir, ...packageName.split('/'))
}

/** 从目录模块 / 静态名单里统一抽出合法名字。 */
export function toolNamesFromCatalog(value) {
  const names = new Set()
  if (!Array.isArray(value)) return []
  for (const item of value) {
    const name = typeof item === 'string' ? item : item?.name
    if (typeof name === 'string' && name.trim() !== '') names.add(name.trim())
  }
  return [...names].sort()
}

/** catalog 必须指向包内文件：相对包根、不能 .. 逃逸、不能绝对路径或 URL。 */
function insidePackage(packageDir, specifier) {
  if (typeof specifier !== 'string' || specifier.trim() === '') return undefined
  if (isAbsolute(specifier) || /^[a-z][a-z0-9+.-]*:/i.test(specifier)) return undefined
  const root = resolve(packageDir)
  const target = resolve(root, specifier)
  const rel = relative(root, target)
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return undefined
  try {
    if (!statSync(target).isFile()) return undefined
  } catch {
    return undefined
  }
  return target
}

/**
 * 读取一个已安装插件的休眠目录声明。单个声明出错只丢它自己，不拖垮别的插件。
 * @param {string} packageDir 已安装包的真实目录
 * @param {object} manifest 该包的 package.json 对象
 * @param {{timeoutMs?: number}} [options] 目录模块限时（默认 2000ms）
 * @returns {Promise<string[]>} 排序去重后的名字
 */
export async function readDeclaredCatalog(packageDir, manifest, options = {}) {
  const declaration = manifest?.dsh?.toolSteward
  if (declaration === undefined || declaration === null) return []
  if (typeof declaration !== 'object' || Array.isArray(declaration)) return []
  const names = new Set()
  for (const name of toolNamesFromCatalog(declaration.tools)) names.add(name)
  if (declaration.catalog !== undefined) {
    try {
      const target = insidePackage(packageDir, declaration.catalog)
      if (target !== undefined) {
        const listed = await withTimeout((async () => {
          const mod = await import(pathToFileURL(target).href)
          const listTools = mod?.listTools ?? mod?.default?.listTools
          return typeof listTools === 'function' ? await listTools() : []
        })(), options.timeoutMs ?? CATALOG_TIMEOUT_MS)
        for (const name of toolNamesFromCatalog(listed)) names.add(name)
      }
    } catch {
      /* 作者的目录模块抛错/语法坏：真实注册后的运行时发现仍照常工作 */
    }
  }
  return [...names].sort()
}

/**
 * 内建兼容适配器：给尚未声明 dsh.toolSteward 协议的已知插件做过渡。
 * 新插件请不要往这里加特例——在自己的 package.json 声明 toolSteward 即可；管家不按包名给普通插件开洞。
 * dsh-ppt ≥1.2.2 的工具定义由 lib/tools.js 的 buildPptTools 生成；这里只取 name，不调用 execute。
 */
const LEGACY_ADAPTERS = [
  {
    id: 'dsh-ppt',
    matches(manifest) { return manifest?.name === 'dsh-ppt' },
    async probe(packageDir) {
      const entry = join(packageDir, 'lib', 'tools.js')
      if (!existsSync(entry)) return []
      const mod = await import(pathToFileURL(entry).href)
      if (typeof mod?.buildPptTools !== 'function') return []
      return toolNamesFromCatalog(mod.buildPptTools({}))
    },
  },
]

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 扫 DSH_HOME/profiles/<名字> 的已安装插件，汇总所有休眠目录与内建兼容适配器。
 * @param {string} dshHome DSH 的 ~/.dsh（尊重 DSH_HOME）
 * @param {{timeoutMs?: number}} [options] 每次第三方目录调用限时（默认 2000ms）
 * @returns {Promise<string[]>} 排序去重后的名字
 */
export async function probeDormantTools(dshHome, options = {}) {
  const timeoutMs = options.timeoutMs ?? CATALOG_TIMEOUT_MS
  const names = new Set()
  let profiles = []
  try {
    profiles = readdirSync(join(dshHome, 'profiles'), { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return []
  }
  for (const profile of profiles) {
    const profileDir = join(dshHome, 'profiles', profile.name)
    const manifest = readJson(join(profileDir, 'package.json'))
    if (manifest === undefined) continue
    const modulesDir = join(profileDir, 'node_modules')
    const candidates = new Set()
    for (const name of Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []) if (typeof name === 'string') candidates.add(name)
    for (const name of Object.keys(manifest?.dependencies ?? {})) candidates.add(name)
    for (const packageName of candidates) {
      const packageDir = installedPackageDir(modulesDir, packageName)
      if (packageDir === undefined) continue
      try {
        if (!statSync(packageDir).isDirectory()) continue
      } catch {
        continue
      }
      const installed = readJson(join(packageDir, 'package.json'))
      if (installed === undefined) continue
      try {
        for (const name of await readDeclaredCatalog(packageDir, installed, { timeoutMs })) names.add(name)
      } catch {
        /* 一个插件读失败不影响别的插件 */
      }
      for (const adapter of LEGACY_ADAPTERS) {
        if (!adapter.matches(installed)) continue
        try {
          for (const name of await withTimeout(adapter.probe(packageDir), timeoutMs)) names.add(name)
        } catch {
          /* 插件内部结构升级了：退回运行时发现 */
        }
      }
    }
  }
  return [...names].sort()
}
