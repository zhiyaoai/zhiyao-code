/// <reference types="vite/client" />

import type {
  DesktopChatStoreAPI,
  DesktopFsAPI,
  DesktopGitAPI,
  DesktopIndexAPI,
  DesktopMcpAPI,
  DesktopNetAPI,
  DesktopSecretAPI,
  DesktopShellAPI,
  DesktopSkillsAPI,
  DesktopTerminalAPI,
  DesktopWindowAPI,
} from '../shared/ipc.js'

/** preload 暴露的桌面 API 类型声明 */
interface DesktopAPI {
  getAppInfo(): { version: string; platform: string }
  fs: DesktopFsAPI
  shell: DesktopShellAPI
  terminal: DesktopTerminalAPI
  git: DesktopGitAPI
  index: DesktopIndexAPI
  net: DesktopNetAPI
  secret: DesktopSecretAPI
  mcp: DesktopMcpAPI
  skills: DesktopSkillsAPI
  window: DesktopWindowAPI
  chatStore: DesktopChatStoreAPI
}

declare global {
  interface Window {
    desktopAPI?: DesktopAPI
  }
}
