import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, link, lstat, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { audibleMusic, shotMedia, shotVisual, folderNameSchema, totalFrames, visualMotion, type Episode, type Shot, type ShotMotion } from '../shared/model'
import { frameSpec, shotMethod, usesFinishedVideo, type FrameSpec } from '../shared/creative'
import type { Project } from '../shared/model'
import { ffmpegTools, mediaInput, probe, runTool } from './process'
import { checkedFile, fileFingerprint, type ProjectStore } from './storage'

const fps = 30
const sampleRate = 48_000
const samplesPerFrame = sampleRate / fps
const stereoSampleBytes = 4
const cjkUnit = 100
const asciiUnit = 55
const shotCacheVersion = 'shot-cache-v3'

function captionLines(value: string) {
  // Use visible equivalents for ASS and SRT delimiters. SRT readers differ in whether they decode entities.
  const punctuation: Record<string, string> = { '\\': '＼', '{': '｛', '}': '｝', '<': '＜', '>': '＞', '&': '＆' }
  return value.trim().replace(/[\\{}<>&]/g, char => punctuation[char])
    .replace(/[\x00-\x09\x0b\x0c\x0e-\x1f]/g, '').split(/\r\n|\r|\n/)
}

export function subtitleText(value: string) {
  return captionLines(value).join('\\N')
}

function assTime(frames: number) {
  const centiseconds = Math.floor(frames * 100 / fps)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${Math.floor(centiseconds / 360_000)}:${pad(Math.floor(centiseconds / 6000) % 60)}:${pad(Math.floor(centiseconds / 100) % 60)}.${pad(centiseconds % 100)}`
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function wrapLine(line: string, maxUnits: number) {
  const segments = Array.from(graphemes.segment(line), item => item.segment)
  if (!segments.length) return ['']
  const tokens: { text: string; width: number; isSpace: boolean }[] = []
  let asciiRun = ''
  let asciiWidth = 0
  const flushAscii = () => {
    if (!asciiRun) return
    tokens.push({ text: asciiRun, width: asciiWidth, isSpace: false })
    asciiRun = ''
    asciiWidth = 0
  }
  for (const segment of segments) {
    if (segment === ' ') {
      flushAscii()
      tokens.push({ text: segment, width: asciiUnit, isSpace: true })
    } else if (/^[\x21-\x7e]$/.test(segment)) {
      asciiRun += segment
      asciiWidth += asciiUnit
    } else {
      flushAscii()
      tokens.push({ text: segment, width: /^[\x20-\x7e]$/.test(segment) ? asciiUnit : cjkUnit, isSpace: false })
    }
  }
  flushAscii()

  const wrapped: string[] = []
  let current = ''
  let currentWidth = 0
  let justWrapped = false

  const pushCurrent = () => {
    const trimmed = current.replace(/ +$/, '')
    if (trimmed || !justWrapped) wrapped.push(trimmed)
    current = ''
    currentWidth = 0
    justWrapped = true
  }

  for (const token of tokens) {
    if (token.isSpace) {
      if (justWrapped && !current) continue
      if (currentWidth + token.width <= maxUnits) {
        current += token.text
        currentWidth += token.width
      } else {
        pushCurrent()
      }
      continue
    }
    justWrapped = false
    if (currentWidth + token.width <= maxUnits) {
      current += token.text
      currentWidth += token.width
      continue
    }
    if (current.trimEnd()) pushCurrent()
    else {
      current = ''
      currentWidth = 0
    }
    if (token.width <= maxUnits) {
      current = token.text
      currentWidth = token.width
      justWrapped = false
      continue
    }
    // Single ASCII/code token wider than a line: fall back to grapheme wrapping.
    for (const ch of token.text) {
      if (currentWidth + asciiUnit > maxUnits && current) {
        wrapped.push(current)
        current = ch
        currentWidth = asciiUnit
      } else {
        current += ch
        currentWidth += asciiUnit
      }
    }
    justWrapped = false
  }
  if (current || !wrapped.length) {
    const finalLine = justWrapped ? current.replace(/ +$/, '') : current
    if (finalLine || !wrapped.length) wrapped.push(finalLine)
  }
  return wrapped
}

export function subtitleCues(shot: Pick<Shot, 'frames' | 'dialogue'>, { width, subtitle }: FrameSpec) {
  const input = captionLines(shot.dialogue)
  if (!input.some(line => line.trim())) return []
  const maxColumns = Math.floor((width - subtitle.horizontal * 2) / (subtitle.size * 1.15))
  const maxUnits = Math.max(cjkUnit, maxColumns * cjkUnit)
  const lines = input.flatMap(line => wrapLine(line, maxUnits))
  const linesPerPage = 4
  const pages = Math.ceil(lines.length / linesPerPage)
  if (pages > shot.frames) throw new Error('镜头时长不足以显示全部字幕，请缩短台词或延长镜头')
  return Array.from({ length: pages }, (_, index) => ({
    start: Math.floor(index * shot.frames / pages),
    end: Math.floor((index + 1) * shot.frames / pages),
    lines: lines.slice(index * linesPerPage, (index + 1) * linesPerPage),
  }))
}

function srtTime(frames: number) {
  const ms = Math.floor(frames * 1000 / fps)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${String(ms % 1000).padStart(3, '0')}`
}

