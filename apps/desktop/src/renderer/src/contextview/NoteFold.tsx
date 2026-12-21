/**
 * 「说明」折叠块（2026-12-17）。
 *
 * 为什么有它：各卡片底部那一大段口径说明（耗时卡 6 行、事件卡 3 行、文件卡 4 行…）默认全摊在
 * 屏幕上，一屏好几段散文，用户看的是数字不是说明。改成默认收起、点「说明 ▾」展开。
 *
 * 用原生 `<details>/<summary>`：自带键盘操作与 aria 语义（不用自己管 state），
 * 也不需要给每个卡片各写一套展开逻辑。图标在 notefold.css 里用 ::before 画一个向下的小三角，
 * 展开时旋转 180°。
 */
import { type ReactElement, type ReactNode } from 'react'
import './notefold.css'

export interface NoteFoldProps {
  /** 折叠时显示的小标签，默认「说明」。 */
  label?: string
  /** 悬停提示（标题）。 */
  title?: string
  children: ReactNode
}

export function NoteFold(props: NoteFoldProps): ReactElement {
  return (
    <details className="cv-fold" title={props.title}>
      <summary className="cv-fold-sum">{props.label ?? '说明'}</summary>
      <div className="cv-fold-body">{props.children}</div>
    </details>
  )
}
