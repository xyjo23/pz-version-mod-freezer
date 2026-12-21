import { ArrowUpRight, ChevronLeft, ChevronRight, Image as ImageIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  workshopBuilds, workshopCategories, type DownloadEntry, type WorkshopBrowseOptions,
  type WorkshopBrowsePage, type WorkshopPreview
} from '../../shared/mod-download'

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

export function WorkshopDescription({ preview }: { preview: WorkshopPreview }) {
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
