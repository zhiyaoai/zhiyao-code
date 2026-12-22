/**
 * Semi 组件按需引入入口（管理端）。
 *
 * 与桌面端一致：从子路径引入，避免全量样式打包。
 *
 * **本文件是管理端引用 Semi 组件的唯一入口**。
 * 业务代码只从 `@/semi` 取组件，不直接 import `@douyinfe/semi-ui`——
 * 否则按需引入就退化成散落各处的深路径依赖，换库时无法一处收口。
 *
 * 另外本文件承担「类型适配」职责：Semi 的类型定义与项目开启的
 * `exactOptionalPropertyTypes` 有几处天然冲突，统一在这里收口，
 * 不让每个调用点都去写 `?? ''` 之类的噪音。
 */

import Banner from '@douyinfe/semi-ui/lib/es/banner'
import Button from '@douyinfe/semi-ui/lib/es/button'
import RawCard from '@douyinfe/semi-ui/lib/es/card'
import Checkbox from '@douyinfe/semi-ui/lib/es/checkbox'
import ConfigProvider from '@douyinfe/semi-ui/lib/es/configProvider'
import Divider from '@douyinfe/semi-ui/lib/es/divider'
import RawDropdown from '@douyinfe/semi-ui/lib/es/dropdown'
import Empty from '@douyinfe/semi-ui/lib/es/empty'
import Input from '@douyinfe/semi-ui/lib/es/input'
import TextAreaRaw from '@douyinfe/semi-ui/lib/es/input/textarea'
import Layout from '@douyinfe/semi-ui/lib/es/layout'
import Modal from '@douyinfe/semi-ui/lib/es/modal'
import Nav from '@douyinfe/semi-ui/lib/es/navigation'
import Popconfirm from '@douyinfe/semi-ui/lib/es/popconfirm'
import RawSelect from '@douyinfe/semi-ui/lib/es/select'
import Skeleton from '@douyinfe/semi-ui/lib/es/skeleton'
import RawSpace from '@douyinfe/semi-ui/lib/es/space'
import Spin from '@douyinfe/semi-ui/lib/es/spin'
import Switch from '@douyinfe/semi-ui/lib/es/switch'
import Table from '@douyinfe/semi-ui/lib/es/table'
import Tabs from '@douyinfe/semi-ui/lib/es/tabs'
import Tag from '@douyinfe/semi-ui/lib/es/tag'
import Toast from '@douyinfe/semi-ui/lib/es/toast'
import Tooltip from '@douyinfe/semi-ui/lib/es/tooltip'
import Typography from '@douyinfe/semi-ui/lib/es/typography'

/** 中文语言包：分页、空态、日期等内置文案需要它，否则默认英文 */
import zh_CN from '@douyinfe/semi-ui/lib/es/locale/source/zh_CN'

/*
 * 图标统一从 semi-icons 引入并在此处集中导出。
 *
 * 规则：凡存在 *Stroked 变体的，一律用变体（笔画 2~2.5px）；
 * 只有不存在变体时才用默认版（笔画约 3px）。混用会出现
 * 「有的粗有的细」的割裂感，与桌面端的图标规范保持一致。
 */
import {
  IconBellStroked,
  IconComponentStroked,
  IconCreditCardStroked,
  IconKeyStroked,
  IconPlusStroked,
  IconSearchStroked,
  IconSettingStroked,
  IconUserStroked,
} from '@douyinfe/semi-icons'

import type { CardProps } from '@douyinfe/semi-ui/lib/es/card'
import type { DropDownMenuItem } from '@douyinfe/semi-ui/lib/es/dropdown'
import type { SpaceProps } from '@douyinfe/semi-ui/lib/es/space'

/** 中文语言包（供 ConfigProvider 使用） */
export const LOCALE_ZH_CN = zh_CN

/**
 * 把 props 的可选属性放宽为「允许显式 undefined」。
 *
 * 项目开了 `exactOptionalPropertyTypes`：`className?: string` 的含义是
 * 「要么不传，要么传 string」，不接受 `string | undefined`。
 * 但 CSS Modules 的索引签名返回值天生就是 `string | undefined`
 * （未定义的类名必须能取到 undefined），两者必然冲突。
 *
 * 与其在每个调用点写 `styles.x ?? ''`，不如在组件入口放宽一次。
 * 这只是类型层适配，不影响运行时——Semi 内部用 cls() 处理 undefined。
 */
type Loose<T> = { [K in keyof T]?: T[K] | undefined }

/**
 * 多行文本域。
 *
 * 从 `input/textarea` 子路径直接引入而不是 `Input.TextArea`：
 * 后者经过一层静态属性挂载，类型会被削弱成隐式 any，
 * 导致 `onChange` 的参数丢失类型（TS7006）。
 */
