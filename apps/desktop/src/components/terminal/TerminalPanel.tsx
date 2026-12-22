/**
 * 终端面板：xterm.js + node-pty，支持多标签。
 *
 * 设计：
 * - 每个标签是独立的 PTY（不同 id），互不干扰
 * - 标签状态在 useTerminalStore，本组件只负责渲染与 PTY 生命周期
 * - 尺寸变化通过 FitAddon 自动适配容器
 * - 每个标签的 xterm 实例常驻（切换标签只切 display），
 *   这样切走再切回不会丢历史输出——这正是多终端最容易做错的地方
 */

import { useEffect, useRef, useState } from 'react'

import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from 'xterm'

import {
  IconChevronDownStroked,
  IconCrossStroked,
  IconMaximize2Stroked,
  IconMoreStroked,
  IconPlusStroked,
  IconShrinkScreenStroked,
  IconTerminal,
  Typography,
} from '@/semi'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { useTerminalStore } from '@/stores/useTerminalStore'
import { useThemeStore } from '@/stores/useThemeStore'

import styles from './TerminalPanel.module.css'

import 'xterm/css/xterm.css'

export interface TerminalPanelProps {
  /** 工作目录 */
  cwd: string
  /** 是否可见（隐藏时不销毁，仅停止渲染） */
  visible?: boolean
}

/**
 * 把 CSS 变量解析成具体颜色值。
 *
 * Semi 的 token 里存在嵌套引用（如 `--semi-color-text-0: rgba(var(--semi-grey-9), 1)`），
 * 直接 getPropertyValue 拿到的是未解析的字符串，xterm 无法使用。
 * 这里借一个临时元素让浏览器算完再读回来。
 */
function resolveColor(varName: string, fallback: string): string {
  const probe = document.createElement('span')
  probe.style.cssText = `color: var(${varName}); display: none`
  document.body.appendChild(probe)
  const resolved = getComputedStyle(probe).color
  probe.remove()
  return resolved && resolved !== 'rgba(0, 0, 0, 0)' ? resolved : fallback
}

/**
 * 把 `rgba(r, g, b, a)` / `rgb(r, g, b)` / `#rrggbb` 解析成 xterm 能接受的写法。
 *
 * xterm 5.3 的颜色解析只认 `#rgb` / `#rrggbb` / `rgb()` / `rgba()`，
 * 遇到 `color-mix(...)` 会静默回退到默认色（不报错，肉眼只表现为"颜色不对"）。
 */
function toRgba(color: string, alpha: number): string {
  const probe = document.createElement('span')
  probe.style.cssText = `color: ${color}; display: none`
  document.body.appendChild(probe)
  const rgb = getComputedStyle(probe).color
  probe.remove()

  const m = rgb.match(/rgba?\(([^)]+)\)/)
  if (!m) return `rgba(99, 102, 241, ${alpha})`
  const parts = m[1]!.split(',').map((s) => s.trim())
  return `rgba(${parts[0]}, ${parts[1]}, ${parts[2]}, ${alpha})`
}

/**
 * 读取 --font-mono 的值，作为 xterm 的 fontFamily。
 *
 * 为什么不用 resolveColor 那套：字体族是字符串而不是颜色，
 * getComputedStyle 拿到的就是原样的 CSS 字体列表（含引号），
 * xterm 的 fontFamily 恰好接受这种格式，直接透传即可。
 */
function resolveFontFamily(): string {
  const probe = document.createElement('span')
  probe.style.cssText = 'font-family: var(--font-mono); display: none'
  document.body.appendChild(probe)
  const family = getComputedStyle(probe).fontFamily
  probe.remove()
  return family || 'Consolas, Menlo, monospace'
}

