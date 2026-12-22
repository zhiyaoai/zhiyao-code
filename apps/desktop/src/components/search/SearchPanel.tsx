/**
 * 全局搜索面板。
 *
 * 功能（对应 docs/01-PRD.md §4.1 全局搜索）：
 * - 支持正则、大小写敏感、全词匹配
 * - 结果按文件分组，显示命中行
 * - 点击结果跳转到编辑器对应行
 */

import { useCallback, useState } from 'react'

import {
  Button,
  IconChevronDownStroked,
  IconChevronRightStroked,
  IconCrossStroked,
  Input,
  Spin,
  Tag,
  Typography,
} from '@/semi'
import { useLayoutStore } from '@/stores/useLayoutStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import styles from './SearchPanel.module.css'

interface SearchHit {
  path: string
  line: number
  text: string
}

interface FileGroup {
  path: string
  hits: SearchHit[]
}

export function SearchPanel() {
  const projectRoot = useWorkspaceStore((s) => s.projectRoot)
  const openFile = useWorkspaceStore((s) => s.openFile)
  /** 限定目录（来自「在文件夹中查找」），空串表示全项目 */
  const searchScope = useLayoutStore((s) => s.searchScope)
  const setSearchScope = useLayoutStore((s) => s.setSearchScope)

  const [query, setQuery] = useState('')
  const [useRegex, setUseRegex] = useState(false)
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [searching, setSearching] = useState(false)
  const [groups, setGroups] = useState<FileGroup[]>([])
  const [error, setError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())

  const handleSearch = useCallback(async () => {
    const api = window.desktopAPI?.fs
    if (!api || !projectRoot) return
    if (!query.trim()) {
      setGroups([])
      return
    }

    setSearching(true)
    setError(null)
    try {
      const result = await api.search({
        root: projectRoot,
        query: query.trim(),
        ...(searchScope ? { path: searchScope } : {}),
        limit: 300,
        regex: useRegex,
        caseSensitive,
        wholeWord,
      })

      if (!result.ok) {
        setError(result.error)
        setGroups([])
        return
      }

      // 按文件分组
      const map = new Map<string, SearchHit[]>()
      for (const hit of result.data) {
        const list = map.get(hit.path) ?? []
        list.push(hit)
        map.set(hit.path, list)
      }

      const grouped: FileGroup[] = Array.from(map.entries())
        .map(([path, hits]) => ({ path, hits }))
        .sort((a, b) => b.hits.length - a.hits.length)

      setGroups(grouped)
      setCollapsed(new Set())
    } finally {
      setSearching(false)
    }
  }, [projectRoot, query, useRegex, caseSensitive, wholeWord, searchScope])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void handleSearch()
    }
  }

  const toggleCollapse = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const totalHits = groups.reduce((sum, g) => sum + g.hits.length, 0)

  if (!projectRoot) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyDesc}>打开一个文件夹后，这里可以搜索它的内容。</p>
      </div>
    )
  }

  return (
    <div className={styles.container}>
      <div className={styles.searchBar}>
        <Input
          value={query}
          onChange={setQuery}
          onKeyDown={handleKeyDown}
          placeholder={searchScope ? `在 ${searchScope} 中搜索…` : '搜索内容…'}
          suffix={
            <Button
              size="small"
              theme="borderless"
              type="tertiary"
              onClick={() => void handleSearch()}
              loading={searching}
            >
              搜索
            </Button>
          }
        />
      </div>

      {/* 限定目录：只在「在文件夹中查找」进入时出现，可一键清除回到全项目 */}
      {searchScope && (
        <div className={styles.scopeRow}>
          <span className={styles.scopeLabel} title={searchScope}>
            范围：{searchScope}
          </span>
          <button
            type="button"
            className={styles.scopeClear}
            title="清除范围，改为全项目搜索"
            aria-label="清除搜索范围"
            onClick={() => setSearchScope('')}
          >
            <IconCrossStroked size="extra-small" />
          </button>
        </div>
      )}

      <div className={styles.options}>
        <ToggleOption label=".*" title="正则表达式" active={useRegex} onClick={() => setUseRegex(!useRegex)} />
        <ToggleOption label="Aa" title="区分大小写" active={caseSensitive} onClick={() => setCaseSensitive(!caseSensitive)} />
        <ToggleOption label="ab" title="全词匹配" active={wholeWord} onClick={() => setWholeWord(!wholeWord)} />
        {totalHits > 0 && (
          <Typography.Text size="small" type="tertiary" className={styles.summary}>
            {totalHits} 处 · {groups.length} 个文件
          </Typography.Text>
        )}
      </div>

      <div className={styles.body}>
        {searching && (
          <div className={styles.center}>
            <Spin />
          </div>
        )}

        {!searching && error && (
          <div className={styles.center}>
            <Typography.Text type="danger" size="small">
              {error}
            </Typography.Text>
          </div>
        )}

        {!searching && !error && groups.length === 0 && query && (
          <div className={styles.center}>
            <Typography.Text type="tertiary" size="small">
              没有匹配结果
            </Typography.Text>
          </div>
        )}

        {!searching &&
          groups.map((group) => {
            const isCollapsed = collapsed.has(group.path)
            return (
              <div key={group.path} className={styles.group}>
                <div
                  className={styles.groupHeader}
                  onClick={() => toggleCollapse(group.path)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') toggleCollapse(group.path)
                  }}
                >
                  <span className={styles.groupIcon}>
                    {isCollapsed ? (
                      <IconChevronRightStroked size="small" />
                    ) : (
                      <IconChevronDownStroked size="small" />
                    )}
                  </span>
                  <span className={styles.groupPath}>{group.path}</span>
                  <Tag size="small" color="grey">
                    {group.hits.length}
                  </Tag>
                </div>

                {!isCollapsed &&
                  group.hits.map((hit) => (
                    <div
                      key={`${hit.path}:${hit.line}`}
                      className={styles.hit}
                      onClick={() => void openFile(hit.path)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void openFile(hit.path)
                      }}
                    >
                      <span className={styles.hitLine}>{hit.line}</span>
                      <span className={styles.hitText}>{hit.text}</span>
                    </div>
                  ))}
              </div>
            )
          })}
      </div>
    </div>
  )
}

interface ToggleOptionProps {
  label: string
  title: string
  active: boolean
  onClick: () => void
}

function ToggleOption({ label, title, active, onClick }: ToggleOptionProps) {
  return (
    <button
      type="button"
      className={`${styles.toggle} ${active ? styles.toggleActive : ''}`}
      title={title}
      onClick={onClick}
    >
      {label}
    </button>
  )
}
