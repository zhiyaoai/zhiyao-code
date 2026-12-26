/**
 * 内置浏览器工具定义（20 个）。
 *
 * 设计原则（与 Trae 的 browser 工具集对齐，但按 IDE 场景裁剪）：
 * - **感知 + 动作闭环**：navigate 打开 → snapshot 看 → click/type 操作 → snapshot 验证
 * - **snapshot 是唯一的信息入口**：元素直接带 checked / disabled / value / rect，
 *   不需要 is_checked / is_enabled / get_input_value 这类单字段查询工具
 * - **错误即教学**：缺参或找不到元素时，提示里附当前可用编号，避免零信息增量的死循环
 *
 * 与 Trae 33 个的差异（有意为之）：
 * - 不做 plugin / lock / unlock / waiting_for_user_interaction（Zhiyao Code 无对应基础设施）
 * - 不做 is_checked / is_enabled / is_visible / get_bounding_box / get_input_value
 *   （snapshot 已包含这些信息，独立工具只会增加往返）
 * - 不做 drag / search / highlight（低频或纯视觉）
 */

import type { ToolEntry } from '../types.js'

/** 所有浏览器工具共用的 target 参数说明 */
const TARGET_DESC =
  '目标浏览器标签。可传标签 id，或页面 URL 的关键词（如 localhost:5173）。不传则操作当前活动的浏览器标签。'

