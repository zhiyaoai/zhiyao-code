/**
 * read_skill 工具执行实现。
 *
 * 技能扫描与读取都在主进程（技能可能位于 userData 下，项目根之外，
 * 不能复用 fs.readFile 的路径校验）。这里只做「参数校验 + 结果格式化」。
 *
 * 依赖注入而非直接读 window.desktopAPI：
 * 执行器被单元测试直接实例化，注入后测试可以替换成假实现。
 */

import type { ToolResult } from '@zywork/tool-registry'

import type { DesktopSkillsAPI } from '../../shared/ipc.js'

/** 技能正文格式化后的上限（与主进程 MAX_SKILL_CHARS 对齐） */
const MAX_OUTPUT_CHARS = 60_000

export async function execReadSkill(
  args: Record<string, unknown>,
  deps: { skills: DesktopSkillsAPI; projectRoot: string },
): Promise<ToolResult> {
  const name = typeof args.name === 'string' ? args.name.trim() : ''
  if (!name) {
    return {
      success: false,
      output: '参数 name 必须是非空字符串（技能名）',
      errorCode: 'TOOL_ARGUMENT_INVALID',
    }
  }

  const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined

  const result = await deps.skills.read({
    root: deps.projectRoot,
    name,
    ...(file ? { file } : {}),
  })
  if (!result.ok) {
    return { success: false, output: result.error, errorCode: 'SKILL_READ_FAILED' }
  }

  const { content, docs, truncated, source, file: actualFile } = result.data
  const body = content.length > MAX_OUTPUT_CHARS ? content.slice(0, MAX_OUTPUT_CHARS) : content

  const header = [
    `技能：${result.data.name}（${source === 'project' ? '项目级' : '用户级'}，${actualFile}）`,
    /*
     * 技能目录的相对路径：正文里常写 `python scripts/xxx.py` 这种相对命令，
     * 模型必须知道从哪个目录执行。技能装在项目内（.zywork/skills/<name>），
     * 相对项目根可直接使用，无需暴露绝对路径。
     * 旧版装在应用数据目录、不在项目根内，给不出可用路径，故省略。
     */
    source === 'project'
      ? `技能目录：.zywork/skills/${result.data.name}（正文里的相对路径命令需先 cd 到该目录再执行）`
      : '',
    result.data.description ? `用途：${result.data.description}` : '',
    /*
     * 依赖声明：技能作者在 frontmatter 里写的 metadata.requires.bins。
     *
     * 这是「动手前的最后提醒」——清单可能因上下文压缩而丢失，
     * 但模型刚读完正文、正要执行命令时一定能看到这里。
     * 括号里是行为指令：缺了先装再重试，别反复撞墙或改用不相干的工具。
     */
    result.data.bins && result.data.bins.length > 0
      ? `依赖命令：${result.data.bins.join('、')}（缺失时先安装再执行，不要跳过依赖硬跑）`
      : '',
    result.data.compatibility ? `环境要求：${result.data.compatibility}` : '',
    truncated ? '注意：内容过长已截断。' : '',
    docs.length > 0 ? `该技能附带的参考文档（可用 file 参数继续读取）：${docs.join('、')}` : '',
  ]
    .filter(Boolean)
    .join('\n')

  return {
    success: true,
    output: `${header}\n\n${body}`,
    meta: { name: result.data.name, file: actualFile, source, docs: docs.length },
  }
}
