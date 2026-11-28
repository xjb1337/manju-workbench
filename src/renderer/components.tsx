import { Component, useEffect, useId, useRef, useState, type DragEvent, type ErrorInfo, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Check, CircleDashed, Clock, Copy, FilmStrip, Image as ImageIcon, MusicNote, Pause, Play, Plus, Trash, UploadSimple, WarningCircle } from '@phosphor-icons/react'
import type { OpenProject } from '../shared/api'
import { frameSpec, shotMethod, type Ratio } from '../shared/creative'
import { activeVersion, shotVisual, timecode, type Episode, type MediaKind, type Shot, type Track, type Version } from '../shared/model'

export const kindLabel: Record<MediaKind, string> = { image: '参考图', video: '视频', audio: '配音' }
const kindIcon = { image: ImageIcon, video: FilmStrip, audio: MusicNote }
export const sequence = (index: number) => String(index + 1).padStart(2, '0')
export const mediaUrl = (opened: OpenProject, version: Version) => `manju-media://project/${opened.mediaKey}/${version.id}`

export function Badge({ value }: { value: string }) {
  const color = { 待制作: 'idle', 待审核: 'review', 已通过: 'approved', 需更新: 'review', 配音待复核: 'review', 冲突: 'review', 已保存: 'approved',
    来自规划: 'fiction', 未保存: 'idle', '局域网明文 HTTP': 'review' }[value] ?? 'fiction'
  return <span className={`badge ${color}`}>{value}</span>
}

export function MediaRow({ track, kind, opened, busy, importId, keepId, onImport, onActivate, onKeep, onRemove, onDropFile }: {
  track: Track; kind: MediaKind; opened?: OpenProject; busy: boolean; onImport: () => void
  importId?: string; keepId?: string
  onActivate: (id: string) => void; onKeep: (id: string) => void
  onRemove?: (id: string) => void; onDropFile?: (file: File) => void
}) {
  const Icon = kindIcon[kind]
  const active = activeVersion(track)
  const audio = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  useEffect(() => {
    const element = audio.current
    setPlaying(false)
    return () => { element?.pause() }
  }, [active?.id, opened?.mediaKey, kind])
  useEffect(() => {
    if (busy) {
      audio.current?.pause()
      setDragActive(false)
    }
  }, [busy])
  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files')
  return <div className={dragActive ? 'media-version drop-active' : 'media-version'}
    onDragOver={event => {
      if (busy || !onDropFile || !hasFiles(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      if (!dragActive) setDragActive(true)
    }}
    onDragLeave={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragActive(false)
    }}
    onDrop={event => {
      if (!onDropFile) return
      event.preventDefault()
      setDragActive(false)
      if (busy) return
      const file = event.dataTransfer.files?.[0]
      if (file) onDropFile(file)
    }}><div className="media-row">
    <div className="asset-type"><span className="asset-icon"><Icon size={16} /></span><strong>{kindLabel[kind]}</strong></div>
    {active && <select aria-label={`${kindLabel[kind]}活动版本`} title={active.name} value={active.id} disabled={busy}
      onChange={event => onActivate(event.target.value)}>
      {track.versions.map((version, index) => <option key={version.id} value={version.id}>V{index + 1} · {version.name}{version.needsUpdate ? ' · 需更新' : ''}</option>)}
    </select>}
    {kind === 'audio' && active && opened && <>
      <audio key={active.id} ref={audio} src={mediaUrl(opened, active)} preload="none"
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)} onError={() => setPlaying(false)} />
      <button type="button" className="small icon subtle media-play"
        title={playing ? '暂停试听' : '试听配音'} aria-label={playing ? '暂停试听配音' : '试听配音'}
        aria-pressed={playing} disabled={busy} onClick={() => {
          const element = audio.current
          if (!element) return
          if (element.paused) void element.play().catch(() => setPlaying(false))
          else element.pause()
        }}>{playing ? <Pause size={14} weight="fill" /> : <Play size={14} weight="fill" />}</button>
    </>}
    {active && onRemove && <button type="button" className="small icon subtle danger media-remove"
      title={`删除${kindLabel[kind]}当前版本`} aria-label={`删除${kindLabel[kind]}当前版本`}
      disabled={busy} onClick={() => onRemove(active.id)}><Trash size={14} /></button>}
    <button type="button" id={importId} className="small subtle import" aria-label={`导入${kindLabel[kind]}`} disabled={busy} onClick={onImport}>
      <UploadSimple size={15} /> 导入
    </button>
  </div>{active?.needsUpdate && <div className="media-review">
    <Badge value={kind === 'audio' ? '配音待复核' : '需更新'} />
    <button type="button" id={keepId} className="small subtle" aria-label={`保留此版本 · ${kindLabel[kind]}`} disabled={busy}
      onClick={() => onKeep(active.id)}>保留此版本</button>
  </div>}</div>
}

