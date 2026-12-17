/**
 * latent.js —— 发现「装在机器上、但此刻休眠」的工具。
 *
 * DSH 0.3.x 上，dsh-ppt ≥1.2.2 有意把 13 个 ppt_* 定义留在插件闭包里，直到某个会话
 * 真正加载 dsh-ppt 技能才注册进该会话；未激活时连会话级 getAll 都问不到。管家的设置页
 * 要回答「这台机器上装了哪些工具、该归哪个组」，如果只看已注册的清单，刚重启、还没人
 * 打开过 PPT 技能时演示文稿组就会永远显示 0。
 *
 * 这里只对明确知道结构的技能门控插件做静态目录探测：加载它纯函数的工具定义构建器，
 * 取 name 列表，不注册、不调用 execute、更不替任何会话解锁。探测失败（插件升级换内部
 * 路径、未安装、模块抛错）一律安静返回空表，绝不影响宿主启动或真实工具枚举。
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 每个适配器读的是已安装包里的工具声明工厂；只取名字，不碰执行器。 */
const SKILL_GATED_PROBES = [
  { id: 'dsh-ppt', file: 'lib/tools.js', factory: 'buildPptTools' },
]

/**
 * 扫 DSH_HOME/profiles/<名字>/node_modules 下已安装的技能门控插件。
 * @param {string} dshHome DSH 的 ~/.dsh（尊重 DSH_HOME）
 * @returns {Promise<string[]>} 休眠工具的排序去重名单
 */
export async function probeDormantTools(dshHome) {
  const names = new Set()
  let profiles = []
  try {
    profiles = readdirSync(join(dshHome, 'profiles'), { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return []
  }
  for (const profile of profiles) {
    for (const probe of SKILL_GATED_PROBES) {
      const entry = join(dshHome, 'profiles', profile.name, 'node_modules', probe.id, ...probe.file.split('/'))
      if (!existsSync(entry)) continue
      try {
        const mod = await import(pathToFileURL(entry).href)
        const factory = mod?.[probe.factory]
        if (typeof factory !== 'function') continue
        const definitions = factory({})
        if (!Array.isArray(definitions)) continue
        for (const definition of definitions) {
          if (typeof definition?.name === 'string' && definition.name !== '') names.add(definition.name)
        }
      } catch {
        /* 第三方内部结构变了 / 临时损坏：这一项不报，真实注册后的动态发现照常工作 */
      }
    }
  }
  return [...names].sort()
}