export function episodeSrt(episode: Pick<Episode, 'shots'>, spec: FrameSpec) {
  let offset = 0
  let index = 0
  const blocks: string[] = []
  for (const shot of episode.shots) {
    for (const { start, end, lines } of subtitleCues(shot, spec)) {
      blocks.push(`${++index}\n${srtTime(offset + start)} --> ${srtTime(offset + end)}\n${lines.map(line => line.trim() ? line : '\u00a0').join('\n')}\n`)
    }
    offset += shot.frames
  }
  return blocks.join('\n')
}

export function subtitles(shot: Shot, spec: FrameSpec) {
  const { width, height, subtitle } = spec
  const events = subtitleCues(shot, spec).map(({ start, end, lines }) =>
    `Dialogue: 0,${assTime(start)},${assTime(end)},Chinese,,0,0,0,,${lines.join('\\N')}`).join('\n')
  const font = process.platform === 'win32' ? 'Microsoft YaHei' : 'Noto Sans CJK SC'
  return `[Script Info]
ScriptType: v4.00+
WrapStyle: 2
PlayResX: ${width}
PlayResY: ${height}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Chinese,${font},${subtitle.size},&H00FFFFFF,&H00FFFFFF,&H00141020,&H00141020,0,0,0,0,100,100,0,0,1,3,1,2,${subtitle.horizontal},${subtitle.horizontal},${subtitle.bottom},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events}
`
}

function seconds(frames: number) {
  return (frames / fps).toFixed(9)
}

async function renameWithRetry(from: string, to: string) {
  const delays = [30, 60, 120, 240, 480]
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || attempt >= delays.length) throw error
      await new Promise(resolve => setTimeout(resolve, delays[attempt]))
    }
  }
}

export function shotSources(project: Project, shot: Shot) {
  const method = shotMethod(project, shot)
  const visual = shotVisual(shot, method)
  const voice = shotMedia(shot, 'audio', method)
  const checkVideoAudio = !voice && !shot.omittedMedia?.audio && visual?.kind === 'video' && usesFinishedVideo(method)
  return { method, visual, voice, checkVideoAudio }
}

type ShotInputs = ReturnType<typeof shotSources> & {
  embeddedAudio: boolean
  visualPath?: string
  voicePath?: string
}