const clipStatusMeta: Record<Shot['status'], { className: 'approved' | 'review' | 'idle'; label: string }> = {
  已通过: { className: 'approved', label: '已通过' },
  待审核: { className: 'review', label: '待审核' },
  待制作: { className: 'idle', label: '待制作' },
}

export function Timeline({ opened, episode, shotId, busy, onSelect, onAdd, onMove, onDuplicate }: {
  opened: OpenProject; episode: Episode; shotId?: string; busy: boolean
  onSelect: (id: string) => void; onAdd: () => void; onMove: (direction: -1 | 1) => void; onDuplicate: () => void
}) {
  const index = episode.shots.findIndex(shot => shot.id === shotId)
  let start = 0
  const spec = frameSpec(opened.project)
  return <section className="timeline" aria-label="镜头时间线" data-ratio={spec.ratio}>
    <div className="section-head">
      <div className="section-label"><FilmStrip size={18} /><h3>镜头时间线</h3><span className="counter">{episode.shots.length}</span></div>
      <div className="actions">
        <button className="icon small subtle" title="前移镜头" aria-label="前移镜头" onClick={() => onMove(-1)} disabled={busy || index <= 0}><ArrowUp size={16} /></button>
        <button className="icon small subtle" title="后移镜头" aria-label="后移镜头" onClick={() => onMove(1)} disabled={busy || index < 0 || index === episode.shots.length - 1}><ArrowDown size={16} /></button>
        <button className="icon small subtle" title="复制镜头" aria-label="复制镜头" onClick={onDuplicate} disabled={busy || index < 0}><Copy size={16} /></button>
        <button className="small" onClick={onAdd} disabled={busy}><Plus size={16} /> 新建镜头</button>
      </div>
    </div>
    {!!episode.shots.length && <div className="filmstrip">
      {episode.shots.map((shot, position) => {
        const method = shotMethod(opened.project, shot)
        const visual = shotVisual(shot, method)
        const status = clipStatusMeta[shot.status]
        const from = start
        start += shot.frames
        return <button key={shot.id} className="clip" disabled={busy} aria-pressed={shot.id === shotId} onClick={() => onSelect(shot.id)}
          aria-label={`镜头 ${sequence(position)} ${shot.title}`} aria-description={shot.status}>
          <div className="clip-ruler">{timecode(from, true)}</div>
          <div className="clip-image" style={{ aspectRatio: `${spec.width} / ${spec.height}` }}>
            {visual?.kind === 'image' ? <img src={mediaUrl(opened, visual.version)} alt="" loading="lazy" decoding="async" /> : visual
              ? <video src={mediaUrl(opened, visual.version)} preload="none" muted aria-hidden="true" />
              : <FilmStrip size={26} />}<b>{sequence(position)}</b></div>
          <div className="clip-meta"><strong>{shot.title}</strong><span>{timecode(shot.frames, true)}</span></div>
          <div className={`clip-state ${status.className}`} data-status={status.className} title={shot.status}>
            {status.className === 'approved'
              ? <Check size={11} weight="bold" aria-hidden="true" />
              : status.className === 'review'
                ? <Clock size={11} weight="bold" aria-hidden="true" />
                : <CircleDashed size={11} aria-hidden="true" />}
            <span>{status.label}</span>
          </div>
        </button>
      })}
    </div>}
  </section>
}

export function PreviewPlayer({ source, ratio, onError }: { source: string; ratio: Ratio; onError: () => void }) {
  const frame = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const [position, setPosition] = useState(0)
  const [duration, setDuration] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === frame.current)
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space' && event.key !== ' ') return
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest('button, input, select, textarea, a, [contenteditable="true"]')) return
      const element = video.current
      if (!element || !Number.isFinite(element.duration) || element.duration <= 0) return
      event.preventDefault()
      if (element.paused) void element.play().catch(onError)
      else element.pause()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onError])

  const formatTime = (seconds: number) => timecode(Math.floor(seconds * 30))
  return <div className="preview-frame" ref={frame}>
    <video className="episode-player" data-ratio={ratio} src={source} ref={video} autoPlay onError={onError}
      onLoadedMetadata={event => {
        const length = event.currentTarget.duration
        if (Number.isFinite(length)) setDuration(length)
      }}
      onTimeUpdate={event => setPosition(event.currentTarget.currentTime)}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
    <div className="preview-controls" role="group" aria-label="预览播放控制">
      <input type="range" aria-label="播放进度" aria-valuetext={formatTime(position)}
        min={0} max={duration} step="any" value={Math.min(position, duration)} disabled={!duration}
        onChange={event => {
          if (video.current) video.current.currentTime = event.currentTarget.valueAsNumber
          setPosition(event.currentTarget.valueAsNumber)
        }} />
      <div className="preview-buttons">
        <button className="small" disabled={!duration} onClick={() => {
          const element = video.current
          if (!element) return
          if (element.paused) void element.play().catch(onError)
          else element.pause()
        }}>{playing ? '暂停' : '播放'}</button>
        <span className="preview-time">{formatTime(position)} / {formatTime(duration)}</span>
        <button className="small" disabled={!duration} onClick={() => {
          if (video.current) video.current.muted = !muted
          setMuted(!muted)
        }}>{muted ? '取消静音' : '静音'}</button>
        <button className="small" disabled={!duration || !document.fullscreenEnabled} onClick={() => {
          const action = fullscreen ? document.exitFullscreen() : frame.current?.requestFullscreen()
          void action?.catch(() => {})
        }}>{fullscreen ? '退出全屏' : '全屏'}</button>
      </div>
    </div>
  </div>
}

