/**
 * 技能扫描与读取测试。
 *
 * 重点：
 * 1. frontmatter 解析（含 `>` 折叠块标量，Trae 的 research-guide 就是这种写法）
 * 2. 项目级与用户级同名时项目级优先
 * 3. 路径逃逸防护（技能读取通道不接受绝对路径 / ..）
 *
 * electron 的 app.getPath 在测试环境不可用，这里 mock 成临时目录。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

let userDataDir: string
let projectRoot: string

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
  },
}))

const loadModule = () => import('../skills.js')

/** 写一个技能目录（header 为 frontmatter 内的行） */
async function writeSkill(
  baseDir: string,
  dirName: string,
  header: string[],
  body = '# 正文\n',
): Promise<void> {
  const dir = path.join(baseDir, dirName)
  await fs.mkdir(dir, { recursive: true })
  const content = `---\n${header.join('\n')}\n---\n\n${body}`
  await fs.writeFile(path.join(dir, 'SKILL.md'), content, 'utf-8')
}

beforeAll(async () => {
  userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhiyao-skills-'))
  projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhiyao-proj-'))
})

afterAll(async () => {
  await fs.rm(userDataDir, { recursive: true, force: true })
  await fs.rm(projectRoot, { recursive: true, force: true })
})

beforeEach(async () => {
  await fs.rm(path.join(userDataDir, 'skills'), { recursive: true, force: true })
  await fs.rm(path.join(projectRoot, '.zhiyao'), { recursive: true, force: true })
})

describe('parseFrontmatter', () => {
  it('解析单行键值', async () => {
    const { parseFrontmatter } = await loadModule()
    const result = parseFrontmatter('---\nname: api-review\ndescription: 审查接口\n---\n正文')
    expect(result.meta.name).toBe('api-review')
    expect(result.meta.description).toBe('审查接口')
    expect(result.body).toBe('正文')
  })

  it('解析折叠块标量（>）并合并为一行', async () => {
    const { parseFrontmatter } = await loadModule()
    const raw = [
      '---',
      'name: research-guide',
      'description: >',
      '  深度检索与分析的技能。',
      '  当用户要调研时使用。',
      '---',
      'body',
    ].join('\n')
    const result = parseFrontmatter(raw)
    expect(result.meta.description).toBe('深度检索与分析的技能。 当用户要调研时使用。')
  })

  it('去掉包裹引号', async () => {
    const { parseFrontmatter } = await loadModule()
    const result = parseFrontmatter('---\nname: "x-y"\ndescription: \'a b\'\n---\n')
    expect(result.meta.name).toBe('x-y')
    expect(result.meta.description).toBe('a b')
  })

  it('没有 frontmatter 时整段作为正文', async () => {
    const { parseFrontmatter } = await loadModule()
    const result = parseFrontmatter('# 标题\n内容')
    expect(result.meta).toEqual({})
    expect(result.body).toBe('# 标题\n内容')
  })

  it('读出 metadata.requires.bins 的行内数组', async () => {
    const { parseFrontmatter } = await loadModule()
    const raw = [
      '---',
      'name: lark-sheets',
      'description: 飞书电子表格',
      'metadata:',
      '  requires:',
      '    bins: ["lark-cli"]',
      '    cliHelp: lark-cli sheets --help',
      '---',
      'body',
    ].join('\n')
    const result = parseFrontmatter(raw)
    expect(result.bins).toEqual(['lark-cli'])
    // 同层的其他字段不能被误读成依赖
    expect(result.bins).not.toContain('lark-cli sheets --help')
    expect(result.meta.name).toBe('lark-sheets')
  })

  it('读出多行短横线形式的 bins', async () => {
    const { parseFrontmatter } = await loadModule()
    const raw = [
      '---',
      'name: multi',
      'description: 多依赖',
      'metadata:',
      '  requires:',
      '    bins:',
      '      - lark-cli',
      '      - jq',
      '---',
      'body',
    ].join('\n')
    const result = parseFrontmatter(raw)
    expect(result.bins).toEqual(['lark-cli', 'jq'])
  })

  it('bins 行内数组支持多个值与引号', async () => {
    const { parseFrontmatter } = await loadModule()
    const raw = [
      '---',
      'name: multi',
      'metadata:',
      '  requires:',
      "    bins: ['a', \"b\"]",
      '---',
    ].join('\n')
    expect(parseFrontmatter(raw).bins).toEqual(['a', 'b'])
  })

  it('没有 metadata 时 bins 为空数组', async () => {
    const { parseFrontmatter } = await loadModule()
    const result = parseFrontmatter('---\nname: plain\ndescription: 无依赖\n---\n正文')
    expect(result.bins).toEqual([])
  })

  it('metadata 下没有 requires.bins 时 bins 为空数组', async () => {
    const { parseFrontmatter } = await loadModule()
    const raw = [
      '---',
      'name: meta-only',
      'metadata:',
      '  author: someone',
      '  tags: [a, b]',
      '---',
    ].join('\n')
    expect(parseFrontmatter(raw).bins).toEqual([])
  })
})