/** Resolves the rendered tracks, including the actual audio stream of a finished video. */
async function resolveShotInputs(store: ProjectStore, project: Project, shot: Shot, signal: AbortSignal): Promise<ShotInputs> {
  const sources = shotSources(project, shot)
  const { visual, voice, checkVideoAudio } = sources
  const visualPath = visual && await store.assetPath(visual.version)
  const voicePath = voice && await store.assetPath(voice)
  const embeddedAudio = !!(checkVideoAudio && visual && visualPath
    && (await probe(visualPath, visual.version.extension, signal)).streams.some(stream => stream.codec_type === 'audio'))
  return { ...sources, embeddedAudio, visualPath, voicePath }
}

/** Computes a deterministic SHA-256 key covering all inputs that affect a shot's rendered output. */
async function shotCacheKey(spec: FrameSpec, shot: Shot, inputs: ShotInputs, duckTrack: boolean, signal: AbortSignal) {
  const { method, visual, voice, embeddedAudio, visualPath, voicePath } = inputs
  const visualHash = visualPath && await fileFingerprint(visualPath, signal)
  const voiceHash = voicePath && await fileFingerprint(voicePath, signal)
  const motion = visualMotion(shot, visual?.kind)
  return createHash('sha256').update(JSON.stringify({
    version: shotCacheVersion,
    spec: {
      ratio: spec.ratio,
      width: spec.width,
      height: spec.height,
      subtitle: {
        size: spec.subtitle.size,
        horizontal: spec.subtitle.horizontal,
        bottom: spec.subtitle.bottom,
      },
    },
    frames: shot.frames,
    dialogue: shot.dialogue,
    method,
    visual: visual ? {
      kind: visual.kind,
      id: visual.version.id,
      extension: visual.version.extension,
      hash: visualHash,
    } : null,
    voice: voice ? {
      id: voice.id,
      extension: voice.extension,
      hash: voiceHash,
    } : null,
    embeddedAudio,
    ...(duckTrack && { duckTrack: 'stereo' }),
    ...(motion !== 'off' && { motion }),
  })).digest('hex')
}

async function linkOrCopy(source: string, target: string) {
  try {
    await link(source, target)
  } catch {
    await copyFile(source, target)
  }
}

async function tryUseShotCache(entry: string, workFile: string, signal: AbortSignal) {
  try {
    const expected = await readFile(path.join(entry, 'sha256'), 'utf8')
    if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('缓存校验值无效')
    await linkOrCopy(path.join(entry, 'fragment.mov'), workFile)
    if (await fileFingerprint(workFile, signal) === expected) return true
  } catch {
    signal.throwIfAborted()
  }
  await rm(workFile, { force: true }).catch(() => {})
  await rm(entry, { recursive: true, force: true }).catch(() => {})
  return false
}