/** 终端配色：全部取自 CSS 变量（解析成具体值），与整体主题一致 */
function buildTerminalTheme() {
  return {
    background: resolveColor('--bg-panel', '#232429'),
    foreground: resolveColor('--text-primary', '#e4e7f5'),
    cursor: resolveColor('--semi-color-primary-hover', '#818cf8'),
    selectionBackground: toRgba(resolveColor('--semi-color-primary', '#6366f1'), 0.3),
    /*
     * ANSI 黑不能用 --bg-panel：那与背景同色，输出黑色文字时完全看不见。
     * 用 --text-tertiary 作为"黑"，保证在深色背景上仍可辨认。
     *
     * magenta / cyan 不用 --semi-color-secondary / --semi-color-info：
     * - secondary 没有被 applyBrandTokens 注入，拿到的是 Semi 默认浅蓝，
     *   与整体靛蓝品牌色不搭；
     * - info 在我们的语义色里是蓝色（0,100,250），与 blue 的品牌靛蓝
     *   在终端小字号下几乎分不清，ANSI 十六色里这两个必须能一眼区分。
     * 这两个直接写死为标准的品红 / 青，保证 ANSI 调色板语义正确。
     */
    black: resolveColor('--text-tertiary', '#8b8d98'),
    red: resolveColor('--semi-color-danger', '#ef4444'),
    green: resolveColor('--semi-color-success', '#10b981'),
    yellow: resolveColor('--semi-color-warning', '#f59e0b'),
    blue: resolveColor('--semi-color-primary', '#6366f1'),
    magenta: '#d946ef',
    cyan: '#06b6d4',
    white: resolveColor('--text-primary', '#e4e7f5'),
  }
}

/** 单个终端的运行时资源 */
interface TermInstance {
  term: Terminal
  fit: FitAddon
  host: HTMLDivElement
  dispose: () => void
}