export const TextArea = TextAreaRaw

/**
 * 卡片。
 *
 * 收窄原因：Semi 的 CardProps 里 `className?: string`、
 * `bodyStyle?: CSSProperties` 都不能传 undefined，与上面的
 * `Loose` 说明是同一个问题。管理端所有区块都用它当容器。
 */
export const Card = RawCard as unknown as React.ComponentType<Loose<CardProps>>

/**
 * 间距容器。
 *
 * 收窄原因同 Card（className 冲突）。
 */
export const Space = RawSpace as unknown as React.ComponentType<Loose<SpaceProps>>

/**
 * 下拉选项形态。
 *
 * 统一用 `{ label, value }` 而不是 `Select.Option` 子节点：
 * - 与原生 `<option>` 的写法最接近，迁移时改动最小
 * - 选项来自常量数组时可以直接 map，不必嵌套 JSX
 */
export interface SemiOption {
  label: string
  value: string
}

/**
 * Select 的窄类型声明。
 *
 * **为什么必须收窄**：Semi 的 Select 用一组条件类型推断 value 形态
 * （单选 / 多选 / onChangeWithObject 的组合），在 `exactOptionalPropertyTypes`
 * 下 TS 直接报 TS2589「Type instantiation is excessively deep」。
 * 这是 Semi 2.105 的类型定义与严格模式共同导致的，不是用法错误，
 * 也无法通过传参绕过。
 *
 * 收窄策略：只声明管理端实际用到的 props，全部显式、不依赖泛型推断。
 * 代价是失去「value 类型与 optionList 联动」的检查——但我们用到的
 * 都是字符串枚举，业务层自己保证，这个检查的收益远小于编译失败。
 */
export interface SelectProps {
  value?: string | undefined
  /** 单选用 optionList；管理端没有多选场景 */
  optionList: SemiOption[]
  onChange?: ((value: string) => void) | undefined
  placeholder?: string | undefined
  disabled?: boolean | undefined
  size?: 'small' | 'default' | 'large' | undefined
  style?: React.CSSProperties | undefined
  className?: string | undefined
}

export const Select = RawSelect as unknown as React.ComponentType<SelectProps>

/**
 * 下拉菜单。
 *
 * 收窄原因同 Select：Dropdown 的 props 继承自 TooltipProps，
 * 带一堆可选的浮层配置，在 `exactOptionalPropertyTypes` 下
 * 传 `className: string | undefined` 会报 TS2375。
 *
 * **关于开合行为**：Semi 2.105 的 `trigger="click"` 只把 click 绑成
 * 幂等的 `show()`，不 toggle；配 `clickTriggerToHide` 也不行——
 * 它注册的是 mousedown 关闭，随后同一次交互的 click 又立刻 `show()` 回来，
 * 表现为「点了没反应」（实测确认）。
 *
 * 因此管理端统一走**受控模式**：`trigger="custom"` + `visible` +
 * 自己在 onClick 里 toggle。custom 分支不注册任何自动开合逻辑，
 * 完全由调用方掌控，是唯一能实现「点一下开、再点一下关」的写法。
 */
export interface DropdownMenuProps {
  menu: DropDownMenuItem[]
  children: React.ReactNode
  position?: 'bottomLeft' | 'bottomRight' | 'topLeft' | 'topRight'
  /** 固定用 custom：开合由 visible / onVisibleChange 控制 */
  trigger?: 'custom'
  visible?: boolean
  /** 浮层要求关闭时回调（点外部、按 Esc、选中菜单项） */
  onVisibleChange?: (visible: boolean) => void
  /**
   * Esc 键回调。
   *
   * **必须用它而不是自己监听 document 的 keydown**：
   * Semi 在触发元素上处理 Esc 时会 `stopPropagation()`，
   * 事件冒泡不到 document，自建的监听永远收不到。
   * 且 `trigger="custom"` 下 Semi 自己不 hide，只调这个回调，
   * 所以它是 custom 模式下关闭 Esc 的唯一正确入口。
   */
  onEscKeyDown?: (e: React.KeyboardEvent) => void
  className?: string | undefined
}

export const Dropdown = RawDropdown as unknown as React.ComponentType<DropdownMenuProps>

export {
  Banner,
  Button,
  Checkbox,
  ConfigProvider,
  Divider,
  Empty,
  IconBellStroked,
  IconComponentStroked,
  IconCreditCardStroked,
  IconKeyStroked,
  IconPlusStroked,
  IconSearchStroked,
  IconSettingStroked,
  IconUserStroked,
  Input,
  Layout,
  Modal,
  Nav,
  Popconfirm,
  Skeleton,
  Spin,
  Switch,
  Table,
  Tabs,
  Tag,
  Toast,
  Tooltip,
  Typography,
}
