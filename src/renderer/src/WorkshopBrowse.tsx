import { ArrowUpRight, ChevronLeft, ChevronRight, Image as ImageIcon, Network } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  workshopBuilds, workshopCategories, type DownloadEntry, type WorkshopBrowseOptions,
  type WorkshopBrowsePage, type WorkshopPreview, type WorkshopRequirement, type WorkshopRequirements, type WorkshopState
} from '../../shared/mod-download'
import './workshop-required.css'

export type Filters = Pick<WorkshopBrowseOptions, 'build' | 'category' | 'sort'>
export const defaultFilters: Filters = { build: '', category: '', sort: 'trend' }

export function WorkshopFilters({ filters, disabled, change }: {
  filters: Filters; disabled: boolean; change: (value: Filters) => void
}) {
  return <div className="dl-workshop-filters" data-download="workshop-filters">
    <label>版本
      <select aria-label="工坊版本" disabled={disabled} value={filters.build}
        onChange={e => change({ ...filters, build: e.target.value as Filters['build'] })}>
        <option value="">全部版本</option>
        {workshopBuilds.map(build => <option key={build}>{build}</option>)}
      </select>
    </label>
    <label>分类
      <select aria-label="工坊分类" disabled={disabled} value={filters.category}
        onChange={e => change({ ...filters, category: e.target.value as Filters['category'] })}>
        <option value="">全部分类</option>
        {Object.entries(workshopCategories).map(([key, name]) => <option key={key} value={key}>{name} · {key}</option>)}
      </select>
    </label>
    <label>排序
      <select aria-label="工坊排序" disabled={disabled} value={filters.sort}
        onChange={e => change({ ...filters, sort: e.target.value as Filters['sort'] })}>
        <option value="trend">近 7 天热门</option>
        <option value="lastupdated">最近更新</option>
        <option value="mostrecent">最新发布</option>
        <option value="totaluniquesubscribers">订阅最多</option>
      </select>
    </label>
    <button className="la-link" type="button" disabled={disabled || (!filters.build && !filters.category && filters.sort === 'trend')}
      onClick={() => change(defaultFilters)}>重置</button>
  </div>
}

export function WorkshopPagination({ page, disabled, browse, open }: {
  page: Omit<WorkshopBrowsePage, 'items'>; disabled: boolean; browse: (page: number) => void; open: () => void
}) {
  return <section className="dl-workshop-nav" data-download="workshop-page">
    <div className="la-split">
      <div className="dl-actions">
        {page.total != null && <b>工坊 · {page.total.toLocaleString('zh-CN')} 项</b>}
        {page.warning && <button className="la-filter" disabled={disabled} onClick={() => browse(page.page)}>重试</button>}
        {(page.page > 1 || !!page.pages && page.pages > 1) && <>
          <button className="la-filter" aria-label="上一页" data-download="workshop-prev" disabled={disabled || page.page <= 1}
            onClick={() => browse(page.page - 1)}><ChevronLeft /></button>
          <span>第 {page.page} {page.pages ? '/ ' + page.pages : ''} 页</span>
          <button className="la-filter" aria-label="下一页" data-download="workshop-next" disabled={disabled || !page.pages || page.page >= page.pages}
            onClick={() => browse(page.page + 1)}><ChevronRight /></button>
        </>}
      </div>
      <button className="la-link" disabled={disabled} title={page.official.page} data-download="workshop-official"
        onClick={open}>在 Steam 查看此页 <ArrowUpRight /></button>
    </div>
    {page.warning && <p className="caution" role="status">{page.warning}</p>}
  </section>
}

export function WorkshopCover({ entry }: { entry: DownloadEntry }) {
  const [src, setSrc] = useState<string | null>(null)
  const cover = useRef<HTMLElement>(null)
  const available = entry.workshopPreview?.cover
  useEffect(() => {
    const node = cover.current
    if (!node || !available) return
    let active = true
    const observer = new IntersectionObserver(events => {
      if (!events.some(event => event.isIntersecting)) return
      observer.disconnect()
      void window.vault.downloads.workshopCover(entry.id).then(value => {
        if (active && value) setSrc(value)
      }).catch(() => undefined)
    }, { rootMargin: '120px' })
    observer.observe(node)
    return () => { active = false; observer.disconnect() }
  }, [entry.id, available])
  return <figure className="dl-workshop-cover" ref={cover} aria-hidden="true">
    {src ? <img alt="" src={src} onError={() => setSrc(null)} /> : <ImageIcon />}
  </figure>
}

function Preview({ preview }: { preview: WorkshopPreview }) {
  const meta = [
    preview.author && '作者 ' + preview.author,
    preview.subscribers != null && preview.subscribers.toLocaleString('zh-CN') + ' 人订阅',
    preview.updated && new Date(preview.updated * 1000).toLocaleDateString('zh-CN') + ' 更新'
  ].filter(Boolean)
  return <>
    {!!meta.length && <small>{meta.join(' · ')}</small>}
    {!!preview.tags.length && <div className="dl-workshop-tags" title={preview.tags.join(' · ')}>
      {preview.tags.slice(0, 5).map(tag => <span key={tag}>{tag}</span>)}
      {preview.tags.length > 5 && <span>+{preview.tags.length - 5}</span>}
    </div>}
    {preview.summary && (preview.summary.length < 130 ? <p>{preview.summary}</p> :
      <details className="dl-workshop-summary"><summary>查看说明 · {preview.summary.slice(0, 70)}…</summary>
        <p>{preview.summary}{preview.summary.length === 900 && '…'}</p></details>)}
  </>
}

