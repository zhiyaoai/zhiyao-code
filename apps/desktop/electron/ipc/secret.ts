/**
 * 加密存储 IPC：用 Electron `safeStorage` 加密敏感字符串。
 *
 * 为什么需要它：API Key、登录令牌如果明文写进 localStorage，
 * 任何能读到用户目录的进程都能直接拿走。`safeStorage` 在 Windows 上
 * 走 DPAPI（绑定当前用户账户），macOS 走 Keychain。
 *
 * 职责边界：
 * - 主进程只做「加密 / 解密」这一件事，不持有任何数据
 * - 密文由渲染层自己持久化，主进程不落盘
 * - `isAvailable()` 为 false 时（部分 Linux 无 keyring），
 *   调用方必须拒绝保存，而不是降级为明文
 */

import { ipcMain, safeStorage } from 'electron'

import { SECRET_CHANNELS, type IpcResult } from '../../shared/ipc.js'

export function registerSecretHandlers(): void {
  ipcMain.handle(SECRET_CHANNELS.isAvailable, (): IpcResult<boolean> => {
    try {
      return { ok: true, data: safeStorage.isEncryptionAvailable() }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle(SECRET_CHANNELS.encrypt, (_event, plaintext: string): IpcResult<string> => {
    if (!plaintext) return { ok: false, error: '待加密内容为空' }
    if (!safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: '当前系统不支持加密存储' }
    }
    try {
      return { ok: true, data: safeStorage.encryptString(plaintext).toString('base64') }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle(SECRET_CHANNELS.decrypt, (_event, ciphertext: string): IpcResult<string> => {
    if (!ciphertext) return { ok: false, error: '待解密内容为空' }
    if (!safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: '当前系统不支持加密存储' }
    }
    try {
      const buf = Buffer.from(ciphertext, 'base64')
      return { ok: true, data: safeStorage.decryptString(buf) }
    } catch (err) {
      // 换机器 / 换用户账户后 DPAPI 解不开，属预期情况，按失败返回
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
}
