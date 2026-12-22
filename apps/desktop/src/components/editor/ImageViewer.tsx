/**
 * 图片预览：只读展示。
 *
 * 为什么单独一个组件而不是塞进 CodeEditor 分支：
 * 图片不参与编辑（没有光标、没有撤销、不能保存），与文本编辑器是
 * 两种完全不同的交互。混在一个组件里会让「是否可编辑」「保存什么」
 * 这些判断散落在各处，容易出错（比如 Ctrl+S 把图片写成空文件）。
 */

import styles from './ImageViewer.module.css'

export interface ImageViewerProps {
  /** data URL */
  src: string
  /** 文件名（alt 与底部信息条用） */
  name: string
}

export function ImageViewer({ src, name }: ImageViewerProps) {
  return (
    <div className={styles.container}>
      {/*
       * 棋盘格底：图片常带透明通道，棋盘格是最通用的「透明」表达。
       * 用 CSS 渐变画格，不引图片资源；颜色走令牌，明暗主题自动适配。
       */}
      <div className={styles.stage}>
        <img className={styles.image} src={src} alt={name} />
      </div>
      <div className={styles.info}>
        <span className={styles.infoName}>{name}</span>
        <span className={styles.infoHint}>只读预览</span>
      </div>
    </div>
  )
}