describe('listSkills', () => {
  it('扫描项目级与用户级，项目级同名优先', async () => {
    await writeSkill(
      path.join(projectRoot, '.zhiyao', 'skills'),
      'review',
      ['name: review', 'description: 项目版审查'],
    )
    await writeSkill(
      path.join(userDataDir, 'skills'),
      'review',
      ['name: review', 'description: 用户版审查'],
    )
    await writeSkill(
      path.join(userDataDir, 'skills'),
      'notes',
      ['name: notes', 'description: 记笔记'],
    )

    const { listSkills } = await loadModule()
    const list = await listSkills({ root: projectRoot })

    expect(list).toHaveLength(2)
    const review = list.find((s) => s.name === 'review')!
    expect(review.source).toBe('project')
    expect(review.description).toBe('项目版审查')
    expect(list.find((s) => s.name === 'notes')!.source).toBe('user')
  })

  it('目录里没有 SKILL.md 时不算技能', async () => {
    await fs.mkdir(path.join(userDataDir, 'skills', 'broken'), { recursive: true })

    const { listSkills } = await loadModule()
    const list = await listSkills({ root: projectRoot })
    expect(list).toHaveLength(0)
  })

  it('frontmatter 缺 name 时用目录名', async () => {
    await writeSkill(path.join(userDataDir, 'skills'), 'fallback-name', ['description: 无 name'])

    const { listSkills } = await loadModule()
    const list = await listSkills({ root: projectRoot })
    expect(list[0]!.name).toBe('fallback-name')
  })
})

describe('readSkill', () => {
  beforeEach(async () => {
    await writeSkill(
      path.join(projectRoot, '.zhiyao', 'skills'),
      'demo',
      ['name: demo', 'description: 演示技能'],
      '# 演示\n\n步骤一。\n',
    )
    const refDir = path.join(projectRoot, '.zhiyao', 'skills', 'demo', 'references')
    await fs.mkdir(refDir, { recursive: true })
    await fs.writeFile(path.join(refDir, 'api.md'), '# API 参考\n', 'utf-8')
  })

  it('默认读取 SKILL.md，正文不含 frontmatter', async () => {
    const { readSkill } = await loadModule()
    const result = await readSkill({ root: projectRoot, name: 'demo' })
    expect(result.file).toBe('SKILL.md')
    expect(result.content).toContain('# 演示')
    expect(result.content).not.toContain('description:')
    expect(result.docs).toEqual(['references/api.md'])
  })

  it('可以读取技能目录内的参考文档', async () => {
    const { readSkill } = await loadModule()
    const result = await readSkill({ root: projectRoot, name: 'demo', file: 'references/api.md' })
    expect(result.content).toContain('# API 参考')
  })

  it('拒绝绝对路径与 .. 逃逸', async () => {
    const { readSkill } = await loadModule()
    await expect(
      readSkill({ root: projectRoot, name: 'demo', file: 'C:/Windows/win.ini' }),
    ).rejects.toThrow(/绝对路径/)
    await expect(
      readSkill({ root: projectRoot, name: 'demo', file: '../../../etc/passwd.md' }),
    ).rejects.toThrow(/\.\./)
  })

  it('拒绝读取技能目录之外的文件（即使扩展名是 .md）', async () => {
    const { readSkill } = await loadModule()
    await expect(
      readSkill({ root: projectRoot, name: 'demo', file: 'AGENTS.md' }),
    ).rejects.toThrow(/没有该文件/)
  })

  it('技能不存在时给出可用清单', async () => {
    const { readSkill } = await loadModule()
    await expect(readSkill({ root: projectRoot, name: 'nope' })).rejects.toThrow(/可用技能/)
  })

  it('读取正文与参考文档时都带上依赖命令', async () => {
    await writeSkill(
      path.join(userDataDir, 'skills'),
      'cli-demo',
      [
        'name: cli-demo',
        'description: 需要命令行',
        'compatibility: 需要 lark-cli 1.x',
        'metadata:',
        '  requires:',
        '    bins: ["lark-cli"]',
      ],
      '# 演示\n',
    )
    const { listSkills, readSkill } = await loadModule()

    const summary = (await listSkills({ root: projectRoot })).find((s) => s.name === 'cli-demo')!
    expect(summary.bins).toEqual(['lark-cli'])
    expect(summary.compatibility).toBe('需要 lark-cli 1.x')

    const main = await readSkill({ root: projectRoot, name: 'cli-demo' })
    expect(main.bins).toEqual(['lark-cli'])

    // 参考文档也带上依赖，防止读完子文档直接执行命令
    const refDir = path.join(userDataDir, 'skills', 'cli-demo', 'references')
    await fs.mkdir(refDir, { recursive: true })
    await fs.writeFile(path.join(refDir, 'usage.md'), '# 用法\n', 'utf-8')
    const ref = await readSkill({ root: projectRoot, name: 'cli-demo', file: 'references/usage.md' })
    expect(ref.bins).toEqual(['lark-cli'])
  })
})