type Step = { entry: DownloadEntry; required: WorkshopRequirements }
const states: Record<WorkshopState, string> = {
  installed: '本机已安装', 'needs-update': '已安装 · 待更新', 'details-only': '仅有详情',
  'not-found': '本机未找到', unknown: '安装未知'
}

export function WorkshopDescription({ entry, disabled }: { entry: DownloadEntry; disabled: boolean }) {
  const [trail, setTrail] = useState<Step[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const panel = useRef<HTMLElement>(null)
  const current = trail.at(-1)
  const focus = current?.entry ?? entry
  const busy = disabled || loading
  const visited = (id: string) => trail.some(step => step.entry.workshopId === id)

  useEffect(() => {
    panel.current?.scrollIntoView({ block: 'nearest' })
  }, [current])

  // Each click follows at most one edge. Some real projects explicitly require one another.
  async function load(child?: WorkshopRequirement) {
    if (busy || child && visited(child.workshopId)) return
    setError('')
    setLoading(true)
    try {
      let next = focus
      if (child) {
        const [detail] = await window.vault.downloads.search('Steam', child.workshopId)
        if (!detail?.workshopVerified || detail.workshopId !== child.workshopId) {
          setError('无法核对该前置项目的公开详情，请重试或在 Steam 原页确认。')
          return
        }
        next = detail
      } else if (trail.length > 1) {
        // Refresh just the displayed child. Its public title and description
        // are already verified, and navigation already did a local lookup.
        const local = await window.vault.downloads.workshopRefresh(focus.id).catch(() => null)
        const state = local?.id === focus.id && local.workshopId === focus.workshopId ? local.workshopState : undefined
        next = { ...focus, workshopState: state ?? 'unknown' }
      }
      const required = await window.vault.downloads.workshopRequired(next.id)
      const parents = child ? trail : trail.slice(0, -1)
      // Returning to an earlier list should show the newly observed state
      // without querying the parent or its other children again.
      const updated = parents.map(step => ({ ...step, required: {
        ...step.required,
        items: step.required.items.map(item => item.workshopId === next.workshopId
          ? { ...item, state: next.workshopState ?? 'unknown' } : item)
      } }))
      setTrail([...updated, { entry: next, required }])
    } catch {
      setError('无法读取项目，请重试。若结果已失效，请重新检索。')
    } finally { setLoading(false) }
  }
  function back() {
    setError('')
    setTrail(trail.slice(0, -1))
  }
  async function open() {
    setError('')
    try { await window.vault.downloads.open(focus.id) }
    catch { setError('未能打开 Steam 原页，请重新检索后再试。') }
  }
  return <>
    {entry.workshopPreview && <Preview preview={entry.workshopPreview} />}
    <div className="dl-req" aria-busy={loading}>
      {!current ? <button className="la-link" disabled={busy} data-download="workshop-required"
        onClick={() => void load()}><Network />在线查看工坊前置</button> :
        <section ref={panel} className="dl-req-panel" data-download="required-panel" aria-label="工坊必需项目">
          <div className="dl-req-head">
            <strong>必需项目{current.required.items.length > 0 && ' · ' + current.required.items.length}</strong>
            <button className="la-link" disabled={busy} data-download="required-back" onClick={back}>
              {trail.length > 1 ? <><ChevronLeft />返回上级</> : '收起'}
            </button>
          </div>
          {trail.length > 1 && <div className="dl-req-current">
            <b>{focus.title}</b>
            <small>工坊号 {focus.workshopId} · {states[focus.workshopState ?? 'unknown']}</small>
            {focus.workshopPreview && <Preview preview={focus.workshopPreview} />}
          </div>}
          {current.required.items.map(item => {
            const cycle = visited(item.workshopId)
            return <button key={item.workshopId} className="dl-req-item" data-required-id={item.workshopId}
              disabled={busy || cycle} onClick={() => void load(item)}>
              <span>{item.title}<small>{item.workshopId} · {states[item.state]}{cycle && ' · 循环引用'}</small></span>
              {!cycle && <ChevronRight />}
            </button>
          })}
          {current.required.warning ? <small className="caution" role="status">{current.required.warning}</small> :
            <small>{current.required.items.length ? '仅显示 Steam 所列直接前置。' : 'Steam 未列出必需项目。'}MOD 内部依赖需另行核对。</small>}
          <div className="dl-req-controls">
            <button className="la-link" disabled={busy} data-download="required-retry" onClick={() => void load()}>
              {current.required.warning ? '重试' : '刷新'}
            </button>
            <button className="la-link" disabled={busy} data-download="required-open" onClick={() => void open()}>
              Steam 原页<ArrowUpRight />
            </button>
          </div>
        </section>}
      {loading && <small role="status">正在核对公开详情和本机安装…</small>}
      {error && <small className="caution" role="alert">{error}</small>}
    </div>
  </>
}
