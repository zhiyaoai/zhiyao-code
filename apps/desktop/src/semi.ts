/**
 * Semi 组件与图标按需引入入口。
 *
 * 为什么不用 `import { Button } from '@douyinfe/semi-ui'`：
 * 从主入口引入会把全部组件的样式打进 CSS（实测 664KB）。
 * 按需从子路径引入，只打包用到的组件样式。
 *
 * 图标同理：从 `semi-icons/lib/es/icons/<Name>` 逐个引入，
 * 而不是 `import { IconFile } from '@douyinfe/semi-icons'`。
 *
 * **图标风格统一规则（强制）**：
 * 整个桌面端只用**线性（Stroked）图标**，不用实心/填充图标。
 *
 * Semi 的同名图标有两套，视觉差异很明显：
 * - 默认版（`IconFolder`）：笔画 1.5 圆角 → 3px 粗，圆点也是实心圆
 * - Stroked 版（`IconFolderStroked`）：笔画 1~1.25 圆角 → 2~2.5px 粗
 * 混用会出现「有的图标粗、有的细」的割裂感，所以凡是存在 `*Stroked`
 * 变体的一律用变体。
 *
 * Semi 完全没有线性版的图标（Git / File / Puzzle / InfoCircle / Export），
 * 由 `@/components/icons/LinearIcons` 按同一套规格（24 画布、
 * stroke-width 1.5、round 端点）自绘，不要退回实心版。
 *
 * 用法：import { Button, TextArea } from '@/semi'
 *      import { IconFileLinear } from '@/components/icons/LinearIcons'
 */

import IconCheckCircleStroked from '@douyinfe/semi-icons/lib/es/icons/IconCheckCircleStroked'
import IconChevronDownStroked from '@douyinfe/semi-icons/lib/es/icons/IconChevronDownStroked'
import IconChevronLeft from '@douyinfe/semi-icons/lib/es/icons/IconChevronLeft'
import IconChevronRightStroked from '@douyinfe/semi-icons/lib/es/icons/IconChevronRightStroked'
import IconCodeStroked from '@douyinfe/semi-icons/lib/es/icons/IconCodeStroked'
import IconCommand from '@douyinfe/semi-icons/lib/es/icons/IconCommand'
import IconCommentStroked from '@douyinfe/semi-icons/lib/es/icons/IconCommentStroked'
import IconCreditCardStroked from '@douyinfe/semi-icons/lib/es/icons/IconCreditCardStroked'
import IconCrossStroked from '@douyinfe/semi-icons/lib/es/icons/IconCrossStroked'
import IconDeleteStroked from '@douyinfe/semi-icons/lib/es/icons/IconDeleteStroked'
import IconEditStroked from '@douyinfe/semi-icons/lib/es/icons/IconEditStroked'
import IconFolderOpenStroked from '@douyinfe/semi-icons/lib/es/icons/IconFolderOpenStroked'
import IconFolderStroked from '@douyinfe/semi-icons/lib/es/icons/IconFolderStroked'
import IconGlobeStroked from '@douyinfe/semi-icons/lib/es/icons/IconGlobeStroked'
import IconHistory from '@douyinfe/semi-icons/lib/es/icons/IconHistory'
import IconIssueStroked from '@douyinfe/semi-icons/lib/es/icons/IconIssueStroked'
import IconKeyStroked from '@douyinfe/semi-icons/lib/es/icons/IconKeyStroked'
import IconLoading from '@douyinfe/semi-icons/lib/es/icons/IconLoading'
import IconMaximize2Stroked from '@douyinfe/semi-icons/lib/es/icons/IconMaximize2Stroked'
import IconMoreStroked from '@douyinfe/semi-icons/lib/es/icons/IconMoreStroked'
import IconOrderedListStroked from '@douyinfe/semi-icons/lib/es/icons/IconOrderedListStroked'
import IconPlusStroked from '@douyinfe/semi-icons/lib/es/icons/IconPlusStroked'
import IconRefresh from '@douyinfe/semi-icons/lib/es/icons/IconRefresh'
import IconSearchStroked from '@douyinfe/semi-icons/lib/es/icons/IconSearchStroked'
import IconSendStroked from '@douyinfe/semi-icons/lib/es/icons/IconSendStroked'
import IconSettingStroked from '@douyinfe/semi-icons/lib/es/icons/IconSettingStroked'
import IconShieldStroked from '@douyinfe/semi-icons/lib/es/icons/IconShieldStroked'
import IconShrinkScreenStroked from '@douyinfe/semi-icons/lib/es/icons/IconShrinkScreenStroked'
import IconSidebar from '@douyinfe/semi-icons/lib/es/icons/IconSidebar'
import IconStop from '@douyinfe/semi-icons/lib/es/icons/IconStop'
import IconTerminal from '@douyinfe/semi-icons/lib/es/icons/IconTerminal'
import IconTick from '@douyinfe/semi-icons/lib/es/icons/IconTick'
import IconUserStroked from '@douyinfe/semi-icons/lib/es/icons/IconUserStroked'
import Avatar from '@douyinfe/semi-ui/lib/es/avatar'
import Button from '@douyinfe/semi-ui/lib/es/button'
import Checkbox from '@douyinfe/semi-ui/lib/es/checkbox'
import ConfigProvider from '@douyinfe/semi-ui/lib/es/configProvider'
import Empty from '@douyinfe/semi-ui/lib/es/empty'
import Input from '@douyinfe/semi-ui/lib/es/input'
import Modal from '@douyinfe/semi-ui/lib/es/modal'
import Popover from '@douyinfe/semi-ui/lib/es/popover'
import Radio from '@douyinfe/semi-ui/lib/es/radio'
import Select from '@douyinfe/semi-ui/lib/es/select'
import Spin from '@douyinfe/semi-ui/lib/es/spin'
import Switch from '@douyinfe/semi-ui/lib/es/switch'
import Tag from '@douyinfe/semi-ui/lib/es/tag'
import TextArea from '@douyinfe/semi-ui/lib/es/input/textarea'
import Toast from '@douyinfe/semi-ui/lib/es/toast'
import Typography from '@douyinfe/semi-ui/lib/es/typography'

export {
  Avatar,
  Button,
  Checkbox,
  ConfigProvider,
  Empty,
  Input,
  Modal,
  Popover,
  Radio,
  Select,
  Spin,
  Switch,
  Tag,
  TextArea,
  Toast,
  Typography,
  IconCheckCircleStroked,
  IconChevronDownStroked,
  IconChevronLeft,
  IconChevronRightStroked,
  IconCodeStroked,
  IconCommand,
  IconCommentStroked,
  IconCreditCardStroked,
  IconCrossStroked,
  IconDeleteStroked,
  IconEditStroked,
  IconFolderOpenStroked,
  IconFolderStroked,
  IconGlobeStroked,
  IconHistory,
  IconIssueStroked,
  IconKeyStroked,
  IconLoading,
  IconMaximize2Stroked,
  IconMoreStroked,
  IconOrderedListStroked,
  IconPlusStroked,
  IconRefresh,
  IconSearchStroked,
  IconSendStroked,
  IconSettingStroked,
  IconShieldStroked,
  IconShrinkScreenStroked,
  IconSidebar,
  IconStop,
  IconTerminal,
  IconTick,
  IconUserStroked,
}