export function TerminalPanel({ cwd, visible = true }: TerminalPanelProps) {
  const tabs = useTerminalStore((s) => s.tabs)
  const activeId = useTerminalStore((s) => s.activeId)
  const createTab = useTerminalStore((s) => s.create)
  const closeTab = useTerminalStore((s) => s.close)
  const activateTab = useTerminalStore((s) => s.activate)
  const theme = useThemeStore((s) => s.theme)

  const terminalMaximized = useLayoutStore((s) => s.terminalMaximized)
  const toggleTerminalMaximized = useLayoutStore((s) => s.toggleTerminalMaximized)
  const setTerminalVisible = useLayoutStore((s) => s.setTerminalVisible)

  const containerRef = useRef<HTMLDivElement>(null)
  /** id → 运行时资源。用 ref 而非 state：xterm 实例不参与渲染 */
  const instancesRef = useRef<Map<string, TermInstance>>(new Map())
  const [error, setError] = useState<string | null>(null)
  /** 标签栏右侧浮层：实例列表 / 更多操作 */
  const [openPopover, setOpenPopover] = useState<'instances' | 'more' | null>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  // 浮层：点击外部 / Esc 关闭
  useEffect(() => {
    if (!openPopover) return
    const onDown = (e: MouseEvent) => {
      if (popoverRef.current?.contains(e.target as Node)) return
      setOpenPopover(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenPopover(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [openPopover])

  // 首次挂载时若没有任何标签，自动建一个
  useEffect(() => {
    if (tabs.length === 0) createTab()
  }, [tabs.length, createTab])

  // 主题切换：所有终端热更新配色
  useEffect(() => {
    for (const inst of instancesRef.current.values()) {
      inst.term.options.theme = buildTerminalTheme()
    }
  }, [theme])

  // 为每个新标签创建 xterm + PTY（已存在则跳过）
  useEffect(() => {
    const api = window.desktopAPI?.terminal
    const container = containerRef.current
    if (!api || !container) {
      if (!api) setError('终端不可用（请在 Electron 中运行）')
      return
    }

    for (const tab of tabs) {
      if (instancesRef.current.has(tab.id)) continue

      // 每个终端一个独立宿主 div，切换标签靠 display 控制
      const host = document.createElement('div')
      // CSS Modules 的索引签名在 noUncheckedIndexedAccess 下是 string | undefined
      host.className = styles.termHost ?? ''
      host.dataset.termId = tab.id
      container.appendChild(host)

      const term = new Terminal({
        /*
         * 字体必须与编辑器同源（第 4 条需求「字体一致」）。
         *
         * 之前这里硬编码 'JetBrains Mono, SF Mono, Menlo, Consolas, monospace'：
         * 1. 与 --font-mono 不一致（少了 Cascadia Code，且没加引号，
         *    带空格的字体名在 canvas 里会被当成非法值而回退到默认字体）
         * 2. 两处各写一份，改字体时要改两个地方
         * 现在统一从 --font-mono 读，xterm 的 fontFamily 接受 CSS 字体列表。
         */
        fontFamily: resolveFontFamily(),
        fontSize: 13,
        lineHeight: 1.4,
        cursorBlink: true,
        theme: buildTerminalTheme(),
      })
      const fit = new FitAddon()
      term.loadAddon(fit)
      term.loadAddon(new WebLinksAddon())

      /*
       * Ctrl+C 智能判断：有选中文本时复制，否则中断进程。
       *
       * 终端里的 Ctrl+C 天然是「发送 SIGINT 中断当前进程」，而用户从
       * 其它地方带过来的肌肉记忆是「复制」。直接绑成复制会废掉中断能力
       * （跑长命令时按不了 Ctrl+C），直接不管则用户永远复制不出内容。
       *
       * 与 VS Code 一致的做法：看有没有选区。
       * - 有选区 → 复制到剪贴板，返回 false 阻止事件继续传给 xterm
       * - 无选区 → 返回 true 放行，xterm 照常发 \x03 中断
       *
       * 返回值语义（xterm 的约定）：false = 已自行处理、不再传给终端。
       */
      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown') return true
        const mod = event.ctrlKey || event.metaKey
        if (!mod || event.altKey || event.shiftKey) return true
        if (event.key.toLowerCase() !== 'c') return true

        const selection = term.getSelection()
        if (!selection) return true

        /*
         * 阻止浏览器 / Electron 默认菜单的复制行为。
         *
         * xterm 用 canvas 渲染，DOM 里没有真实选区，Electron 默认菜单的
         * Ctrl+C（role: 'copy'）复制到的是空内容。不 preventDefault 的话，
         * 它可能在我们写入剪贴板之后又把空内容盖回去，表现为「复制了但
         * 粘出来是空的」。
         */
        event.preventDefault()
        void navigator.clipboard.writeText(selection)
        /*
         * 复制后清掉选区。
         *
         * 不清的话，用户以为还在「复制模式」，接着按 Ctrl+C 想再复制一次
         * 结果因为选区还在又复制了一遍；更常见的是想中断进程时被选区
         * 拦住，反复按 Ctrl+C 都没反应。清掉后下一次按键就是正常中断。
         */
        term.clearSelection()
        return false
      })

      term.open(host)

      void api
        .create({ id: tab.id, cwd: tab.cwd ?? cwd, cols: term.cols, rows: term.rows })
        .then((result) => {
          if (!result.ok) {
            setError(result.error)
            return
          }
          /*
           * 终端就绪后再写入待执行命令（如「在集成终端中打开」时附带的 cd）。
           * 命令末尾补一个回车——PTY 不会自动执行，只写文本会停在提示符后。
           *
           * 这里也要 markCommandStart：这条命令不经过 onData（是程序写入的），
           * 不记录的话状态栏看不到它，用户会以为「命令跑了但列表里没有」。
           */
          const command = useTerminalStore.getState().takeCommand(tab.id)
          if (command) {
            useTerminalStore.getState().markCommandStart(tab.id, command)
            void api.write(tab.id, `${command}\r`)
          }
        })

      /*
       * 键盘输入 → PTY，同时累积「当前命令行」用于状态栏展示。
       *
       * 为什么在这里累积而不是读 shell：xterm 不暴露「当前命令」概念，
       * PTY 也没有 shell integration（无 OSC 133 标记）。在输入流上做
       * 轻量行编辑是最可靠的方式——用户敲什么、退格删了什么，这里都能看到。
       *
       * **必须解析并丢弃 ANSI 转义序列**：方向键上箭头在 onData 里是
       * `\x1b[A` 三个字符，只过滤 `\x1b` 会把 `[A` 当普通字符累积，
       * 用户按一次方向键再回车，状态栏就显示成 `[A` 这种垃圾命令。
       * 这里用最小状态机把 ESC 序列整体跳过（CSI `\x1b[...` / SS3 `\x1bO.`）。
       *
       * 已知限制：Tab 补全产生的字符不经过 onData，所以补全出来的路径
       * 不会反映在命令文本里。属于可接受的降级——它只影响展示文案，
       * 不影响终端里真正执行的内容。
       */
      let lineBuf = ''
      /** ESC 序列解析状态：0=普通文本 1=刚收到 ESC 2=序列参数中 */
      let escState = 0
      const inputDisposable = term.onData((data) => {
        void api.write(tab.id, data)

        for (const ch of data) {
          const code = ch.charCodeAt(0)

          if (escState === 1) {
            // ESC 之后：`[` 进 CSI、`O` 进 SS3，其余是两字符序列（如 Alt+x）
            escState = ch === '[' || ch === 'O' ? 2 : 0
            continue
          }
          if (escState === 2) {
            // CSI/SS3：参数在 0x30-0x3F、中间字节 0x20-0x2F，
            // 终止字节在 0x40-0x7E（`~` 也算），遇到终止字节即结束
            if (code >= 0x40 && code <= 0x7e) escState = 0
            continue
          }

          if (ch === '\u001b') {
            escState = 1
          } else if (ch === '\r' || ch === '\n') {
            const cmd = lineBuf.trim()
            lineBuf = ''
            if (cmd) useTerminalStore.getState().markCommandStart(tab.id, cmd)
          } else if (ch === '\u007f' || ch === '\b') {
            // 退格：删掉一个字符
            lineBuf = lineBuf.slice(0, -1)
          } else if (ch === '\u0003' || ch === '\u0015') {
            // Ctrl+C 中断 / Ctrl+U 清行：都回到「空命令行」状态
            lineBuf = ''
            useTerminalStore.getState().markCommandEnd(tab.id)
          } else if (code >= 0x20) {
            // 只累积可见字符
            lineBuf += ch
          }
        }
      })

      /*
       * 尺寸变化 → 同步 cols/rows 给 PTY。
       *
       * **必须做尺寸去重**，否则会形成 ResizeObserver 反馈循环：
       *   observe 触发 → fit.fit() 改 canvas 尺寸 → 再次触发 observe → …
       * 浏览器报 `ResizeObserver loop completed with undelivered notifications`，
       * 在 Electron 里配合折叠重建会直接卡死主线程（用户反馈）。
       *
       * 只在「宿主元素的实际宽高真的变了」时才 fit：
       * fit 自身改的是内部 canvas，宿主 div 尺寸由 flex 布局决定，
       * 两者一致时说明这次回调是 fit 引起的，直接跳过。
       */
      let lastW = 0
      let lastH = 0
      const resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0]
        if (!entry) return
        // offsetParent 为 null 说明被 display:none 隐藏（折叠态），跳过
        if (host.offsetParent === null) return

        const { width, height } = entry.contentRect
        if (width === lastW && height === lastH) return
        if (width <= 0 || height <= 0) return
        lastW = width
        lastH = height

        try {
          fit.fit()
          void api.resize(tab.id, term.cols, term.rows)
        } catch {
          // 容器尺寸为 0 时忽略
        }
      })
      resizeObserver.observe(host)

      instancesRef.current.set(tab.id, {
        term,
        fit,
        host,
        dispose: () => {
          resizeObserver.disconnect()
          inputDisposable.dispose()
          void api.kill(tab.id)
          term.dispose()
          host.remove()
        },
      })
    }

    // 清理已不存在的标签（用户关闭的）
    for (const [id, inst] of instancesRef.current) {
      if (!tabs.some((t) => t.id === id)) {
        inst.dispose()
        instancesRef.current.delete(id)
      }
    }
  }, [tabs, cwd])

  // PTY 输出 → 对应终端
  useEffect(() => {
    const api = window.desktopAPI?.terminal
    if (!api) return

    const offData = api.onData((event) => {
      const inst = instancesRef.current.get(event.id)
      if (inst) inst.term.write(event.data)

      /*
       * 命令结束检测：输出末尾出现 shell 提示符 → 认为上一条命令已跑完。
       *
       * 为什么用提示符而不是「PTY 子进程消失」：
       * 子进程检测需要主进程轮询进程树，成本高且有延迟；
       * 而提示符是 shell 自己给出的「可以输入下一条」信号，最直接。
       *
       * 覆盖的常见形态：
       * - bash/zsh：`$ ` `% ` `# `
       * - PowerShell：`PS C:\path>`（允许尾随空格）
       * - Windows cmd：`C:\path>`
       * 只检查输出的尾部 200 字符，避免长输出里偶然出现的 `$ ` 误判。
       *
       * 已知限制：自定义提示符（oh-my-posh / starship / 彩色 PS1）会带
       * ANSI 转义序列或特殊字符，匹配不到。此时表现为「命令一直显示运行中」，
       * 属于可接受的降级——用户仍能看到命令在跑，只是不会自动消失。
       */
      const tail = event.data.slice(-200)
      const promptRe = /(?:^|\n)(?:PS [^>\n]*>\s*|[\w~./\\-]*\s*[$%#]\s*)$/
      if (promptRe.test(tail)) {
        useTerminalStore.getState().markCommandEnd(event.id)
      }
    })

    const offExit = api.onExit((event) => {
      const inst = instancesRef.current.get(event.id)
      if (inst) inst.term.write(`\r\n[进程已退出，退出码 ${event.exitCode}]\r\n`)
      // PTY 都没了，运行状态一定结束
      useTerminalStore.getState().markCommandEnd(event.id)
    })

    return () => {
      offData()
      offExit()
    }
  }, [])

  // 切换激活标签：显示对应的 host，并重新 fit（隐藏时尺寸为 0，无法 fit）
  useEffect(() => {
    for (const [id, inst] of instancesRef.current) {
      inst.host.style.display = id === activeId ? 'block' : 'none'
    }
    if (!activeId) return
    const inst = instancesRef.current.get(activeId)
    if (!inst) return
    requestAnimationFrame(() => {
      try {
        inst.fit.fit()
        void window.desktopAPI?.terminal.resize(activeId, inst.term.cols, inst.term.rows)
        inst.term.focus()
      } catch {
        // 容器尚未完成布局，下次切换会再试
      }
    })
  }, [activeId, tabs])

  /*
   * 从折叠态恢复显示时重新 fit。
   *
   * 折叠期间容器是 display:none，ResizeObserver 回调会因
   * `offsetParent === null` 提前返回（见上方去重逻辑），
   * 所以恢复显示的瞬间必须主动 fit 一次，否则终端会保持
   * 折叠前的尺寸，出现「右边一大片空白」或「内容被裁掉」。
   *
   * 用 rAF 而不是同步调用：此时 flex 布局刚完成，同步读尺寸
   * 可能拿到 0（React 还没提交完 DOM）。
   */
  useEffect(() => {
    if (!visible) return
    const inst = activeId ? instancesRef.current.get(activeId) : null
    if (!inst) return
    const raf = requestAnimationFrame(() => {
      try {
        inst.fit.fit()
        void window.desktopAPI?.terminal.resize(activeId!, inst.term.cols, inst.term.rows)
      } catch {
        // 容器尚未完成布局，ResizeObserver 会在尺寸变化时兜底
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [visible, activeId])

  // 卸载：销毁全部终端
  useEffect(() => {
    const instances = instancesRef.current
    return () => {
      for (const inst of instances.values()) inst.dispose()
      instances.clear()
    }
  }, [])

  const handleClose = (id: string) => {
    const closed = closeTab(id)
    if (!closed) return
    const inst = instancesRef.current.get(closed)
    if (inst) {
      inst.dispose()
      instancesRef.current.delete(closed)
    }
  }

  /** 清空当前终端的可视区（不影响 PTY 进程与后续输出） */
  const handleClear = () => {
    if (!activeId) return
    instancesRef.current.get(activeId)?.term.clear()
    setOpenPopover(null)
  }

  return (
    <div className={styles.container} style={{ display: visible ? 'flex' : 'none' }}>
      {/*
        标签栏（对齐参考图 4）：左侧是各终端标签，右侧一组操作图标。
        终端顶部不铺背景色——与终端画布连成一体，靠标签选中态区分。
      */}
      <div className={styles.tabBar}>
        <div className={styles.tabList} role="tablist">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`${styles.tab} ${tab.id === activeId ? styles.tabActive : ''}`}
              role="tab"
              aria-selected={tab.id === activeId}
              onClick={() => activateTab(tab.id)}
            >
              <span className={styles.tabTitle}>{tab.title}</span>
              <button
                type="button"
                className={styles.tabClose}
                title="关闭终端"
                aria-label={`关闭 ${tab.title}`}
                onClick={(e) => {
                  // 阻止冒泡：否则点关闭会同时触发「切换标签」
                  e.stopPropagation()
                  handleClose(tab.id)
                }}
              >
                <IconCrossStroked size="extra-small" />
              </button>
            </div>
          ))}
        </div>

        {/* 右侧操作区：新建 / 实例列表 / 更多 / 最大化 / 收起 */}
        <div className={styles.tabActions} ref={popoverRef}>
          <button
            type="button"
            className={styles.tabAction}
            title="新建终端"
            aria-label="新建终端"
            onClick={() => createTab()}
          >
            <IconPlusStroked size="small" />
          </button>

          <button
            type="button"
            className={`${styles.tabAction} ${openPopover === 'instances' ? styles.tabActionActive : ''}`}
            title="切换终端"
            aria-label="切换终端"
            aria-haspopup="menu"
            aria-expanded={openPopover === 'instances'}
            onClick={() => setOpenPopover((v) => (v === 'instances' ? null : 'instances'))}
          >
            <IconChevronDownStroked size="small" />
          </button>

          <button
            type="button"
            className={`${styles.tabAction} ${openPopover === 'more' ? styles.tabActionActive : ''}`}
            title="更多终端操作"
            aria-label="更多终端操作"
            aria-haspopup="menu"
            aria-expanded={openPopover === 'more'}
            onClick={() => setOpenPopover((v) => (v === 'more' ? null : 'more'))}
          >
            <IconMoreStroked size="small" />
          </button>

          <button
            type="button"
            className={styles.tabAction}
            title={terminalMaximized ? '还原面板高度' : '最大化面板'}
            aria-label={terminalMaximized ? '还原面板高度' : '最大化面板'}
            aria-pressed={terminalMaximized}
            onClick={toggleTerminalMaximized}
          >
            {terminalMaximized ? <IconShrinkScreenStroked size="small" /> : <IconMaximize2Stroked size="small" />}
          </button>

          <button
            type="button"
            className={styles.tabAction}
            title="收起终端面板"
            aria-label="收起终端面板"
            onClick={() => setTerminalVisible(false)}
          >
            <IconChevronDownStroked size="small" className={styles.iconCollapse} />
          </button>

          {openPopover === 'instances' && (
            <div className={`${styles.popover} zw-overlay`} role="menu">
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="menuitem"
                  className={`zw-overlay-item ${styles.popoverItem} ${
                    tab.id === activeId ? styles.popoverItemActive : ''
                  }`}
                  onClick={() => {
                    activateTab(tab.id)
                    setOpenPopover(null)
                  }}
                >
                  <IconTerminal size="small" />
                  <span className={styles.popoverItemText}>{tab.title}</span>
                </button>
              ))}
            </div>
          )}

          {openPopover === 'more' && (
            <div className={`${styles.popover} zw-overlay`} role="menu">
              <button
                type="button"
                role="menuitem"
                className="zw-overlay-item"
                onClick={handleClear}
              >
                清空终端
              </button>
              <button
                type="button"
                role="menuitem"
                className="zw-overlay-item"
                disabled={!activeId}
                onClick={() => {
                  if (activeId) handleClose(activeId)
                  setOpenPopover(null)
                }}
              >
                关闭当前终端
              </button>
            </div>
          )}
        </div>
      </div>

      {error && (
        <div className={styles.error}>
          <Typography.Text type="danger" size="small">
            {error}
          </Typography.Text>
        </div>
      )}

      {/* 所有终端的宿主容器；单个 host 由 effect 动态创建并 append */}
      <div ref={containerRef} className={styles.host} />
    </div>
  )
}