describe('installSkill / uninstallSkill', () => {
  beforeEach(async () => {
    await fs.rm(path.join(userDataDir, 'skills'), { recursive: true, force: true })
    await fs.rm(path.join(projectRoot, '.zhiyao'), { recursive: true, force: true })
    await fs.rm(path.join(projectRoot, '.gitignore'), { force: true })
  })

  it('安装后能在清单里扫到，且 frontmatter 正确', async () => {
    const { installSkill, listSkills, readSkill } = await loadModule()

    const record = await installSkill({
      root: projectRoot,
      name: 'api-review',
      title: '接口设计审查',
      description: '审查 REST 接口：命名、幂等、错误码',
      content: '# 接口审查\n\n1. 检查命名\n',
      version: '1.2.0',
    })

    expect(record.version).toBe('1.2.0')

    const list = await listSkills({ root: projectRoot })
    const installed = list.find((s) => s.name === 'api-review')
    expect(installed?.source).toBe('project')
    expect(installed?.description).toBe('审查 REST 接口：命名、幂等、错误码')

    const detail = await readSkill({ root: projectRoot, name: 'api-review' })
    expect(detail.content).toContain('# 接口审查')
    // frontmatter 不应出现在正文里
    expect(detail.content).not.toContain('description:')
  })

  it('安装落盘到项目的 .zhiyao/skills，并自动写 .gitignore', async () => {
    const { installSkill } = await loadModule()

    await installSkill({
      root: projectRoot,
      name: 'gitignore-test',
      title: 'x',
      description: 'x',
      content: '# x\n',
      version: '1.0.0',
    })

    // 技能目录在项目内，脚本里的相对路径才能被模型直接用
    const skillFile = path.join(projectRoot, '.zhiyao', 'skills', 'gitignore-test', 'SKILL.md')
    await expect(fs.stat(skillFile)).resolves.toBeTruthy()

    const ignore = await fs.readFile(path.join(projectRoot, '.gitignore'), 'utf-8')
    expect(ignore).toContain('.zhiyao/skills/')
  })

  it('.gitignore 已有该规则时不重复追加', async () => {
    const { installSkill } = await loadModule()
    const ignoreFile = path.join(projectRoot, '.gitignore')
    await fs.writeFile(ignoreFile, 'node_modules/\n.zhiyao/skills/\n', 'utf-8')

    await installSkill({
      root: projectRoot,
      name: 'dup-ignore',
      title: 'x',
      description: 'x',
      content: '# x\n',
      version: '1.0.0',
    })

    const ignore = await fs.readFile(ignoreFile, 'utf-8')
    const count = ignore.split(/\r?\n/).filter((l) => l.trim() === '.zhiyao/skills/').length
    expect(count).toBe(1)
  })

  it('描述里含冒号时 frontmatter 不会错位', async () => {
    const { installSkill, readSkill } = await loadModule()

    await installSkill({
      root: projectRoot,
      name: 'colon-test',
      title: '冒号测试',
      // 裸写会让 YAML 把冒号后的内容当新键，必须被转义
      description: '场景：用户说「审查一下」时使用',
      content: '# 正文\n',
      version: '1.0.0',
    })

    const detail = await readSkill({ root: projectRoot, name: 'colon-test' })
    expect(detail.description).toBe('场景：用户说「审查一下」时使用')
  })

  it('重复安装会覆盖并更新版本记录', async () => {
    const { installSkill, listInstalled } = await loadModule()

    await installSkill({
      root: projectRoot,
      name: 'demo',
      title: '演示',
      description: '旧描述',
      content: '# 旧\n',
      version: '1.0.0',
    })
    await installSkill({
      root: projectRoot,
      name: 'demo',
      title: '演示',
      description: '新描述',
      content: '# 新\n',
      version: '2.0.0',
    })

    const records = await listInstalled({ root: projectRoot })
    expect(records).toHaveLength(1)
    expect(records[0]!.version).toBe('2.0.0')
  })

  it('拒绝非法技能名（路径逃逸防护）', async () => {
    const { installSkill } = await loadModule()

    for (const bad of ['../escape', 'a/b', '有中文', 'with space', '_internal']) {
      await expect(
        installSkill({
          root: projectRoot,
          name: bad,
          title: 'x',
          description: 'x',
          content: '# x',
          version: '1.0.0',
        }),
      ).rejects.toThrow()
    }
  })

  it('卸载删除目录并清掉版本记录', async () => {
    const { installSkill, uninstallSkill, listSkills, listInstalled } = await loadModule()

    await installSkill({
      root: projectRoot,
      name: 'to-remove',
      title: '待删',
      description: 'x',
      content: '# x\n',
      version: '1.0.0',
    })
    expect((await listSkills({ root: projectRoot })).some((s) => s.name === 'to-remove')).toBe(true)

    await uninstallSkill({ root: projectRoot, name: 'to-remove' })

    expect((await listSkills({ root: projectRoot })).some((s) => s.name === 'to-remove')).toBe(false)
    expect(await listInstalled({ root: projectRoot })).toHaveLength(0)
  })

  it('卸载不存在的技能不报错（幂等）', async () => {
    const { uninstallSkill } = await loadModule()
    await expect(
      uninstallSkill({ root: projectRoot, name: 'never-installed' }),
    ).resolves.toBeNull()
  })

  it('安装多文件技能，references/ 能被扫描并读取', async () => {
    const { installSkill, readSkill } = await loadModule()

    await installSkill({
      root: projectRoot,
      name: 'multi-demo',
      title: '多文件演示',
      description: '演示多文件技能',
      content: '# 主文件\n\n详见 references/api.md\n',
      version: '1.0.0',
      files: [
        { path: 'references/api.md', content: '# API 参考\n端点说明。' },
        { path: 'references/errors.md', content: '# 错误码\n' },
      ],
    })

    // 主文件正文
    const main = await readSkill({ root: projectRoot, name: 'multi-demo' })
    expect(main.content).toContain('# 主文件')
    // docs 清单要列出两个参考文档（模型据此决定读哪个）
    expect(main.docs).toEqual(['references/api.md', 'references/errors.md'])

    // 按需读取子文档
    const sub = await readSkill({
      root: projectRoot,
      name: 'multi-demo',
      file: 'references/api.md',
    })
    expect(sub.content).toContain('# API 参考')
  })

  it('更新时清掉上一版残留的参考文档', async () => {
    const { installSkill, readSkill } = await loadModule()

    await installSkill({
      root: projectRoot,
      name: 'stale-test',
      title: 'x',
      description: 'x',
      content: '# v1\n',
      version: '1.0.0',
      files: [
        { path: 'references/old.md', content: '# 旧文档\n' },
        { path: 'references/keep.md', content: '# 保留\n' },
      ],
    })

    // 新版只保留一个文件：old.md 必须从磁盘消失，
    // 否则模型会读到已经下线的文档
    await installSkill({
      root: projectRoot,
      name: 'stale-test',
      title: 'x',
      description: 'x',
      content: '# v2\n',
      version: '2.0.0',
      files: [{ path: 'references/keep.md', content: '# 保留\n' }],
    })

    const detail = await readSkill({ root: projectRoot, name: 'stale-test' })
    expect(detail.docs).toEqual(['references/keep.md'])
  })

  it('拒绝逃逸路径与非法目录的附加文件', async () => {
    const { installSkill } = await loadModule()

    for (const bad of [
      'hooks/post.md',
      '../escape.md',
      'references/../../x.md',
      'SKILL.md',
      'other/file.md',
      '/abs/path.md',
      'C:/win.md',
    ]) {
      await expect(
        installSkill({
          root: projectRoot,
          name: 'bad-file-test',
          title: 'x',
          description: 'x',
          content: '# x',
          version: '1.0.0',
          files: [{ path: bad, content: '# x' }],
        }),
      ).rejects.toThrow()
    }
  })

  it('接受嵌套 references 与 scripts/ 文件', async () => {
    const { installSkill, readSkill } = await loadModule()

    await installSkill({
      root: projectRoot,
      name: 'nested-skill',
      title: '嵌套技能',
      description: '验证嵌套目录',
      content: '# 主文件\n',
      version: '1.0.0',
      files: [
        { path: 'references/card/components/button.md', content: '# 按钮\n' },
        { path: 'scripts/run.py', content: "print('hi')\n" },
      ],
    })

    const detail = await readSkill({ root: projectRoot, name: 'nested-skill' })
    expect(detail.docs).toContain('references/card/components/button.md')
    expect(detail.docs).toContain('scripts/run.py')

    // 脚本也能按需读取（模型需要读源码理解协议）
    const script = await readSkill({
      root: projectRoot,
      name: 'nested-skill',
      file: 'scripts/run.py',
    })
    expect(script.content).toContain("print('hi')")
  })
})