async function writeShotCache(workFile: string, cacheDir: string, hash: string, signal: AbortSignal) {
  let staging: string | undefined
  try {
    const digest = await fileFingerprint(workFile, signal)
    staging = await mkdtemp(path.join(cacheDir, '.fragment-'))
    await linkOrCopy(workFile, path.join(staging, 'fragment.mov'))
    await writeFile(path.join(staging, 'sha256'), digest, 'utf8')
    signal.throwIfAborted()
    // Publish the fragment and its checksum together. An identical concurrent shot can win the rename.
    await renameWithRetry(staging, path.join(cacheDir, hash))
  } catch {
    // Cache writes are best-effort and must not fail the main render.
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

function motionFilters(motion: Exclude<ShotMotion, 'off'>, frames: number, width: number, height: number) {
  const progress = `(1-cos(PI*on/${Math.max(1, frames - 1)}))/2`
  const zoom = { 'zoom-in': `1+0.18*${progress}`, 'zoom-out': `1.18-0.18*${progress}`, pan: '1.18' }[motion]
  const x = `(iw-iw/zoom)*${motion === 'pan' ? progress : '0.5'}`
  return [
    'trim=end_frame=1',
    `crop=w='max(1,min(iw,ih*${width}/${height}/sar))':h='max(1,min(ih,iw*${height}/${width}*sar))':exact=1`,
    // Oversampling the still and retaining full chroma let zoompan move in smaller steps.
    `scale=${width * 3}:${height * 3}:flags=bicubic`, 'setsar=1', 'format=yuv444p',
    `zoompan=z='${zoom}':x='${x}':y='(ih-ih/zoom)*0.5':d=${frames}:s=${width}x${height}:fps=${fps}`,
  ]
}

function shotAudioFilter(frames: number) {
  return `aresample=${sampleRate}:first_pts=0,asetpts=N/SR/TB,apad,atrim=end_sample=${frames * samplesPerFrame}`
}

async function encodeShot(
  store: ProjectStore,
  shot: Shot,
  index: number,
  file: string,
  cwd: string,
  spec: FrameSpec,
  inputs: ShotInputs,
  duckTrack: boolean,
  signal: AbortSignal,
  onProgress?: (ratio: number) => void,
) {
  const { width, height } = spec
  const { visual, voice, embeddedAudio } = inputs
  const visualPath = inputs.visualPath ?? (visual && await store.assetPath(visual.version))
  const visualArgs = visual && visualPath ? mediaInput(visualPath, visual.version.extension)
    : ['-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${fps}`]
  const voicePath = inputs.voicePath ?? (voice && await store.assetPath(voice))
  const audioArgs = embeddedAudio ? [] : voice && voicePath ? mediaInput(voicePath, voice.extension)
    : ['-f', 'lavfi', '-i', `anullsrc=r=${sampleRate}:cl=mono`]
  const captionFile = `caption-${index}.ass`
  const caption = !!shot.dialogue.trim()
  if (caption) await writeFile(path.join(cwd, captionFile), subtitles(shot, spec), 'utf8')
  const motion = visualMotion(shot, visual?.kind)
  const pictureFilters = motion === 'off' ? [
    `fps=${fps}:eof_action=pass`,
    `scale=w='max(2,trunc(min(${width},${height}*dar)/2)*2)':h='max(2,trunc(min(${height},${width}/dar)/2)*2)'`,
    'setsar=1',
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    ...(visual ? ['tpad=stop_mode=clone:stop=-1'] : []),
  ] : motionFilters(motion, shot.frames, width, height)
  const videoFilter = [
    'setpts=PTS-STARTPTS',
    ...pictureFilters,
    `trim=end_frame=${shot.frames}`,
    ...(caption ? [`subtitles=${captionFile}`] : []),
  ].join(',')
  const audioFilter = shotAudioFilter(shot.frames)
  const audioInput = embeddedAudio ? '0:a:0' : '1:a:0'
  // Only independently imported narration controls the gain. Picture sound stays in the dry mix.
  const audioOutput = duckTrack ? [
    '-filter_complex', `[${audioInput}]${audioFilter},asplit[dry][detector];[detector]aformat=channel_layouts=stereo${voice ? '' : ',volume=0'}[duck]`,
    '-map', '[dry]', '-map', '[duck]',
  ] : ['-map', audioInput, '-af', audioFilter]
  const totalUs = (shot.frames / fps) * 1_000_000
  await runTool('ffmpeg', [
    '-nostdin', '-v', 'error', '-xerror', '-progress', 'pipe:1', '-filter_threads', '2', ...visualArgs, ...audioArgs,
    '-map', '0:V:0', '-vf', videoFilter, ...audioOutput,
    '-c:v', 'libx264', '-threads:v', '3', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-bf', '0', '-video_track_timescale', '30000', '-color_range', 'tv', '-colorspace', 'bt709',
    '-c:a', 'pcm_s16le', '-ar', String(sampleRate), '-ac:a:0', '2', '-map_metadata', '-1', '-map_chapters', '-1',
    '-f', 'mov', file,
  ], {
    cwd,
    signal,
    onStdoutLine: onProgress ? line => {
      if (line.startsWith('out_time_us=')) {
        const us = Number(line.slice('out_time_us='.length))
        if (Number.isFinite(us) && us >= 0) onProgress(Math.min(1, us / totalUs))
      } else if (line === 'progress=end') {
        onProgress(1)
      }
    } : undefined,
  })
}

export async function exportDestination(requested: string, projectRoot: string, extension: '.mp4' | '.srt' = '.mp4') {
  if (path.extname(requested).toLowerCase() !== extension) throw new Error(`导出文件名必须以 ${extension} 结尾`)
  const basename = path.basename(requested)
  const name = folderNameSchema.parse(basename)
  if (name !== basename) throw new Error('导出文件名首尾不能包含空白字符')
  const target = path.join(await realpath(path.dirname(requested)), name)
  const relative = path.relative(path.join(projectRoot, 'media'), target)
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error('不能导出到项目媒体目录')
  }
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (existing && !existing.isFile()) throw new Error('导出目标必须是普通文件')
  return target
}

export async function writeEpisodeSrt(destination: string, episode: Episode, spec: FrameSpec, beforePublish: () => Promise<void>) {
  const srt = episodeSrt(episode, spec)
  if (!srt) throw new Error('本集没有可导出的字幕')
  const staging = await mkdtemp(path.join(path.dirname(destination), '.manju-render-'))
  try {
    const file = path.join(staging, 'captions.srt')
    await writeFile(file, srt, { encoding: 'utf8', flush: true })
    await beforePublish()
    await renameWithRetry(file, destination)
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

async function* repeatMusic(file: string, size: number, remaining: number, start: number, signal: AbortSignal) {
  const blockSize = 64 * 1024
  const offset = start % size
  if (offset) {
    const length = Math.min(remaining, size - offset)
    yield* createReadStream(file, { start: offset, end: offset + length - 1, highWaterMark: blockSize, signal })
    remaining -= length
  }
  if (size < blockSize) {
    // Fill whole repetitions so even a very short soundtrack stays aligned to sample boundaries.
    const loop = await readFile(file, { signal })
    const block = Buffer.alloc(Math.floor(blockSize / size) * size, loop)
    for (; remaining > 0; remaining -= block.length) {
      signal.throwIfAborted()
      yield block.subarray(0, Math.min(remaining, block.length))
    }
    return
  }
  for (; remaining > 0; remaining -= size) {
    yield* createReadStream(file, { end: Math.min(remaining, size) - 1, highWaterMark: blockSize, signal })
  }
}

async function readSamples(file: Awaited<ReturnType<typeof open>>, buffer: Buffer, length: number, position: number) {
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset)
    if (!bytesRead) throw new Error('镜头音轨时长校验失败')
    offset += bytesRead
  }
}

const duckAttack = 1 - Math.exp(-1 / (0.015 * sampleRate))
const duckRelease = 1 - Math.exp(-1 / (0.25 * sampleRate))

function nextEnvelope(envelope: number, pcm: Buffer, offset: number) {
  const peak = Math.max(Math.abs(pcm.readInt16LE(offset)), Math.abs(pcm.readInt16LE(offset + 2))) / 32768
  return envelope + (peak - envelope) * (peak > envelope ? duckAttack : duckRelease)
}

async function precedingEnvelope(store: ProjectStore, project: Project, preceding: Shot[], workDir: string, signal: AbortSignal) {
  // After 24 release time constants, earlier narration changes gain by less than one PCM unit.
  let remaining = 6 * fps
  const tail = []
  for (let i = preceding.length - 1; i >= 0 && remaining; i--) {
    const shot = preceding[i]
    const frames = Math.min(shot.frames, remaining)
    tail.push({ shot, frames })
    remaining -= frames
  }
  let envelope = 0
  for (const { shot, frames } of tail.reverse()) {
    signal.throwIfAborted()
    const voice = shotMedia(shot, 'audio', shotMethod(project, shot))
    if (!voice) {
      envelope *= Math.exp(-frames / fps / 0.25)
      continue
    }
    const source = await store.assetPath(voice)
    const output = path.join(workDir, 'preceding-voice.pcm')
    await runTool('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-y', ...mediaInput(source, voice.extension),
      '-map', '0:a:0', '-af', [shotAudioFilter(shot.frames), 'aformat=channel_layouts=stereo',
        `atrim=start_sample=${(shot.frames - frames) * samplesPerFrame}`].join(','),
      '-c:a', 'pcm_s16le', '-f', 's16le', output], { signal })
    const pcm = await readFile(output, { signal })
    for (let offset = 0; offset < pcm.length; offset += stereoSampleBytes) envelope = nextEnvelope(envelope, pcm, offset)
  }
  return envelope
}

async function* mixedTracks(
  workDir: string, musicFile: string, musicSize: number, music: NonNullable<Episode['music']>, samples: number,
  startSample: number, episodeSamples: number, envelope: number, signal: AbortSignal,
) {
  await using dry = await open(path.join(workDir, 'dry.pcm'), 'r')
  await using voice = await open(path.join(workDir, 'voice.pcm'), 'r')
  const fadeIn = Math.round(music.fadeIn * sampleRate)
  const fadeOut = Math.round(music.fadeOut * sampleRate)
  const threshold = 0.009
  let position = 0
  const dryBlock = Buffer.alloc(64 * 1024)
  const voiceBlock = Buffer.alloc(dryBlock.length)
  for await (const musicBlock of repeatMusic(musicFile, musicSize, samples * stereoSampleBytes, startSample * stereoSampleBytes, signal)) {
    signal.throwIfAborted()
    await Promise.all([
      readSamples(dry, dryBlock, musicBlock.length, position),
      readSamples(voice, voiceBlock, musicBlock.length, position),
    ])
    const mixed = Buffer.alloc(musicBlock.length)
    for (let offset = 0; offset < musicBlock.length; offset += stereoSampleBytes) {
      const sample = startSample + (position + offset) / stereoSampleBytes
      envelope = nextEnvelope(envelope, voiceBlock, offset)
      const duck = envelope > threshold ? Math.pow(threshold / envelope, 11 / 12) : 1
      const fade = Math.min(1, fadeIn ? sample / fadeIn : 1, fadeOut ? (episodeSamples - sample) / fadeOut : 1)
      const gain = music.volume * duck * fade
      const left = dryBlock.readInt16LE(offset) + musicBlock.readInt16LE(offset) * gain
      const right = dryBlock.readInt16LE(offset + 2) + musicBlock.readInt16LE(offset + 2) * gain
      const limit = Math.max(1, Math.abs(left) / 32767, Math.abs(right) / 32767)
      mixed.writeInt16LE(Math.round(left / limit), offset)
      mixed.writeInt16LE(Math.round(right / limit), offset + 2)
    }
    position += musicBlock.length
    yield mixed
  }
}

export function validateRenderedMedia(
  info: Awaited<ReturnType<typeof probe>>,
  width: number,
  height: number,
  total: number,
  hasMusic: boolean,
) {
  const video = info.streams.find(stream => stream.codec_type === 'video')
  const audio = info.streams.find(stream => stream.codec_type === 'audio')
  if (video?.codec_name !== 'h264' || video.width !== width || video.height !== height
    || Number(video.nb_frames) !== total
    || audio?.codec_name !== 'aac' || Math.abs(Number(info.format.duration ?? 0) - total / fps) > 0.10
    || (hasMusic && Math.abs((Number(audio.duration) || 0) - total / fps) > 0.004)) {
    throw new Error('成片的音视频轨或时长校验失败')
  }
}

export async function renderEpisode(
  store: ProjectStore,
  episode: Episode,
  destination: string,
  options: {
    signal: AbortSignal; progress?: (percent: number) => void; beforePublish?: () => Promise<void>
    publish?: () => void; project?: Project; cacheDir?: string; previewShotId?: string
  },
) {
  const project = options.project ?? store.snapshot
  const spec = frameSpec(project)
  const { width, height } = spec
  if (!episode.shots.length) throw new Error('请先新建镜头')
  const first = options.previewShotId === undefined ? 0 : episode.shots.findIndex(shot => shot.id === options.previewShotId)
  if (first < 0) throw new Error('本集中找不到要预览的镜头')
  const shots = options.previewShotId === undefined ? episode.shots : [episode.shots[first]]
  const preceding = episode.shots.slice(0, first)
  const startSample = preceding.reduce((sum, shot) => sum + shot.frames * samplesPerFrame, 0)
  await ffmpegTools.requireReady()
  let workDir: string | undefined
  let publishDir: string | undefined
  try {
    workDir = await mkdtemp(path.join(tmpdir(), 'manju-render-work-'))
    publishDir = await mkdtemp(path.join(path.dirname(destination), '.manju-render-'))
    const total = shots.reduce((sum, shot) => sum + shot.frames, 0)
    const totalSamples = total * samplesPerFrame
    const music = audibleMusic(episode)
    const musicPath = music && await store.assetPath(music.version)
    const musicHash = musicPath && await fileFingerprint(musicPath, options.signal)
    let soundtrack: { file: string; size: number } | undefined
    if (musicPath) {
      // Decode one pass. Feed exactly the requested samples so container and demuxer loop timestamps cannot interrupt the mix.
      const normalizedMusic = path.join(workDir, 'music.pcm')
      await runTool('ffmpeg', [
        '-nostdin', '-v', 'error', '-xerror', '-abort_on', 'empty_output_stream',
        ...mediaInput(musicPath, music.version.extension), '-map', '0:a:0',
        '-af', `aresample=${sampleRate}:first_pts=0,asetpts=N/SR/TB,atrim=end_sample=${startSample + totalSamples}`,
        '-c:a', 'pcm_s16le', '-ac', '2', '-ar', String(sampleRate), '-f', 's16le', normalizedMusic,
      ], { signal: options.signal })
      const { size } = await checkedFile(normalizedMusic)
      if (!size || size % stereoSampleBytes) throw new Error('背景音乐解码失败')
      soundtrack = { file: normalizedMusic, size }
    }
    const files = shots.map((_, i) => `shot-${i}.mov`)
    const shotProgress = new Array<number>(shots.length).fill(0)
    const batchController = new AbortController()
    const batchSignal = AbortSignal.any([options.signal, batchController.signal])
    let lastPercent = -1
    const reportProgress = () => {
      if (!options.progress || batchSignal.aborted) return
      let completedFrames = 0
      for (let i = 0; i < shots.length; i++) completedFrames += shots[i].frames * shotProgress[i]
      const percent = Math.min(94, Math.max(0, Math.floor(94 * completedFrames / total)))
      if (percent > lastPercent) {
        lastPercent = percent
        options.progress(percent)
      }
    }
    const shotCacheFills = new Map<string, Promise<void>>()
    let next = 0
    let firstError: Error | undefined
    const worker = async () => {
      while (next < shots.length) {
        if (batchSignal.aborted) return
        const i = next++
        const shot = shots[i]
        try {
          batchSignal.throwIfAborted()
          const inputs = await resolveShotInputs(store, project, shot, batchSignal)
          const cacheDir = options.cacheDir
          const hash = cacheDir && await shotCacheKey(spec, shot, inputs, !!music, batchSignal)
          const workFile = path.join(workDir!, files[i])
          const encode = () => encodeShot(store, shot, i, files[i], workDir!, spec, inputs, !!music, batchSignal, ratio => {
            shotProgress[i] = Math.max(shotProgress[i], ratio)
            reportProgress()
          })
          if (cacheDir && hash) {
            while (shotCacheFills.has(hash)) await shotCacheFills.get(hash)
            const useOrFill = async () => {
              if (await tryUseShotCache(path.join(cacheDir, hash), workFile, batchSignal)) return
              await encode()
              const afterEncode = await shotCacheKey(spec, shot, inputs, !!music, batchSignal).catch(() => undefined)
              if (afterEncode === hash) await writeShotCache(workFile, cacheDir, hash, batchSignal)
            }
            const fill = useOrFill()
            shotCacheFills.set(hash, fill)
            try {
              await fill
            } finally {
              if (shotCacheFills.get(hash) === fill) shotCacheFills.delete(hash)
            }
          } else {
            await encode()
          }
          shotProgress[i] = 1
          reportProgress()
        } catch (error) {
          options.signal.throwIfAborted()
          if (batchController.signal.aborted) return
          const detail = (error as NodeJS.ErrnoException).code === 'ENOENT' ? '素材文件不存在' : (error as Error).message
          const wrapped = new Error(`镜头 ${first + i + 1} · ${detail}`, { cause: error })
          firstError ??= wrapped
          batchController.abort(wrapped)
          return
        }
      }
    }
    const concurrency = Math.min(3, Math.max(1, Math.floor(availableParallelism() / 3)), shots.length)
    await Promise.all(Array.from({ length: concurrency }, worker))
    options.signal.throwIfAborted()
    if (firstError) throw firstError
    const manifest = ['ffconcat version 1.0', ...shots.flatMap((shot, i) => [
      `file '${files[i]}'`,
      `duration ${seconds(shot.frames)}`,
    ])]
    await writeFile(path.join(workDir, 'episode.ffconcat'), manifest.join('\n') + '\n')
    const timelineInput = ['-protocol_whitelist', 'file,pipe', '-f', 'concat', '-safe', '1', '-i', 'episode.ffconcat']
    let musicInput: Readable | undefined
    if (music && soundtrack) {
      // Read the two shot tracks independently. Both contain exactly one block per picture frame.
      const tracks = ['0:a:0', '0:a:1'].flatMap((track, index) => [
        '-map', track, '-c:a', 'pcm_s16le', '-f', 's16le', index ? 'voice.pcm' : 'dry.pcm',
      ])
      await runTool('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', ...timelineInput, ...tracks], {
        cwd: workDir, signal: options.signal,
      })
      const envelope = await precedingEnvelope(store, project, preceding, workDir, options.signal)
      musicInput = Readable.from(mixedTracks(workDir, soundtrack.file, soundtrack.size, music, totalSamples,
        startSample, totalFrames(episode) * samplesPerFrame, envelope, options.signal))
    }
    const complete = path.join(publishDir, 'complete.mp4')
    await runTool('ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', ...timelineInput,
      ...(musicInput ? ['-protocol_whitelist', 'pipe', '-f', 's16le', '-ar', String(sampleRate), '-ac', '2', '-i', 'pipe:0'] : []),
      '-map', '0:v:0', '-map', musicInput ? '1:a:0' : '0:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
      '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', '-f', 'mp4', complete,
    ], { cwd: workDir, signal: options.signal, input: musicInput })
    const info = await probe(complete, 'mp4', options.signal)
    validateRenderedMedia(info, width, height, total, !!music)
    await checkedFile(complete)
    if (musicPath && await fileFingerprint(musicPath, options.signal) !== musicHash) throw new Error('渲染期间背景音乐文件已变化')
    const handle = await open(complete, 'r+')
    try { await handle.sync() } finally { await handle.close() }
    await options.beforePublish?.()
    options.signal.throwIfAborted()
    options.publish?.()
    await renameWithRetry(complete, destination)
    options.progress?.(100)
    return { musicHash }
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {})
    if (publishDir) await rm(publishDir, { recursive: true, force: true }).catch(() => {})
  }
}
