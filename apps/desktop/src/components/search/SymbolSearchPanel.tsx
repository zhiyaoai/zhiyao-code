/**
 * 代码符号检索面板（代码索引）。
 *
 * 对应 docs/01-PRD.md §4.1「代码索引」与 §3.3 场景 C：
 * 用自然语言或符号名检索代码库，结果可点击跳转到编辑器对应行。
 *
 * 与「全局搜索」的区别：
 * - 全局搜索 = 精确文本/正则匹配
 * - 代码索引 = BM25 语义排序（符号名 > 路径 > 内容），支持模糊词
 */

import { useCallback, useEffect, useState } from 'react'

import { Button, Input, Spin, Tag, Typography } from '@/semi'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import styles from './SymbolSearchPanel.module.css'

const KIND_LABELS: Record<string, string> = {
  function: '函数',
  class: '类',
  interface: '接口',
  type: '类型',
  enum: '枚举',
  method: '方法',
  variable: '变量',
  struct: '结构体',
  trait: 'Trait',
  module: '模块',
  heading: '标题',
}

export function SymbolSearchPanel() {
  const projectRoot = useWorkspaceStore((s) => s.projectRoot)
  const openFile = useWorkspaceStore((s) => s.openFile)

  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [building, setBuilding] = useState(false)
  const [stats, setStats] = useState<{ files: number; symbols: number } | null>(null)
  const [hits, setHits] = useState<
    Array<{ path: string; line: number; snippet: string; symbolName: string | null; kind: string | null; score: number }>
  >([])
  const [error, setError] = useState<string | null>(null)
  const [searched, setSearched] = useState(false)

  // 打开项目后自动读取索引状态，未构建则提示
  useEffect(() => {
    const api = window.desktopAPI?.index
    if (!api || !projectRoot) return
    void api.stats({ root: projectRoot }).then((res) => {
      if (res.ok && res.data) setStats({ files: res.data.files, symbols: res.data.symbols })
      else setStats(null)
    })
  }, [projectRoot])

  const handleBuild = useCallback(async () => {
    const api = window.desktopAPI?.index
    if (!api || !projectRoot) return

    setBuilding(true)
    setError(null)
    try {
      const res = await api.build({ root: projectRoot })
      if (!res.ok) {
        setError(res.error)
        return
      }
      setStats({ files: res.data.files, symbols: res.data.symbols })
    } finally {
      setBuilding(false)
    }
  }, [projectRoot])

  const handleSearch = useCallback(async () => {
    const api = window.desktopAPI?.index
    if (!api || !projectRoot) return
    if (!query.trim()) {
      setHits([])
      setSearched(false)
      return
    }

    setSearching(true)
    setError(null)
    setSearched(true)
    try {
      const res = await api.search({ root: projectRoot, query: query.trim(), limit: 40 })
      if (!res.ok) {
        setError(res.error)
        setHits([])
        return
      }
      setHits(
        res.data.map((h) => ({
          path: h.path,
          line: h.line,
          snippet: h.snippet,
          symbolName: h.symbol?.name ?? null,
          kind: h.symbol?.kind ?? null,
          score: h.score,
        })),
      )
    } finally {
      setSearching(false)
    }
  }, [projectRoot, query])

  if (!projectRoot) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyDesc}>打开一个文件夹后，这里可以建立代码索引并检索符号。</p>
      </div>
    )
  }

  return (
    <div className={styles.container}>
      <div className={styles.searchBar}>
        <Input
          value={query}
          onChange={setQuery}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void handleSearch()
            }
          }}
          placeholder="检索符号或语义…"
          suffix={
            <Button size="small" theme="borderless" type="tertiary" onClick={() => void handleSearch()} loading={searching}>
              检索
            </Button>
          }
        />
      </div>

      <div className={styles.statusBar}>
        {stats ? (
          <Typography.Text size="small" type="tertiary">
            已索引 {stats.files} 文件 / {stats.symbols} 符号
          </Typography.Text>
        ) : (
          <Typography.Text size="small" type="tertiary">
            尚未建立索引
          </Typography.Text>
        )}
        <Button
          size="small"
          theme="borderless"
          type="tertiary"
          onClick={() => void handleBuild()}
          loading={building}
          className={styles.rebuildBtn}
        >
          {stats ? '重建索引' : '建立索引'}
        </Button>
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

        {!searching && !error && !stats && (
          <div className={styles.center}>
            <Typography.Text type="tertiary" size="small">
              点击上方「建立索引」后即可检索
            </Typography.Text>
          </div>
        )}

        {!searching && !error && stats && searched && hits.length === 0 && (
          <div className={styles.center}>
            <Typography.Text type="tertiary" size="small">
              没有匹配结果
            </Typography.Text>
          </div>
        )}

        {!searching &&
          hits.map((hit, index) => (
            <div
              key={`${hit.path}:${hit.line}:${index}`}
              className={styles.hit}
              onClick={() => void openFile(hit.path)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void openFile(hit.path)
              }}
            >
              <div className={styles.hitHeader}>
                {hit.symbolName && (
                  <span className={styles.symbolName}>{hit.symbolName}</span>
                )}
                {hit.kind && (
                  <Tag size="small" color="indigo">
                    {KIND_LABELS[hit.kind] ?? hit.kind}
                  </Tag>
                )}
                <span className={styles.hitPath}>
                  {hit.path}:{hit.line}
                </span>
              </div>
              {hit.snippet && <div className={styles.snippet}>{hit.snippet}</div>}
            </div>
          ))}
      </div>
    </div>
  )
}
