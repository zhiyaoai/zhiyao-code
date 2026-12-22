/**
 * 工作区操作辅助（跨组件复用，带用户反馈）。
 *
 * 不放 store：store 的 error 字段没有任何组件渲染，
 * 文件夹选择这类用户主动触发的操作必须即时可见，走 Toast。
 */

import { Toast } from '@/semi'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

/** 弹系统文件夹选择对话框，选中后切换工作区（取消则不动） */
export async function pickFolderAndOpen(): Promise<void> {
  const shell = window.desktopAPI?.shell
  if (!shell) {
    Toast.warning('打开文件夹仅在桌面端可用')
    return
  }
  try {
    const res = await shell.openFolderDialog()
    if (!res.ok) {
      Toast.error(res.error)
      return
    }
    if (res.data) await useWorkspaceStore.getState().setProject(res.data)
  } catch (err) {
    Toast.error((err as Error).message)
  }
}
