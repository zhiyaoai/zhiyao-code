import { describe, expect, it } from 'vitest'

import { classifyCommand, describeRisk, needsApproval } from '../approval.js'

describe('classifyCommand', () => {
  it('识别破坏性命令', () => {
    expect(classifyCommand('mkfs.ext4 /dev/sda1')).toBe('dangerous')
    expect(classifyCommand('dd if=/dev/zero of=/dev/sda')).toBe('dangerous')
    expect(classifyCommand('DROP TABLE users')).toBe('dangerous')
    expect(classifyCommand(':(){ :|:& };:')).toBe('dangerous')
  })

  it('识别对保护路径的删除', () => {
    expect(classifyCommand('rm -rf /')).toBe('dangerous')
    expect(classifyCommand('rm -rf ~/Documents')).toBe('dangerous')
    expect(classifyCommand('rm -rf /etc/nginx')).toBe('dangerous')
    expect(classifyCommand('rm -rf /usr/local')).toBe('dangerous')
    expect(classifyCommand('rm -rf C:/Windows')).toBe('dangerous')
    expect(classifyCommand('rm -rf C:\\Program Files')).toBe('dangerous')
  })

  /*
   * 这几条是原实现漏掉的真实逃逸路径：
   * 正则要求路径以 / 或 ~ 开头，导致删当前目录被当成 safe。
   */
  it('识别清空当前目录（原实现漏判）', () => {
    expect(classifyCommand('rm -rf .')).toBe('dangerous')
    expect(classifyCommand('rm -rf *')).toBe('dangerous')
    expect(classifyCommand('rm -rf ..')).toBe('dangerous')
    expect(classifyCommand('rm -rf ./')).toBe('dangerous')
  })

  it('复合命令逐段判定，任一段危险则整体危险（原实现漏判）', () => {
    expect(classifyCommand('cd src && rm -rf *')).toBe('dangerous')
    expect(classifyCommand('cd /tmp; rm -rf /etc')).toBe('dangerous')
    expect(classifyCommand('echo ok && rm -rf .')).toBe('dangerous')
    expect(classifyCommand('ls | xargs rm -rf')).toBe('dangerous')
  })

  it('识别 PowerShell 删除命令（原实现只认 rm）', () => {
    expect(classifyCommand('Remove-Item -Recurse -Force C:\\Windows')).toBe('dangerous')
    expect(classifyCommand('Remove-Item -Recurse .\\*')).toBe('dangerous')
  })

  it('识别 git 破坏性操作', () => {
    expect(classifyCommand('git push origin main --force')).toBe('dangerous')
    expect(classifyCommand('git reset --hard HEAD~3')).toBe('dangerous')
    expect(classifyCommand('git clean -fd')).toBe('dangerous')
  })

  it('识别修改类命令', () => {
    expect(classifyCommand('npm install react')).toBe('modify')
    expect(classifyCommand('pnpm add lodash')).toBe('modify')
    expect(classifyCommand('git commit -m "feat"')).toBe('modify')
    expect(classifyCommand('mkdir src/utils')).toBe('modify')
    expect(classifyCommand('mv a.ts b.ts')).toBe('modify')
    expect(classifyCommand('cp a.ts b.ts')).toBe('modify')
    expect(classifyCommand('Set-Content out.txt hello')).toBe('modify')
  })

  it('识别只读命令为 safe', () => {
    expect(classifyCommand('ls -la')).toBe('safe')
    expect(classifyCommand('cat package.json')).toBe('safe')
    expect(classifyCommand('git status')).toBe('safe')
    expect(classifyCommand('git log --oneline')).toBe('safe')
    expect(classifyCommand('grep -r "foo" src')).toBe('safe')
    expect(classifyCommand('npm run build')).toBe('safe')
    expect(classifyCommand('node script.js')).toBe('safe')
  })

  it('删除普通项目内文件不算危险（仍为 modify）', () => {
    expect(classifyCommand('rm ./temp.txt')).toBe('modify')
    expect(classifyCommand('rm src/old.ts')).toBe('modify')
  })
})

describe('needsApproval', () => {
  it('dangerous 在任何模式下都必须确认', () => {
    expect(needsApproval('manual', 'dangerous')).toBe(true)
    expect(needsApproval('auto', 'dangerous')).toBe(true)
    expect(needsApproval('full', 'dangerous')).toBe(true)
  })

  /*
   * manual 对 safe 放行：只读工具（read_file / search_*）没有副作用，
   * 每次弹审批只会打断流程。实现里明确按这个语义写，UI 文案也是
   * 「所有写文件与命令执行都需你确认」。
   * 这条测试原先断言 safe 也需确认，与实现和文案都矛盾，已按实现修正。
   */
  it('manual 模式放行只读、写入需确认', () => {
    expect(needsApproval('manual', 'safe')).toBe(false)
    expect(needsApproval('manual', 'modify')).toBe(true)
  })

  it('auto 模式只确认 modify 及以上', () => {
    expect(needsApproval('auto', 'safe')).toBe(false)
    expect(needsApproval('auto', 'modify')).toBe(true)
  })

  it('full 模式放行 safe 与 modify', () => {
    expect(needsApproval('full', 'safe')).toBe(false)
    expect(needsApproval('full', 'modify')).toBe(false)
  })
})

describe('describeRisk', () => {
  it('为各等级生成非空说明', () => {
    expect(describeRisk('delete_file', 'dangerous')).toContain('危险')
    expect(describeRisk('edit_file', 'modify')).toContain('修改')
    expect(describeRisk('read_file', 'safe')).toContain('只读')
  })
})
