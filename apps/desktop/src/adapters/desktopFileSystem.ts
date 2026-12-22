/**
 * 桌面端 FileSystem 适配器。
 *
 * 把 agent-core 的 FileSystemAdapter 接口映射到 IPC 调用。
 * 这样 agent-core 保持零平台依赖，桌面端负责具体实现。
 */

import type { DirEntry, FileSystemAdapter } from '@zywork/tool-registry'

import type { DesktopFsAPI } from '../../shared/ipc.js'

export class DesktopFileSystem implements FileSystemAdapter {
  constructor(
    private readonly api: DesktopFsAPI,
    private readonly root: string,
  ) {}

  private async unwrap<T>(promise: Promise<{ ok: true; data: T } | { ok: false; error: string }>): Promise<T> {
    const result = await promise
    if (!result.ok) {
      throw new Error(result.error)
    }
    return result.data
  }

  async readFile(path: string): Promise<string> {
    const result = await this.unwrap(this.api.readFile({ root: this.root, path }))
    return result.content
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.unwrap(this.api.writeFile({ root: this.root, path, content }))
  }

  async exists(path: string): Promise<boolean> {
    return this.unwrap(this.api.exists({ root: this.root, path }))
  }

  async list(dir: string): Promise<DirEntry[]> {
    const entries = await this.unwrap(this.api.list({ root: this.root, path: dir }))
    return entries.map((e) => ({ name: e.name, type: e.type, size: e.size }))
  }

  async delete(path: string): Promise<void> {
    await this.unwrap(this.api.delete({ root: this.root, path }))
  }
}