export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (!element.open) element.showModal()
    return () => {
      if (element.open) element.close()
    }
  }, [])
  return <dialog ref={dialog} aria-labelledby={titleId} onCancel={event => { event.preventDefault(); onClose() }}>
    <h2 id={titleId}>{title}</h2>{children}
  </dialog>
}

type ErrorBoundaryProps = { children: ReactNode; onReset?: () => void }
type ErrorBoundaryState = { error: Error | null }

/** Catches uncaught renderer errors and renders a recoverable fallback surface. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Renderer ErrorBoundary caught an error:', error, info)
  }

  render() {
    if (!this.state.error) return this.props.children
    return <main className="error-boundary" role="alert">
      <div className="welcome-card error-boundary-card">
        <div className="welcome-mark"><WarningCircle size={34} /></div>
        <h1>界面遇到意外错误</h1>
        <p className="error-boundary-message">{this.state.error.message || '渲染过程中发生未知异常'}</p>
        <div className="dialog-actions">
          <button type="button" onClick={() => {
            this.setState({ error: null })
            this.props.onReset?.()
          }}>尝试恢复</button>
          <button type="button" className="primary" onClick={() => window.location.reload()}>刷新界面</button>
        </div>
      </div>
    </main>
  }
}

export function NameModal({ title, initial = '', confirm, busy, error, onClose, onSubmit }: {
  title: string; initial?: string; confirm: string; busy: boolean; error?: string; onClose: () => void; onSubmit: (name: string) => void
}) {
  const [name, setName] = useState(initial)
  return <Modal title={title} onClose={onClose}>
    <form onSubmit={event => { event.preventDefault(); onSubmit(name) }}>
      <fieldset disabled={busy}>
        <label className="field">名称<input autoFocus required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label>
        {error && <p className="inline-error" role="alert">{error}</p>}
        <div className="dialog-actions"><button type="button" onClick={onClose}>取消</button>
          <button type="submit" className="primary" disabled={!name.trim()}>{confirm}</button></div>
      </fieldset>
    </form>
  </Modal>
}

export function TextEditor({ title, name, script, field, busy, onSave, onRemove, onDirty, onCopyDraft, extraActions }: {
  title: string; name: string; script: string; field: string; busy: boolean
  onSave: (title: string, text: string, onConflict: () => void) => void; onRemove?: () => void; onDirty: (value: boolean) => void
  onCopyDraft?: (text: string) => void
  extraActions?: (draft: { name: string; script: string }, applyScript: (next: string) => void) => ReactNode
}) {
  const [draft, setDraft] = useState({ name, script })
  const [conflict, setConflict] = useState(false)
  useEffect(() => { setDraft({ name, script }) }, [name, script])
  const dirty = name !== draft.name || script !== draft.script
  useEffect(() => { onDirty(dirty); return () => onDirty(false) }, [dirty, onDirty])
  return <form className="text-editor" onSubmit={event => {
    event.preventDefault()
    onSave(draft.name, draft.script, () => setConflict(true))
  }}>
    <fieldset disabled={busy}>
      <div className="section-head"><h2>{title}</h2><div className="actions">
        {extraActions?.(draft, next => setDraft(current => ({ ...current, script: next })))}
        {conflict && dirty && onCopyDraft && <button type="button" className="small" onClick={() => onCopyDraft(draft.script)}>复制草稿</button>}
        {onRemove && <button type="button" className="icon subtle danger" title="删除" aria-label="删除" onClick={onRemove}><Trash size={17} /></button>}
        <button type="submit" className="primary small" disabled={!dirty || !draft.name.trim()}><Check size={17} /> 保存</button>
      </div></div>
      <label className="field">名称<input value={draft.name} required maxLength={100}
        onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
      <label className="field">{field}<textarea id={field === '剧本' ? 'script-text' : undefined} rows={field === '剧本' ? 13 : 6} maxLength={30000} value={draft.script}
        onChange={event => setDraft({ ...draft, script: event.target.value })} /></label>
    </fieldset>
  </form>
}
