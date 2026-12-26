/**
 * Console 落地页（公开区）。
 *
 * C 端产品入口：注册即可使用，按积分消费，无需团队协作配置。
 */

import { Button } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './LandingPage.module.css'

interface LandingPageProps {
  onLogin: () => void
  onRegister: () => void
}

const FEATURES = [
  {
    icon: '◈',
    title: '全栈 AI 编程搭档',
    desc: 'ReAct 循环 + 30+ 工具，从读代码到改代码到跑测试，一次任务完成交付。',
  },
  {
    icon: '⌂',
    title: '代码不出内网',
    desc: '支持私有化部署，模型可走自有 Key，源码与对话不离开你的环境。',
  },
  {
    icon: '⌘',
    title: '多模型自由切换',
    desc: 'DeepSeek / Claude / GPT 随时切换，按任务挑最合适的模型与成本。',
  },
  {
    icon: '▤',
    title: '成本完全可控',
    desc: '每次调用都有用量与成本归因，按模型查看真实开销。',
  },
]

export function LandingPage({ onLogin, onRegister }: LandingPageProps) {
  const token = useAuthStore((s) => s.token)

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.brand}>
          <div className={styles.logo}>Z</div>
          <span className={styles.brandName}>Zhiyao Code</span>
        </div>
        <div className={styles.headerActions}>
          {token ? null : (
            <>
              <Button theme="borderless" onClick={onLogin}>
                登录
              </Button>
              <Button theme="solid" type="primary" onClick={onRegister}>
                免费开始
              </Button>
            </>
          )}
        </div>
      </header>

      <main className={styles.hero}>
        <h1 className={styles.heroTitle}>
          让 AI 成为你的
          <span className={styles.accent}>编程搭档</span>
        </h1>
        <p className={styles.heroSub}>
          桌面端做深度开发，手机端随时审批，控制台里统一管理积分与用量。
          <br />
          注册即用，按需充值。
        </p>
        <div className={styles.heroActions}>
          <Button theme="solid" type="primary" size="large" onClick={onRegister}>
            免费开始使用
          </Button>
          <Button size="large" onClick={onLogin}>
            已有账号登录
          </Button>
        </div>
        <p className={styles.heroHint}>注册即赠 500 积分，无需信用卡</p>
      </main>

      <section className={styles.features}>
        {FEATURES.map((item) => (
          <div key={item.title} className={styles.featureCard}>
            <div className={styles.featureIcon}>{item.icon}</div>
            <h3 className={styles.featureTitle}>{item.title}</h3>
            <p className={styles.featureDesc}>{item.desc}</p>
          </div>
        ))}
      </section>

      <footer className={styles.footer}>
        Zhiyao Code · 通用 AI 编程工具 · 支持内网与公网双形态部署
      </footer>
    </div>
  )
}
