/**
 * 面板的错误边界 —— **白屏的兜底**。
 *
 * 为什么必须有它：React 18 里，渲染期间抛出未捕获异常会**卸载整个根树**，页面直接变白。
 * 本项目全仓没有 ErrorBoundary（grep 过，0 命中），所以任何一个组件在 render 里炸一下，
 * 用户看到的就是「点一下胶囊就白屏」，而错误信息一个字也留不下。
 *
 * 这里不掩盖问题：出错时把错误原文与组件栈直接显示在面板位置，用户可以截图，
 * 我也可以据此定位。同时 `console.error` 留一份给 DevTools。
 */

import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  /** 面板名，用于显示「哪一块坏了」。 */
  name: string
  children: ReactNode
}

interface State {
  error: Error | null
  info: string
}

export class PanelBoundary extends Component<Props, State> {
  state: State = { error: null, info: '' }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 组件栈比错误信息更有用：能直接看出是哪个组件、哪一层。
    const stack = (info.componentStack ?? '').trim().split('\n').slice(0, 6).join(' | ')
    this.setState({ info: stack })
    console.error(`[contextview] ${this.props.name} 渲染失败：`, error, info.componentStack)
  }

  render(): ReactNode {
    const { error, info } = this.state
    if (error === null) return this.props.children
    return (
      <div className="cv-crash" role="alert">
        <div className="cv-crash-head">{`${this.props.name}渲染失败（其余界面不受影响）`}</div>
        <div className="cv-crash-msg">{`${error.name}: ${error.message}`}</div>
        {info !== '' ? <div className="cv-crash-stack">{info}</div> : null}
        <div className="cv-crash-hint">把这段文字截图发我即可定位。面板已降级，不会白屏。</div>
      </div>
    )
  }
}