export const browserTools: ToolEntry[] = [
  // ==================== 导航 ====================
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 30_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_navigate',
        description:
          '在内置浏览器中打开网址，返回首屏可交互元素清单（带 [编号]）。导航后会等待页面就绪并直接给出元素清单，因此通常不需要再调 browser_snapshot。用于验证本地 dev server 页面、查看线上文档、复现前端 bug。target 不传则用当前活动的浏览器标签。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '完整网址，如 http://localhost:5173 或 https://example.com' },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['url'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_navigate_back',
        description: '浏览器后退一页。等价于点浏览器的返回按钮。',
        parameters: {
          type: 'object',
          properties: { target: { type: 'string', description: TARGET_DESC } },
        },
      },
    },
  },

  // ==================== 感知 ====================
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_snapshot',
        description:
          '获取页面的可交互元素清单（带 [编号]），是操作页面的唯一信息入口。默认只返回视口内的元素（最多 60 个）；需要看整页时传 all=true（最多 250 个）。每个元素直接包含文字、占位符、当前值、是否勾选、是否禁用、位置尺寸——不要再用单独的工具查这些字段。编号按全页 DOM 顺序分配，滚动后编号不变。',
        parameters: {
          type: 'object',
          properties: {
            all: { type: 'boolean', description: '是否返回全页元素（默认只看视口内）' },
            target: { type: 'string', description: TARGET_DESC },
          },
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_read_page',
        description:
          '读取页面正文（innerText）与控制台输出（含报错）。用于「AI 改完代码 → 看页面是否正常」的验证，或排查前端运行时报错。只需要元素清单时用 browser_snapshot；需要知道页面说了什么、控制台报了什么错时用这个。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: TARGET_DESC },
          },
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_console_messages',
        description:
          '读取浏览器控制台消息（log / warning / error）。只关心报错时优先用 browser_read_page（它已包含错误摘要）；需要完整日志、或排查某条特定警告时用这个。',
        parameters: {
          type: 'object',
          properties: {
            level: {
              type: 'string',
              description: '过滤级别：all（默认）/ error / warning',
              enum: ['all', 'error', 'warning'],
            },
            target: { type: 'string', description: TARGET_DESC },
          },
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_network_requests',
        description:
          '列出页面发起的网络请求（方法、URL、状态码）。用于排查「接口 404/500」「资源加载失败」「请求发到了错误地址」这类问题。',
        parameters: {
          type: 'object',
          properties: {
            failedOnly: { type: 'boolean', description: '只看失败请求（状态码 >= 400 或网络错误）' },
            target: { type: 'string', description: TARGET_DESC },
          },
        },
      },
    },
  },

  // ==================== 动作 ====================
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 20_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_click',
        description:
          '点击页面上指定编号的元素。index 取最近一次 browser_snapshot / browser_navigate 返回的 [编号]。点击会自动把元素滚入视口并聚焦，点击后建议用 browser_snapshot 确认页面变化。',
        parameters: {
          type: 'object',
          properties: {
            index: { type: 'number', description: '元素编号，来自最近的 snapshot 或 navigate 结果' },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['index'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 20_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_type',
        description:
          '向指定编号的输入框/文本域输入文本。默认会先清空原有内容（clear 传 false 则追加）。submit=true 时输入后回车提交。用于填写搜索框、表单、登录框等。',
        parameters: {
          type: 'object',
          properties: {
            index: { type: 'number', description: '元素编号，来自最近的 snapshot 或 navigate 结果' },
            text: { type: 'string', description: '要输入的文本' },
            clear: { type: 'boolean', description: '是否先清空原有内容，默认 true' },
            submit: { type: 'boolean', description: '输入后是否回车提交，默认 false' },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['index', 'text'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 25_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_fill_form',
        description:
          '一次填写多个表单字段，比逐个 browser_type 快得多。传 fields 数组，每项 { index, value }。用于登录、注册、筛选条件这类多字段场景。',
        parameters: {
          type: 'object',
          properties: {
            fields: {
              type: 'array',
              description: '要填写的字段列表',
              items: {
                type: 'object',
                properties: {
                  index: { type: 'number', description: '元素编号' },
                  value: { type: 'string', description: '要填入的值' },
                },
                required: ['index', 'value'],
              },
            },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['fields'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_select_option',
        description:
          '在下拉框（<select>）中选择一个或多个选项。values 传选项的 value 属性值或显示文字。若不确定有哪些选项，先 browser_snapshot 看该元素，或直接传显示文字。',
        parameters: {
          type: 'object',
          properties: {
            index: { type: 'number', description: '下拉框元素编号' },
            values: {
              type: 'array',
              items: { type: 'string' },
              description: '要选中的选项值或显示文字',
            },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['index', 'values'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_hover',
        description:
          '鼠标悬停在指定元素上。用于触发 hover 才出现的菜单、提示框、下拉。悬停后需要 browser_snapshot 才能看到新出现的元素。',
        parameters: {
          type: 'object',
          properties: {
            index: { type: 'number', description: '元素编号' },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['index'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_scroll',
        description:
          '滚动页面。滚动后需要 browser_snapshot 才能看到新进入视口的元素（编号不变，之前记住的编号仍有效）。',
        parameters: {
          type: 'object',
          properties: {
            direction: {
              type: 'string',
              enum: ['up', 'down', 'left', 'right'],
              description: '滚动方向，默认 down',
            },
            amount: { type: 'number', description: '滚动像素数，默认 600' },
            target: { type: 'string', description: TARGET_DESC },
          },
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 35_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_press_key',
        description:
          '向当前焦点元素发送按键。用于 Tab 切换焦点、Enter 提交、Escape 关闭弹窗、方向键选择等。key 用标准键名，如 Enter / Escape / Tab / ArrowDown。',
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string', description: '按键名，如 Enter / Escape / Tab / ArrowDown' },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['key'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 40_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_wait_for',
        description:
          '等待页面出现指定文本或元素，或等待页面加载完成。用于点击后等待跳转/异步加载完成。不要用它做无意义的固定等待——只在确实需要等某个条件时用。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '等待这段文本出现在页面上' },
            selector: { type: 'string', description: '等待这个 CSS 选择器对应的元素出现' },
            timeout: { type: 'number', description: '超时毫秒，默认 8000，最大 30000' },
            target: { type: 'string', description: TARGET_DESC },
          },
        },
      },
    },
  },

  // ==================== 精控 ====================
  {
    meta: { risk: 'safe', parallelizable: true, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_evaluate',
        description:
          '在页面中执行一段只读 JavaScript 并返回结果。用于精确提取页面数据（如某个元素的文本、页面里嵌入的 JSON 配置、计算后的样式值）。**只读**：不要用它点击、提交、改 DOM 或发请求——那些用 browser_click / browser_type / browser_fill_form。',
        parameters: {
          type: 'object',
          properties: {
            script: {
              type: 'string',
              description:
                'JS 代码，必须用 return 返回结果，如 return document.title 或 return { count: document.querySelectorAll("li").length }',
            },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['script'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_get_attribute',
        description:
          '读取指定元素的某个 HTML 属性（如 href / src / data-id / class）。snapshot 已包含常用字段，只在需要额外属性时用这个。',
        parameters: {
          type: 'object',
          properties: {
            index: { type: 'number', description: '元素编号' },
            name: { type: 'string', description: '属性名，如 href / src / data-id' },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['index', 'name'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_handle_dialog',
        description:
          '处理浏览器原生弹窗（alert / confirm / prompt）。必须在触发弹窗的点击**之前**调用，声明接受还是拒绝。不调用的话原生弹窗会阻塞页面。',
        parameters: {
          type: 'object',
          properties: {
            accept: { type: 'boolean', description: 'true=确定，false=取消' },
            promptText: { type: 'string', description: 'prompt 弹窗要输入的文本' },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['accept'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: false, timeoutMs: 20_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_upload_file',
        description:
          '为页面的文件上传输入框选择本地文件。index 是 <input type="file"> 元素的编号，path 是本地文件的绝对路径。',
        parameters: {
          type: 'object',
          properties: {
            index: { type: 'number', description: '文件输入元素编号' },
            path: { type: 'string', description: '本地文件绝对路径' },
            target: { type: 'string', description: TARGET_DESC },
          },
          required: ['index', 'path'],
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true, timeoutMs: 20_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_take_screenshot',
        description:
          '截取当前页面截图并作为图片返回。只在元素清单不足以判断时用（如需要看布局、颜色、图片内容、图表）。常规验证优先用 browser_snapshot。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: TARGET_DESC },
          },
        },
      },
    },
  },
  {
    meta: { risk: 'safe', parallelizable: true, timeoutMs: 15_000 },
    definition: {
      type: 'function',
      function: {
        name: 'browser_tabs',
        description:
          '管理内置浏览器的标签页：list 列出所有标签、new 新建标签、close 关闭标签、select 切换标签。只在需要多页面并行（如对比两个页面）时用。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'new', 'close', 'select'],
              description: '操作类型',
            },
            url: { type: 'string', description: 'action=new 时要打开的地址' },
            tabId: { type: 'string', description: 'action=close/select 时的目标标签 id' },
          },
          required: ['action'],
        },
      },
    },
  },
]

/** 浏览器工具名清单（供桌面端白名单使用） */
export const BROWSER_TOOL_NAMES = browserTools.map((t) => t.definition.function.name)
