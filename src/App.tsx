import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { Appearance } from './components/Appearance'
import { Compare } from './components/Compare'
import { EditBar } from './components/EditBar'
import type { BrushSettings, EditorHandle, Tool } from './components/Editor'
import { useFileIntake } from './components/DropZone'
import {
  AlertIcon,
  CameraIcon,
  CheckIcon,
  DropMark,
  InfoIcon,
  LockIcon,
  ResetIcon,
  Spinner,
  UploadIcon,
} from './components/icons'
import { ImageMenu } from './components/ImageMenu'
import { Queue, type Item } from './components/Queue'
import { Shortcuts } from './components/Shortcuts'
import { paintBackground } from './lib/background'
import { applyPatch, applyPick, type MaskPatch } from './lib/maskPatch'
import {
  NO_MATCH,
  NO_SHADOW,
  downloadName,
  draftPreview,
  exportImage,
  exportSticker,
  frameSize,
  matchKey,
  passportFit,
  shadowKey,
  stickerName,
  supportsWebp,
  zipCutouts,
  type Format,
  type Frame,
  type Match,
  type Passport,
  type PassportSize,
  type Shadow,
} from './lib/compose'
import { ACCEPT_ATTR, decodeImage } from './lib/decode'
import { isDirty, newHistory, push, redo, undo, type History, type Step } from './lib/history'
import type { Face, Mask } from './lib/protocol'
import { applyPhotoPatch, cropForFill, pasteFill } from './lib/photoPatch'
import { canUpscale, scaleMask } from './lib/upscale'
import { useFaceFinder } from './lib/useFaceFinder'
import { useInpainter } from './lib/useInpainter'
import { useHowItWorks } from './lib/useHowItWorks'
import { useRemover, type Result, type Status } from './lib/useRemover'
import { useSegmenter } from './lib/useSegmenter'
import { useUpscaler } from './lib/useUpscaler'
import { useAccent } from './lib/useAccent'
import { useTheme } from './lib/useTheme'

const HowItWorks = lazy(() => import('./components/HowItWorks'))
// Edit needs the editor and the refine code behind it, which the first screen does not: load them apart.
const Editor = lazy(() => import('./components/Editor').then((m) => ({ default: m.Editor })))
// The panel only shows once a cut-out is ready, so it loads apart and is fetched with the editor.
const Toolbar = lazy(() => import('./components/Toolbar').then((m) => ({ default: m.Toolbar })))
let editorPrefetched = false

/** A 1x1 transparent GIF, shown until a HEIC photo has been decoded. */
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=='

type Entry = {
  file: File
  url: string
  result?: Result
  /** The decoded photo, before the result hands it over: the first look is drawn from it. */
  bitmap?: ImageBitmap
  /** The mask as edited; made (a copy of the model's) the first time Edit opens. */
  edited?: Mask
  history: History
}

type View = 'compare' | 'edit'

/** The first look at an image: the rough cut-out, drawn small. `ratio` is width / height. */
type Look = { id: string; url: string; ratio: number }

/** How long a change must sit still before its full-size render starts. */
const RENDER_DELAY = 200
/** Long edge of the picture on stage; Save renders the full size. */
const DISPLAY_SIDE = 2048

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)

/** Phone or tablet, read from the operating system. Hover queries can't be trusted to tell: a Windows
 * PC with a touchscreen was offered the share sheet (1 January 2027). iPadOS presents itself as a Mac. */
const isPhone =
  typeof navigator !== 'undefined' &&
  (/Android|iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1))

/** The one notice that reports success. */
const COPIED = 'Image copied'

/** Touch devices that can hand a PNG to the share sheet (iOS "Save Image", WhatsApp, …). Desktop
 * browsers can share files too, but a plain download is what people expect there. */
const shareFiles = (() => {
  try {
    return (
      isPhone &&
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: [new File([], 'cutout.png', { type: 'image/png' })] })
    )
  } catch {
    return false
  }
})()

const ACTIVATABLE =
  'button, [role="radio"], [role="switch"], a[href], summary, input[type="checkbox"], input[type="radio"], input[type="range"]'

/** A control Space presses itself, so the Edit view's hold-Space-for-original must not touch it. */
const isActivatable = (t: EventTarget | null) => t instanceof Element && !!t.closest(ACTIVATABLE)

export default function App() {
  const {
    status,
    progress,
    diagnostics,
    timings,
    startupMs,
    draftMs,
    fellBack,
    error,
    retrying,
    process,
    retryGpu,
    retryLoad,
    device,
  } = useRemover()
  // Upscale follows the cut-out's device (Israel delegated, 2026-11-21).
  const gpu = device === 'webgpu'
  const theme = useTheme()
  const accent = useAccent()
  const how = useHowItWorks()
  // Mirrors how.isOpen for handlers registered once or owned elsewhere (paste lives in useFileIntake).
  const howOpen = useRef(how.isOpen)
  howOpen.current = how.isOpen
  const [items, setItems] = useState<Item[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [fill, setFill] = useState<string | null>(null)
  const fillRef = useRef(fill)
  fillRef.current = fill
  const [custom, setCustom] = useState('#e0532c')
  // Not remembered between visits.
  const [format, setFormat] = useState<Format>('png')
  const [frame, setFrame] = useState<Frame>('photo')
  const [passportSize, setPassportSize] = useState<PassportSize>('35x45')
  const [passportSheet, setPassportSheet] = useState(false)
  const [shadow, setShadow] = useState<Shadow>(NO_SHADOW)
  const shadowId = shadowKey(shadow)
  const [match, setMatch] = useState<Match>(NO_MATCH)
  const matchId = matchKey(match)
  const [webp, setWebp] = useState(false)
  const [zipping, setZipping] = useState(false)
  // The selected cut-out, rendered at full size with the chosen background: shown on stage and
  // saved as is, so saving needs no async work (iOS only allows share() straight from a tap).
  const [after, setAfter] = useState<{
    id: string
    fill: string | null
    version: number
    format: Format
    shadow: string
    match: string
    url: string
  } | null>(null)
  // The same render at full size, filled in after `after`: this is what Save and share use.
  const [full, setFull] = useState<{
    id: string
    fill: string | null
    version: number
    format: Format
    shadow: string
    match: string
    blob: Blob
  } | null>(null)
  const lastRun = useRef<{ view: View; selected: string | null; done: boolean } | null>(null)
  // The same cut-out in the chosen size (Subject or a preset): the panel previews it and saving uses it.
  const [framed, setFramed] = useState<{
    id: string
    fill: string | null
    version: number
    format: Format
    frame: Frame
    passport: string
    shadow: string
    match: string
    url: string
    blob: Blob
    width: number
    height: number
  } | null>(null)
  // The sticker for the selected cut-out; the blob is kept as is, so nothing needs revoking.
  const [sticker, setSticker] = useState<{ id: string; version: number; blob: Blob } | null>(null)
  const [view, setView] = useState<View>('compare')
  const [tool, setTool] = useState<Tool>('erase')
  const [brush, setBrush] = useState<BrushSettings>({ size: 40, softness: 0.25, smart: true })
  const [showOriginal, setShowOriginal] = useState(false)
  const seg = useSegmenter()
  const segRef = useRef(seg)
  segRef.current = seg
  const up = useUpscaler()
  const upRef = useRef(up)
  upRef.current = up
  const inpaint = useInpainter()
  const inpaintRef = useRef(inpaint)
  inpaintRef.current = inpaint
  // The image being filled by Clean up, and whether the last fill failed.
  const [filling, setFilling] = useState<string | null>(null)
  const fillingRef = useRef<string | null>(null)
  const [cleanFailed, setCleanFailed] = useState(false)
  // Undo/redo of a photo step is async: one at a time.
  const stepping = useRef(false)
  const faceFinder = useFaceFinder()
  const faceRef = useRef(faceFinder)
  faceRef.current = faceFinder
  // The faces found in the selected photo, once the ID size is picked. `retry` re-asks after a failure.
  const [faceState, setFaceState] = useState<{ id: string; list: Face[] | null; failed: boolean } | null>(null)
  const [faceTry, setFaceTry] = useState(0)
  const [pick, setPick] = useState<'keep' | 'remove'>('keep')
  const [tapPoint, setTapPoint] = useState<{ x: number; y: number } | null>(null)
  // Bumped on every mask change (strokes, undo, redo, reset): the cut-out is rebuilt from it.
  const [editVersion, setEditVersion] = useState(0)
  // Bumped only when the mask changed outside the editor's own strokes, so it redraws.
  const [editorVersion, setEditorVersion] = useState(0)
  // Bumped when the photo's own pixels change (Clean up, or undo/redo of it).
  const [photoVersion, setPhotoVersion] = useState(0)
  const [, rerender] = useReducer((n: number) => n + 1, 0)
  const editorRef = useRef<EditorHandle>(null)
  const fromPicker = useRef(false)
  const tapSeq = useRef(0) // the latest tap's number, so a slow decode doesn't clear a newer marker
  const [notice, setNotice] = useState<string | null>(null)
  // Where the picture's right-click menu is open, in viewport pixels.
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const entries = useRef(new Map<string, Entry>())
  const revealed = useRef(new Set<string>())
  // Pictures picked as backgrounds, by fill id ('image:<n>'). They live until Start over, because
  // undo can step back to an older one; nothing is stored beyond this session.
  const images = useRef(new Map<string, ImageBitmap>())
  const imageUrlRef = useRef(new Map<string, string>())
  // Bumped when the picked pictures are cleared, so a pick still decoding is dropped.
  const imageGen = useRef(0)
  const imageSeq = useRef(0)
  const [imageUrls, setImageUrls] = useState(() => new Map<string, string>())
  const [lastImage, setLastImage] = useState<string | null>(null)
  const imageInput = useRef<HTMLInputElement>(null)
  // Small blurred copy of each photo for the Blur background, made once per photo.
  const blurUrls = useRef(new Map<string, string>())
  const [blur, setBlur] = useState<{ id: string; url: string } | null>(null)

  const patch = useCallback(
    (id: string, p: Partial<Item>) => setItems((list) => list.map((i) => (i.id === id ? { ...i, ...p } : i))),
    [],
  )

  // The one place screen readers hear progress: a single polite region, spoken once per event.
  const [announcement, setAnnouncement] = useState('')
  const announceFrame = useRef(0)
  const announceQueue = useRef<string[]>([])
  const announce = useCallback((text: string) => {
    cancelAnimationFrame(announceFrame.current)
    // Messages from the same moment (one photo done, the next started) are spoken together, not dropped.
    announceQueue.current.push(text)
    // Cleared first, so the same text twice is still spoken.
    setAnnouncement('')
    announceFrame.current = requestAnimationFrame(() => {
      setAnnouncement(announceQueue.current.join(' '))
      announceQueue.current = []
    })
  }, [])
  const itemsRef = useRef(items)
  itemsRef.current = items

  // The first look: the rough cut-out drawn small, shown while the sharp one is made, then faded out over it.
  const looks = useRef(new Map<string, Look>())
  const [look, setLook] = useState<Look | null>(null) // the selected-to-be-shown draft of the item being processed
  const [fade, setFade] = useState<Look | null>(null) // a draft the sharp result is replacing
  const releaseLook = useCallback((id: string) => {
    const l = looks.current.get(id)
    if (!l) return
    URL.revokeObjectURL(l.url)
    looks.current.delete(id)
    setLook((cur) => (cur?.id === id ? null : cur))
    setFade((cur) => (cur?.id === id ? null : cur))
  }, [])

  const lastStatus = useRef<Status>('idle')
  useEffect(() => {
    const prev = lastStatus.current
    lastStatus.current = status
    if (status === 'loading' && prev !== 'loading')
      announce('Setting up the background remover. This is a one-time download.')
    else if (status === 'ready' && prev === 'loading') announce('Ready.')
  }, [status, announce])

  const onFiles = useCallback(
    (files: File[]) => {
      for (const file of files) {
        const id = crypto.randomUUID()
        // HEIC can't be shown by most browsers: it gets its thumbnail once decoded.
        const url =
          /\.(heic|heif)$/i.test(file.name) || /^image\/hei[cf]$/.test(file.type) ? '' : URL.createObjectURL(file)
        entries.current.set(id, { file, url, history: newHistory() })
        setItems((list) => [...list, { id, name: file.name, state: 'queued', thumb: url || BLANK }])
        // Skipped if removed before its turn, so it doesn't hold up the images after it.
        process(
          file,
          () => {
            patch(id, { state: 'processing' })
            announce(`Removing the background from ${file.name}.`)
          },
          () => !entries.current.has(id),
          (d) => {
            const e = entries.current.get(id)
            if (!e) return URL.revokeObjectURL(d.url)
            if (e.url) URL.revokeObjectURL(e.url)
            e.url = d.url
            e.bitmap = d.bitmap
            patch(id, { thumb: d.url, scaled: d.scaled })
          },
          undefined,
          (mask) => {
            const e = entries.current.get(id)
            if (!e || e.result || !e.bitmap) return
            draftPreview(e.bitmap, mask, fillRef.current ?? undefined, images.current)
              .then(({ blob, ratio }) => {
                // The sharp result, a removal or Start over may have come first: then there is no first look.
                const now = entries.current.get(id)
                if (!now || now.result || looks.current.has(id)) return
                const l = { id, url: URL.createObjectURL(blob), ratio }
                looks.current.set(id, l)
                setLook(l)
              })
              .catch(() => {})
          },
        )
          .then((result) => {
            const e = entries.current.get(id)
            // Removed (or the app was reset) while it was processing: drop the result.
            if (!e) {
              result.original.close()
              return
            }
            e.result = result
            e.bitmap = undefined
            // Fetch the editor now so Edit opens without waiting.
            if (!editorPrefetched) {
              editorPrefetched = true
              void import('./components/Editor')
              void import('./components/Toolbar')
            }
            // Keep the first look's picture until it has faded out over the sharp one.
            const l = looks.current.get(id)
            setLook((cur) => (cur?.id === id ? null : cur))
            if (l) setFade(l)
            patch(id, { state: 'done' })
            const all = itemsRef.current
            const last = all.length >= 2 && all.every((i) => i.id === id || i.state === 'done')
            announce(last ? `All ${all.length} cut-outs ready.` : `${file.name}: cut-out ready.`)
            // A short tick on phones. Android only: iOS Safari has no vibrate, so this is a no-op there.
            if (document.visibilityState === 'visible' && isPhone) navigator.vibrate?.(12)
            setSelected((s) => s ?? id)
          })
          .catch((err: Error) => {
            patch(id, { state: 'error', error: err.message })
            releaseLook(id)
            if (entries.current.has(id)) announce(`${file.name} couldn't be cut out.`)
          })
      }
    },
    [process, patch, announce, releaseLook],
  )

  const forget = (id: string) => {
    const e = entries.current.get(id)
    if (!e) return
    if (e.url) URL.revokeObjectURL(e.url)
    // Upscale steps hold the other sizes of the photo: free them all, the current one last.
    for (const s of [...e.history.done, ...e.history.undone])
      if (s.kind === 'upscale')
        for (const o of [s.before.result.original, s.after.result.original]) if (o !== e.result?.original) o.close()
    e.result?.original.close()
    entries.current.delete(id)
    revealed.current.delete(id)
    const blurUrl = blurUrls.current.get(id)
    if (blurUrl) URL.revokeObjectURL(blurUrl)
    blurUrls.current.delete(id)
    segRef.current.drop(id)
    faceRef.current.forget(id)
    releaseLook(id)
  }

  const remove = useCallback((id: string) => {
    forget(id)
    setItems((list) => list.filter((i) => i.id !== id))
  }, [])

  // Whenever the selected image goes away, show the next ready one (or the pending/empty state).
  useEffect(() => {
    if (selected && items.some((i) => i.id === selected)) return
    const next = items.find((i) => i.state === 'done')?.id ?? null
    if (next !== selected) setSelected(next)
  }, [items, selected])

  const clearImages = useCallback(() => {
    imageGen.current++
    for (const b of images.current.values()) b.close()
    for (const u of imageUrlRef.current.values()) URL.revokeObjectURL(u)
    images.current.clear()
    imageUrlRef.current.clear()
    setImageUrls(new Map())
    setLastImage(null)
  }, [])

  // Leaving the page frees the picked pictures and the blurred copies.
  useEffect(
    () => () => {
      imageGen.current++
      for (const b of images.current.values()) b.close()
      for (const u of imageUrlRef.current.values()) URL.revokeObjectURL(u)
      for (const u of blurUrls.current.values()) URL.revokeObjectURL(u)
      images.current.clear()
      imageUrlRef.current.clear()
      blurUrls.current.clear()
    },
    [],
  )

  const startOver = useCallback(() => {
    for (const id of [...entries.current.keys()]) forget(id)
    clearImages()
    setBlur(null)
    setItems([])
    setSelected(null)
    setAfter(null)
    setFull(null)
    setFramed(null)
    setSticker(null)
    setFill(null)
    setFaceState(null)
    setView('compare')
  }, [clearImages])

  const onReject = useCallback((names: string[]) => {
    setNotice(
      names.length === 1
        ? `${names[0]} isn't a photo Cameo can open.`
        : `${names.length} files weren't photos Cameo can open.`,
    )
  }, [])

  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), 5000)
    return () => clearTimeout(t)
  }, [notice])

  // The page takes no pasted or dropped photos while it shows.
  const intake = useFileIntake(
    useCallback(
      (files: File[]) => {
        if (!howOpen.current) onFiles(files)
      },
      [onFiles],
    ),
    useCallback(
      (names: string[]) => {
        if (!howOpen.current) onReject(names)
      },
      [onReject],
    ),
    !how.isOpen,
  )

  // Render the selected cut-out with the chosen background.
  const selectedItem = items.find((i) => i.id === selected)
  const selectedDone = selectedItem?.state === 'done'
  useEffect(() => {
    const id = selected
    const e = id ? entries.current.get(id) : undefined
    const r = e?.result
    if (!id || !r) {
      setAfter(null)
      setFull(null)
      return
    }
    // A new view, selection or result renders at once; only tweaks (fill, format, shadow, edits) wait.
    const prev = lastRun.current
    const immediate = !prev || prev.view !== view || prev.selected !== selected || prev.done !== selectedDone
    lastRun.current = { view, selected, done: selectedDone }
    // Not while editing: every stroke would re-encode a PNG nobody is looking at.
    if (view === 'edit') return
    let cancelled = false
    const version = editVersion
    const mask = e.edited ?? r.mask
    // Wait for the last change to settle, so dragging a slider doesn't start an encode per step.
    const timer = setTimeout(
      () => {
        // The stage shows a display-size render; the full-size one follows in the background for saving.
        exportImage(
          r.original,
          mask,
          fill ?? undefined,
          r.colors,
          fill ? 'jpg' : 'png',
          'photo',
          images.current,
          shadow,
          DISPLAY_SIDE,
          undefined,
          match,
        )
          .then((shown) => {
            // A superseded run never makes a URL, so there is nothing to revoke for it.
            if (cancelled) return
            setAfter({ id, fill, version, format, shadow: shadowId, match: matchId, url: URL.createObjectURL(shown) })
            return exportImage(
              r.original,
              mask,
              fill ?? undefined,
              r.colors,
              format,
              'photo',
              images.current,
              shadow,
              undefined,
              undefined,
              match,
            ).then((blob) => {
              if (!cancelled) setFull({ id, fill, version, format, shadow: shadowId, match: matchId, blob })
            })
          })
          .catch(() => {})
      },
      immediate ? 0 : RENDER_DELAY,
    )
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
    // `shadow` and `match` are covered by their keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, selectedDone, fill, editVersion, view, format, shadowId, matchId])

  // The displayed URL stays valid until a newer one has replaced it (or it is cleared, or the app
  // unmounts): this cleanup runs after the replacement has committed.
  useEffect(
    () => () => {
      if (after) URL.revokeObjectURL(after.url)
    },
    [after],
  )

  // Face finding starts only when the ID size is picked: the worker is lazy.
  useEffect(() => {
    const id = selected
    const r = id ? entries.current.get(id)?.result : undefined
    if (!id || !r || frame !== 'passport') return
    let cancelled = false
    setFaceState((cur) => (cur?.id === id && cur.list ? cur : { id, list: null, failed: false }))
    faceRef.current
      .find(id, r.original)
      .then((list) => {
        if (!cancelled) setFaceState({ id, list, failed: false })
      })
      .catch(() => {
        if (!cancelled) setFaceState({ id, list: null, failed: true })
      })
    return () => {
      cancelled = true
    }
  }, [selected, selectedDone, frame, faceTry])
  const faces = faceState && faceState.id === selected ? faceState : null
  const passport: Passport | undefined =
    frame === 'passport' ? { size: passportSize, sheet: passportSheet, faces: faces?.list ?? null } : undefined
  // What the framed render depends on beyond `frame`: a change here re-renders it.
  const passportId = passport ? `${passport.size}:${passport.sheet}:${passport.faces ? 'faces' : 'none'}` : ''

  // The chosen size, rendered ahead like `after`. Photo needs none: `after` is the whole photo.
  useEffect(() => {
    const id = selected
    const e = id ? entries.current.get(id) : undefined
    const r = e?.result
    if (!id || !r || frame === 'photo') {
      setFramed(null)
      return
    }
    if (view === 'edit') return
    let cancelled = false
    const version = editVersion
    const mask = e.edited ?? r.mask
    const timer = setTimeout(() => {
      exportImage(
        r.original,
        mask,
        fill ?? undefined,
        r.colors,
        format,
        frame,
        images.current,
        shadow,
        undefined,
        passport,
        match,
      )
        .then((blob) => {
          if (cancelled) return
          const { width, height } = frameSize(frame, r.original, mask, passport)
          setFramed({
            id,
            fill,
            version,
            format,
            frame,
            passport: passportId,
            shadow: shadowId,
            match: matchId,
            url: URL.createObjectURL(blob),
            blob,
            width,
            height,
          })
        })
        .catch(() => {})
    }, RENDER_DELAY)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
    // `shadow` and `match` are covered by their keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, selectedDone, fill, editVersion, view, format, frame, shadowId, matchId, passportId])

  useEffect(
    () => () => {
      if (framed) URL.revokeObjectURL(framed.url)
    },
    [framed],
  )

  // The sticker, rendered ahead so a phone can share it inside the tap's gesture.
  useEffect(() => {
    const id = selected
    const e = id ? entries.current.get(id) : undefined
    const r = e?.result
    if (!id || !r) {
      setSticker(null)
      return
    }
    if (view === 'edit') return
    let cancelled = false
    const version = editVersion
    const timer = setTimeout(() => {
      exportSticker(r.original, e.edited ?? r.mask, r.colors)
        .then((blob) => {
          if (!cancelled) setSticker({ id, version, blob })
        })
        .catch(() => {})
    }, RENDER_DELAY)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [selected, selectedDone, editVersion, view])

  // The Blur background's preview: the photo at a few dozen pixels, scaled up to ~640 px and kept as a JPEG.
  useEffect(() => {
    const id = selected
    const r = id ? entries.current.get(id)?.result : undefined
    if (!id || !r) return
    if (blurUrls.current.has(id)) {
      setBlur({ id, url: blurUrls.current.get(id)! })
      return
    }
    let cancelled = false
    const k = 640 / Math.max(r.original.width, r.original.height)
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.round(r.original.width * k))
    c.height = Math.max(1, Math.round(r.original.height * k))
    paintBackground(c.getContext('2d')!, 'blur', c.width, c.height, { original: r.original })
    c.toBlob(
      (b) => {
        c.width = c.height = 0
        if (!b || cancelled || !entries.current.has(id)) return
        const url = URL.createObjectURL(b)
        blurUrls.current.set(id, url)
        setBlur({ id, url })
      },
      'image/jpeg',
      0.85,
    )
    return () => {
      cancelled = true
    }
  }, [selected, selectedDone, photoVersion])
  const blurUrl = blur && blur.id === selected ? blur.url : null

  // WebP is offered only where the browser really encodes it.
  useEffect(() => {
    supportsWebp().then(setWebp)
  }, [])
  useEffect(() => {
    if (!webp && format === 'webp') setFormat('png')
  }, [webp, format])

  // The selected picture as picked now, in the format asked for: a Blob when the render made ahead is
  // still current (share() needs it inside the tap's gesture), else the promise of a new one.
  const renderCurrent = useCallback(
    (as: Format): Blob | Promise<Blob> => {
      const e = entries.current.get(selected!)!
      // The pre-rendered image counts only once it has the background and format picked now (a
      // swatch tap or format change re-renders it, which takes a moment on a large photo).
      // In ID mode the face may still be being found: the framed render is then the no-face
      // centring, so it is not ready, and the export below waits for the face.
      const facePending = frame === 'passport' && !!passport && !passport.faces && !faces?.failed
      const ready = facePending
        ? null
        : frame === 'photo'
          ? full &&
            full.id === selected &&
            full.fill === fill &&
            full.version === editVersion &&
            full.format === as &&
            full.shadow === shadowId &&
            full.match === matchId
            ? full.blob
            : null
          : framed &&
              framed.id === selected &&
              framed.fill === fill &&
              framed.version === editVersion &&
              framed.format === as &&
              framed.frame === frame &&
              framed.passport === passportId &&
              framed.shadow === shadowId &&
              framed.match === matchId
            ? framed.blob
            : null
      if (ready) return ready
      return (async () => {
        const exportPassport: Passport | undefined =
          facePending && passport
            ? { ...passport, faces: await faceRef.current.find(selected!, e.result!.original).catch(() => null) }
            : passport
        return exportImage(
          e.result!.original,
          e.edited ?? e.result!.mask,
          fill ?? undefined,
          e.result!.colors,
          as,
          frame,
          images.current,
          shadow,
          undefined,
          exportPassport,
          match,
        )
      })()
    },
    [selected, fill, full, framed, editVersion, frame, shadow, shadowId, match, matchId, passport, passportId, faces],
  )

  const save = useCallback(async () => {
    const e = selected ? entries.current.get(selected) : undefined
    if (!e?.result) return
    const name = downloadName(e.file.name, format)
    const out = renderCurrent(format)
    if (shareFiles && out instanceof Blob) {
      try {
        await navigator.share({ files: [new File([out], name, { type: out.type })] })
        return
      } catch (err) {
        if ((err as Error).name === 'AbortError') return // closed the share sheet
        // Anything else (not allowed, unsupported): fall back to a download.
      }
    }
    const blob = await out
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }, [selected, format, renderCurrent])

  // Clipboards take PNG only. write() gets the promise and is called before anything is awaited:
  // Safari refuses it once the click has passed.
  const copyImage = useCallback(async () => {
    if (!selected || !entries.current.get(selected)?.result) return
    setNotice(null) // so a second copy shows it again and restarts its time
    try {
      const png = Promise.resolve(renderCurrent('png'))
      png.catch(() => {}) // reported below, also when there is no clipboard to hand it to
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
      setNotice(COPIED)
    } catch {
      setNotice("Couldn't copy the image. Use Download instead.")
    }
  }, [selected, renderCurrent])

  const saveSticker = useCallback(async () => {
    const e = selected ? entries.current.get(selected) : undefined
    if (!e?.result) return
    try {
      const ready = sticker && sticker.id === selected && sticker.version === editVersion ? sticker.blob : null
      if (shareFiles && ready) {
        try {
          await navigator.share({
            files: [new File([ready], stickerName(e.file.name, ready), { type: ready.type })],
          })
          return
        } catch (err) {
          if ((err as Error).name === 'AbortError') return // closed the share sheet
          // Anything else (not allowed, unsupported): fall back to a download.
        }
      }
      const blob = ready ?? (await exportSticker(e.result.original, e.edited ?? e.result.mask, e.result.colors))
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = stickerName(e.file.name, blob)
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    } catch {
      setNotice("Couldn't make the sticker. Try again.")
    }
  }, [selected, sticker, editVersion])

  const doneCount = items.filter((i) => i.state === 'done').length

  const saveAll = useCallback(async () => {
    if (zipping) return
    setZipping(true)
    try {
      const files: { name: string; blob: Blob }[] = []
      // One at a time: each full-size canvas is freed before the next is drawn.
      for (const item of items) {
        const e = item.state === 'done' ? entries.current.get(item.id) : undefined
        if (!e?.result) continue
        // Each photo has its own face; one that can't be found is framed without it.
        const zipPassport: Passport | undefined =
          frame === 'passport'
            ? {
                size: passportSize,
                sheet: passportSheet,
                faces: await faceRef.current.find(item.id, e.result.original).catch(() => null),
              }
            : undefined
        const blob = await exportImage(
          e.result.original,
          e.edited ?? e.result.mask,
          fill ?? undefined,
          e.result.colors,
          format,
          frame,
          images.current,
          shadow,
          undefined,
          zipPassport,
          match,
        )
        files.push({ name: downloadName(e.file.name, format), blob })
      }
      if (!files.length) return
      const a = document.createElement('a')
      a.href = URL.createObjectURL(await zipCutouts(files))
      a.download = 'cameo-cutouts.zip'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    } catch {
      setNotice("Couldn't make the ZIP. Try again, or download them one by one.")
    } finally {
      setZipping(false)
    }
  }, [zipping, items, fill, format, frame, shadow, match, passportSize, passportSheet])

  const current = selected ? entries.current.get(selected) : undefined
  const hasResult = !!current?.result
  const uiRef = useRef({ view, tool, selected })
  uiRef.current = { view, tool, selected }

  // Another image: back to Compare.
  useEffect(() => {
    setView('compare')
    setShowOriginal(false)
  }, [selected])

  const changeView = useCallback(
    (next: View) => {
      const e = selected ? entries.current.get(selected) : undefined
      if (!e?.result) return
      if (next === 'edit' && !e.edited) {
        const m = e.result.mask
        e.edited = { width: m.width, height: m.height, data: new Uint8ClampedArray(m.data) }
      }
      setView(next)
      setShowOriginal(false)
    },
    [selected],
  )

  const modeRef = useRef({ view, tool })
  modeRef.current = { view, tool }

  // The photo's pixels changed (a fill, or undo/redo of one): everything made from it is made again.
  const photoChanged = useCallback(
    (id: string) => {
      const url = blurUrls.current.get(id)
      if (url) {
        URL.revokeObjectURL(url)
        blurUrls.current.delete(id)
      }
      setBlur((cur) => (cur?.id === id ? null : cur))
      setPhotoVersion((v) => v + 1)
      setEditVersion((v) => v + 1)
      setEditorVersion((v) => v + 1)
      rerender()
      // Select re-reads the new photo: drop the old embedding, and embed again if Select is open on it.
      segRef.current.drop(id)
      const m = modeRef.current
      const e = entries.current.get(id)
      const next = e?.result?.original
      if (m.view === 'edit' && m.tool === 'select' && next) segRef.current.prepare(id, next)
      // Compare's "before" is an image URL, not the bitmap: point it at the cleaned photo.
      if (!e || !next) return
      const c = document.createElement('canvas')
      c.width = next.width
      c.height = next.height
      c.getContext('2d')!.drawImage(next, 0, 0)
      c.toBlob(
        (b) => {
          c.width = c.height = 0
          if (!b || entries.current.get(id) !== e || e.result?.original !== next) return // a newer change owns it
          if (e.url) URL.revokeObjectURL(e.url)
          e.url = URL.createObjectURL(b)
          patch(id, { thumb: e.url })
          rerender()
        },
        'image/jpeg',
        0.92,
      )
    },
    [patch],
  )

  // A step let go of by a later push no longer needs the photo size that can't be reached any more.
  const dropStep = useCallback((s: Step, side: 'undone' | 'trimmed') => {
    if (s.kind !== 'upscale') return
    if (side === 'undone') s.after.result.original.close()
    else s.before.result.original.close()
  }, [])

  // Puts another size of the photo (and its mask) in place; face and select data are in photo pixels.
  const swap = useCallback((id: string, e: Entry, result: Result, edited: Mask | undefined) => {
    e.result = result
    e.edited = edited
    segRef.current.drop(id)
    const ui = uiRef.current
    if (ui.view === 'edit' && ui.tool === 'select' && ui.selected === id) segRef.current.prepare(id, result.original)
    faceRef.current.forget(id)
    setEditVersion((v) => v + 1)
    setEditorVersion((v) => v + 1)
    rerender()
  }, [])

  // The only place the upscaler is asked to run: a tap on Upscale (or Try again).
  const startUpscale = useCallback(() => {
    const id = selected
    const e = id ? entries.current.get(id) : undefined
    const before = e?.result
    if (!id || !e || !before || !canUpscale(before) || upRef.current.busy) return
    // The photo is locked while it is changing: a clean-up (or its undo) on it must land first.
    if (fillingRef.current === id || stepping.current) return
    const src = before.original
    upRef.current
      .upscale(id, before.original, before.mask, !!before.colors, gpu)
      .then(({ image, mask, colors }) => {
        // The photo was removed, or undo or Start over changed it meanwhile: this size is not wanted.
        // A clean-up (or its undo) swaps the bitmap in place, so compare it too.
        if (entries.current.get(id) !== e || e.result !== before || before.original !== src) return image.close()
        const after: Result = {
          ...before,
          original: image,
          mask,
          colors,
          raw: undefined,
          // Clean-ups made before an upscale are taken back by undoing the upscale, not by Reset.
          pristine: undefined,
          upscaledFrom: { width: before.original.width, height: before.original.height },
        }
        // The mask as it is now, so strokes made while this ran are kept.
        const editedBefore = e.edited
        const editedAfter = editedBefore ? scaleMask(editedBefore, image.width, image.height) : undefined
        swap(id, e, after, editedAfter)
        photoChanged(id)
        push(
          e.history,
          {
            kind: 'upscale',
            before: { result: before, edited: editedBefore },
            after: { result: after, edited: editedAfter },
          },
          dropStep,
        )
      })
      .catch(() => {}) // the hook's error state shows it
  }, [selected, swap, dropStep, photoChanged, gpu])

  const onStroke = useCallback(
    (p: MaskPatch) => {
      const e = selected ? entries.current.get(selected) : undefined
      if (!e) return
      push(e.history, { kind: 'mask', patch: p }, dropStep)
      setEditVersion((v) => v + 1)
    },
    [selected, dropStep],
  )

  const onClean = useCallback(
    async (hole: Uint8ClampedArray) => {
      if (fillingRef.current) return
      const id = selected
      const e = id ? entries.current.get(id) : undefined
      const r = e?.result
      const m = e?.edited ?? r?.mask
      if (!id || !e || !r || !m) return
      // The photo is locked while an upscale replaces it.
      if (upRef.current.busy === id) return
      const src = r.original
      const crop = cropForFill(src, hole, m.width, m.height)
      if (!crop) return
      fillingRef.current = id
      setFilling(id)
      setCleanFailed(false)
      try {
        const out = await inpaintRef.current.fill(crop.image, crop.hole, crop.mw, crop.mh)
        // The image was removed, or an upscale (or its undo) replaced the photo meanwhile: drop this fill.
        if (entries.current.get(id) !== e || e.result !== r || r.original !== src) return
        const photo = src
        const patch = pasteFill(photo, crop, out)
        const next = await applyPhotoPatch(photo, patch, 'after')
        if (entries.current.get(id) !== e || e.result !== r || r.original !== src) return
        // The old bitmap is never closed: an export in flight may still draw it.
        // Reset edits goes back to the photo as it was before the first clean-up.
        r.pristine ??= src
        r.original = next
        push(e.history, { kind: 'photo', patch })
        photoChanged(id)
      } catch {
        if (inpaintRef.current.status === 'ready') setCleanFailed(true)
      } finally {
        fillingRef.current = null
        setFilling(null)
      }
    },
    [selected, photoChanged],
  )

  // A failed-fill note belongs to the tool: leaving it clears it.
  useEffect(() => {
    setCleanFailed(false)
  }, [tool, selected])

  // Select needs the photo read once; start as soon as the tool is open on a ready image.
  useEffect(() => {
    if (view !== 'edit' || tool !== 'select' || !selected) return
    const r = entries.current.get(selected)?.result
    if (r) segRef.current.prepare(selected, r.original)
  }, [view, tool, selected, selectedDone])

  // A tap marker belongs to one image and one tool.
  useEffect(() => {
    setTapPoint(null)
  }, [selected, view, tool])

  const onTap = useCallback(
    (p: { x: number; y: number }) => {
      if (tapPoint || !selected) return
      const id = selected
      const e = entries.current.get(id)
      const m = e?.edited
      if (!e || !m) return
      const seq = ++tapSeq.current
      setTapPoint(p)
      segRef.current
        .decode(id, p.x, p.y, m.width, m.height)
        .then((s) => {
          if (!s || entries.current.get(id) !== e || e.edited !== m) return
          const patch = applyPick(m.data, m.width, s, pick)
          if (!patch) return
          push(e.history, { kind: 'mask', patch }, dropStep)
          setEditVersion((v) => v + 1)
          setEditorVersion((v) => v + 1)
        })
        .catch(() => {})
        .finally(() => {
          if (tapSeq.current === seq) setTapPoint(null) // a newer tap owns the marker now
        })
    },
    [tapPoint, selected, pick, dropStep],
  )

  // A Strength drag is many ticks but one history step: it lands 400 ms after the last tick (Israel delegated, 2026-11-21).
  const matchRef = useRef(match)
  matchRef.current = match
  const matchGesture = useRef<{ id: string; from: Match; to: Match; timer: number } | null>(null)
  const flushMatch = useCallback(() => {
    const g = matchGesture.current
    if (!g) return
    window.clearTimeout(g.timer)
    matchGesture.current = null
    const e = entries.current.get(g.id)
    if (e?.result && matchKey(g.from) !== matchKey(g.to)) {
      push(e.history, { kind: 'match', from: g.from, to: g.to }, dropStep)
      rerender() // the timer changes no state, so the undo button needs a nudge
    }
  }, [dropStep])

  // Leaving an image settles a pending drag on the image it was made on.
  useEffect(() => flushMatch, [selected, flushMatch])

  const stepHistory = useCallback(
    async (dir: 'undo' | 'redo') => {
      if (fillingRef.current || stepping.current) return
      flushMatch()
      const id = selected
      const e = id ? entries.current.get(id) : undefined
      if (!id || !e?.result) return
      // The photo is locked while an upscale replaces it.
      if (upRef.current.busy === id) return
      const step = (dir === 'undo' ? undo : redo)(e.history)
      if (!step) return
      if (step.kind === 'photo') {
        stepping.current = true
        try {
          const r = e.result,
            src = r.original
          const next = await applyPhotoPatch(src, step.patch, dir === 'undo' ? 'before' : 'after')
          // The image was removed, or another change replaced the photo meanwhile: drop this step's bitmap.
          if (entries.current.get(id) !== e || e.result !== r || r.original !== src) return next.close()
          r.original = next
          photoChanged(id)
        } finally {
          stepping.current = false
        }
        return
      }
      if (step.kind === 'fill') {
        setFill(dir === 'undo' ? step.from : step.to)
      } else if (step.kind === 'match') {
        setMatch(dir === 'undo' ? step.from : step.to)
      } else if (step.kind === 'upscale') {
        const s = dir === 'undo' ? step.before : step.after
        swap(id, e, s.result, s.edited)
        photoChanged(id)
      } else if (e.edited) {
        if (step.kind === 'mask')
          applyPatch(e.edited.data, e.edited.width, step.patch, dir === 'undo' ? 'before' : 'after')
        else if (step.kind === 'reset') {
          e.edited.data.set(dir === 'undo' ? step.before : step.after)
          if (step.photo) {
            e.result.original = dir === 'undo' ? step.photo.before : step.photo.after
            photoChanged(id)
          }
        }
        setEditVersion((v) => v + 1)
        setEditorVersion((v) => v + 1)
      }
      rerender()
    },
    [selected, swap, photoChanged, flushMatch],
  )

  const changeMatch = useCallback(
    (next: Match) => {
      const cur = matchRef.current
      matchRef.current = next
      setMatch(next)
      if (!selected || !entries.current.get(selected)?.result) return
      if (next.strength !== cur.strength) {
        const g = matchGesture.current
        if (g) window.clearTimeout(g.timer)
        matchGesture.current = {
          id: selected,
          from: g ? g.from : cur,
          to: next,
          timer: window.setTimeout(flushMatch, 400),
        }
      } else if (next.on !== cur.on) {
        flushMatch()
        const e = entries.current.get(selected)!
        push(e.history, { kind: 'match', from: cur, to: next }, dropStep)
      }
    },
    [selected, flushMatch, dropStep],
  )

  const changeFill = useCallback(
    (next: string | null) => {
      const e = selected ? entries.current.get(selected) : undefined
      // The custom colour picker fires onCustom and onFill together, on every drag tick: not history.
      if (e?.result && next !== fill && !fromPicker.current)
        push(e.history, { kind: 'fill', from: fill, to: next }, dropStep)
      setFill(next)
    },
    [selected, fill, dropStep],
  )

  const changeCustom = useCallback((hex: string) => {
    fromPicker.current = true
    queueMicrotask(() => {
      fromPicker.current = false
    })
    setCustom(hex)
  }, [])

  const changeFillRef = useRef(changeFill)
  changeFillRef.current = changeFill

  // Opens a picture from the files as a background; HEIC works and a huge one is shrunk, as for photos.
  const pickImage = useCallback(async (file: File | undefined) => {
    if (!file) return
    const gen = imageGen.current
    try {
      const d = await decodeImage(file)
      if (gen !== imageGen.current) {
        d.bitmap.close()
        URL.revokeObjectURL(d.url)
        return
      }
      const id = `image:${++imageSeq.current}`
      images.current.set(id, d.bitmap)
      imageUrlRef.current.set(id, d.url)
      setImageUrls(new Map(imageUrlRef.current))
      setLastImage(id)
      changeFillRef.current(id)
    } catch {
      setNotice(`${file.name} isn't a picture Cameo can open.`)
    }
  }, [])

  const resetEdits = useCallback(() => {
    const e = selected ? entries.current.get(selected) : undefined
    // Like Undo and Redo, it waits out a running clean-up fill and an upscale.
    if (!e?.result || !e.edited || fillingRef.current || stepping.current || upRef.current.busy === selected) return
    const r = e.result
    const before = new Uint8ClampedArray(e.edited.data)
    const after = new Uint8ClampedArray(r.mask.data)
    e.edited.data.set(after)
    // Reset edits also takes back clean-ups (Israel delegated, 2026-11-21). The bitmaps are never closed: history and pristine hold them.
    let photo: { before: ImageBitmap; after: ImageBitmap } | undefined
    if (r.pristine && r.original !== r.pristine) {
      photo = { before: r.original, after: r.pristine }
      r.original = r.pristine
      photoChanged(selected!)
    }
    push(e.history, { kind: 'reset', before, after, photo }, dropStep)
    setEditVersion((v) => v + 1)
    setEditorVersion((v) => v + 1)
  }, [selected, dropStep, photoChanged])

  // Keyboard: undo/redo in both views; tools, brush size, zoom and hold-Space-for-original in Edit.
  const onKey = useRef<(e: KeyboardEvent, down: boolean) => void>(() => {})
  onKey.current = (e, down) => {
    if (howOpen.current || shortcutsOpen) return
    const t = e.target as HTMLElement | null
    // Letting go of Space ends the peek wherever the keyup lands (focus may have moved since).
    if (e.key === ' ' && !down) setShowOriginal(false)
    if (t) {
      const typing =
        t instanceof HTMLTextAreaElement ||
        t.isContentEditable ||
        (t instanceof HTMLInputElement && ['text', 'color', 'number'].includes(t.type))
      if (typing) return
    }
    if (down && e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      setShortcutsOpen(true)
      return
    }
    if (!hasResult) return
    const editing = view === 'edit'
    if (e.key === ' ') {
      // Space on a focused control activates it (on keyup for buttons): leave it be.
      if (!editing || isActivatable(t)) return
      e.preventDefault()
      if (down && !e.repeat) setShowOriginal(true)
      return
    }
    if (!down) return
    const mod = e.ctrlKey || e.metaKey
    const key = e.key.toLowerCase()
    if (mod && !e.altKey && key === 'z') {
      e.preventDefault()
      stepHistory(e.shiftKey ? 'redo' : 'undo')
      return
    }
    if (mod && !e.altKey && !e.shiftKey && key === 'y') {
      e.preventDefault()
      stepHistory('redo')
      return
    }
    // Save: always swallow the browser's Save page dialog.
    if (mod && !e.altKey && !e.shiftKey && key === 's') {
      e.preventDefault()
      if (current?.result) void save()
      return
    }
    if (mod || e.altKey) return
    // Previous / next picture in the queue; arrows stay with radios, sliders and selects.
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.shiftKey) {
      if (t?.closest('[role="radiogroup"], input[type="range"], select')) return
      const i = items.findIndex((it) => it.id === selected)
      const next = items[i + (e.key === 'ArrowRight' ? 1 : -1)]
      if (i >= 0 && next) setSelected(next.id)
      e.preventDefault()
      return
    }
    if (!editing) {
      if (key === 'e' && !e.shiftKey) {
        changeView('edit')
        e.preventDefault()
      }
      return
    }
    if (e.key === 'Escape') {
      changeView('compare')
      e.preventDefault()
      return
    }
    switch (key) {
      case 's':
        setTool('select')
        break
      case 'e':
        setTool('erase')
        break
      case 'r':
        setTool('restore')
        break
      case 'c':
        setTool('clean')
        break
      case 'v':
      case 'h':
        setTool('move')
        break
      case '[':
      case ']': {
        const dir = key === ']' ? 1 : -1
        setBrush((b) => {
          const d = Math.max(1, Math.round(b.size * 0.1))
          return { ...b, size: Math.min(200, Math.max(4, b.size + dir * d)) }
        })
        break
      }
      case '+':
      case '=':
        editorRef.current?.zoomIn()
        break
      case '-':
        editorRef.current?.zoomOut()
        break
      case '0':
        editorRef.current?.fit()
        break
      default:
        return
    }
    e.preventDefault()
  }
  useEffect(() => {
    const down = (e: KeyboardEvent) => onKey.current(e, true)
    const up = (e: KeyboardEvent) => onKey.current(e, false)
    const blur = () => setShowOriginal(false)
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
    }
  }, [])
  const showCompare =
    view === 'compare' && !!(current?.result && after?.id === selected && after.version === editVersion)
  // Edit → Compare: keep the editor (inert) on screen until the new PNG is ready, so the old cut-out never shows.
  const compareCatchingUp = view === 'compare' && !showCompare && !!current?.result && !!current.edited
  const reveal = !!selected && showCompare && !revealed.current.has(selected)
  useEffect(() => {
    if (showCompare && selected) revealed.current.add(selected)
  }, [showCompare, selected])

  // The framed render counts for the panel only once it matches everything picked now.
  const framedReady =
    framed !== null &&
    frame !== 'photo' &&
    framed.id === selected &&
    framed.fill === fill &&
    framed.version === editVersion &&
    framed.format === format &&
    framed.frame === frame &&
    framed.passport === passportId &&
    framed.shadow === shadowId &&
    framed.match === matchId
  const photoSize = current?.result
    ? { width: current.result.original.width, height: current.result.original.height }
    : null
  const faceList = faces?.list ?? null
  const fit = useMemo(() => {
    const r = current?.result
    if (frame !== 'passport' || !r) return null
    return passportFit(faceList, current.edited ?? r.mask, r.original.width, r.original.height, passportSize, fill)
    // `current.edited` changes with `editVersion`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frame, current, faceList, passportSize, fill, editVersion])

  const pending =
    (selectedItem?.state === 'processing' || selectedItem?.state === 'queued' ? selectedItem : undefined) ??
    items.find((i) => i.state === 'processing') ??
    items.find((i) => i.state === 'queued')
  // The first look fades only over its own image: anything else selected means it has nothing to fade over.
  useEffect(() => {
    if (fade && selected !== fade.id && items.some((i) => i.id === selected)) releaseLook(fade.id)
  }, [fade, selected, items, releaseLook])
  const fadeOver = showCompare && fade && fade.id === selected ? fade : null
  const hasItems = items.length > 0
  const failed = items.findLast((i) => i.state === 'error')

  return (
    <div className="app">
      {intake.picker}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>
      <input
        ref={imageInput}
        type="file"
        accept={ACCEPT_ATTR}
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = '' // so picking the same file again still fires
          void pickImage(file)
        }}
      />

      <header className="header">
        <a className="wordmark" href="/" aria-label="Cameo, start over">
          <Mark />
          Cameo
        </a>
        <div className="header__actions">
          {hasItems && (
            <>
              <StatusPill status={status} progress={progress} />
              <button type="button" className="button button--ghost" onClick={startOver} aria-label="Start over">
                <ResetIcon />
                <span className="hide-sm">Start over</span>
              </button>
              <button type="button" className="button button--quiet header__add" onClick={intake.open}>
                <UploadIcon />
                <span className="hide-sm">Add images</span>
              </button>
            </>
          )}
          {!how.isOpen && (
            <a
              className="button button--ghost"
              href="/how-it-works"
              onClick={(e) => {
                e.preventDefault()
                how.open()
              }}
              aria-label="How it works"
            >
              <InfoIcon />
              <span className="hide-sm">How it works</span>
            </a>
          )}
          <Appearance
            theme={theme.theme}
            mode={theme.mode}
            onMode={theme.setMode}
            accent={accent.accent}
            onAccent={accent.setAccent}
          />
        </div>
      </header>

      {how.isOpen && (
        <Suspense fallback={null}>
          <HowItWorks
            hasItems={hasItems}
            onClose={how.close}
            onChoose={() => {
              how.close()
              intake.open()
            }}
          />
        </Suspense>
      )}

      <div className="app__main" hidden={how.isOpen}>
        {notice && (
          <p className="notice" role="status">
            {notice === COPIED ? <CheckIcon width={16} height={16} /> : <AlertIcon width={16} height={16} />}
            {notice}
          </p>
        )}

        {!hasItems ? (
          <main className="empty">
            <div className={`sheet drop${intake.over ? ' drop--over' : ''}`}>
              <div className="drop__inner">
                <h1 className="empty__title">
                  Lift <span className="cutword">anything</span> off its background.
                </h1>
                <p className="empty__lede">
                  Drop images here, paste one, or choose from your files. It all happens on your device, so nothing is
                  uploaded.
                </p>
                <div className="empty__actions">
                  <button type="button" className="button button--primary button--lg" onClick={intake.open}>
                    <UploadIcon />
                    Choose images
                  </button>
                  <button
                    type="button"
                    className="button button--quiet button--lg only-touch"
                    onClick={intake.openCamera}
                  >
                    <CameraIcon />
                    Take a photo
                  </button>
                  <span className="empty__or">
                    or paste with <kbd>{isMac ? '⌘' : 'Ctrl'}</kbd> <kbd>V</kbd>
                  </span>
                </div>
                <p className="empty__formats">
                  <span className="nowrap">PNG, JPG, WebP, HEIC or AVIF</span> ·{' '}
                  <span className="nowrap">as many as you like</span>
                </p>
              </div>
              <ModelLine status={status} progress={progress} error={error} retrying={retrying} onRetry={retryLoad} />
            </div>
          </main>
        ) : null}

        {!hasItems ? (
          <footer className="footer">
            <span className="footer__item">
              <LockIcon width={14} height={14} />
              Your photos stay on this device
            </span>
            <span className="footer__dot" aria-hidden="true">
              ·
            </span>
            <a
              className="footer__link"
              href="/how-it-works"
              onClick={(e) => {
                e.preventDefault()
                how.open()
              }}
            >
              How it works
            </a>
            <span className="footer__dot" aria-hidden="true">
              ·
            </span>
            <a className="footer__link" href="https://github.com/mikelisrael/cameo" target="_blank" rel="noreferrer">
              Code on GitHub
            </a>
          </footer>
        ) : (
          <main className="workspace">
            <h1 className="sr-only">Cameo</h1>
            <section className="stage-col" aria-label="Preview">
              {current?.result && (
                <EditBar
                  view={view}
                  onView={changeView}
                  tool={tool}
                  onTool={setTool}
                  brush={brush}
                  onBrush={setBrush}
                  pick={pick}
                  onPick={setPick}
                  segState={seg.state}
                  segProgress={seg.progress}
                  onSegRetry={seg.retry}
                  canUndo={current.history.done.length > 0}
                  canRedo={current.history.undone.length > 0}
                  onUndo={() => stepHistory('undo')}
                  onRedo={() => stepHistory('redo')}
                  canReset={
                    !!current.edited &&
                    (isDirty(current.history) ||
                      (!!current.result?.pristine && current.result.original !== current.result.pristine))
                  }
                  onReset={resetEdits}
                  clean={{
                    status: inpaint.status,
                    progress: inpaint.progress,
                    known: inpaint.known,
                    filling: filling !== null,
                    failed: cleanFailed,
                    upscaling: up.busy === selected,
                  }}
                  onCleanRetry={inpaint.retry}
                />
              )}
              <div
                className="sheet stage"
                onContextMenu={(e) => {
                  // A held finger or pen is sliding or brushing, and keeps the browser's own behaviour.
                  const { pointerType } = e.nativeEvent as PointerEvent
                  if (selectedItem?.state !== 'done' || !current?.result) return
                  if (pointerType === 'touch' || pointerType === 'pen') return
                  e.preventDefault()
                  // The Menu key can report no position.
                  const r = e.currentTarget.getBoundingClientRect()
                  const atKeyboard = !e.clientX && !e.clientY
                  setMenu(
                    atKeyboard ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : { x: e.clientX, y: e.clientY },
                  )
                }}
              >
                {(view === 'edit' || compareCatchingUp) && current?.result && current.edited ? (
                  <Suspense
                    fallback={
                      <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
                        <Spinner />
                      </div>
                    }
                  >
                    <Editor
                      key={`${selected}:${current.edited.width}`}
                      ref={editorRef}
                      original={current.result.original}
                      mask={current.edited}
                      colors={current.result.colors}
                      fill={fill}
                      blurUrl={blurUrl}
                      imageUrls={imageUrls}
                      tool={tool}
                      brush={brush}
                      showOriginal={showOriginal}
                      onShowOriginal={setShowOriginal}
                      version={editorVersion}
                      onStroke={onStroke}
                      onTap={onTap}
                      onClean={onClean}
                      filling={filling !== null || up.busy === selected} // an upscale locks the photo too
                      pending={tapPoint}
                      still={view !== 'edit'}
                    />
                  </Suspense>
                ) : showCompare && current?.result && after ? (
                  <div className="fade-stack">
                    <Compare
                      key={selected}
                      before={current.url}
                      after={after.url}
                      width={current.result.original.width}
                      height={current.result.original.height}
                      reveal={reveal}
                      name={selectedItem?.name}
                    />
                    {fadeOver && (
                      <DraftFade key={fadeOver.id} look={fadeOver} onDone={() => releaseLook(fadeOver.id)} />
                    )}
                  </div>
                ) : selectedItem?.state === 'error' ? (
                  <Failure name={selectedItem.name} message={selectedItem.error} onRetry={intake.open} />
                ) : selectedItem?.state === 'done' && current?.result ? (
                  // Compare isn't ready yet: hold the first look (or the photo) where it will appear.
                  <div className="fade-stack">
                    {(() => {
                      const held = fade?.id === selected ? fade : null
                      const ratio = held?.ratio ?? current.result.original.width / current.result.original.height
                      return (
                        <div className="draft" style={{ '--ratio': ratio, aspectRatio: ratio } as CSSProperties}>
                          <img className="draft__img" src={held?.url ?? current.url} alt="" draggable={false} />
                        </div>
                      )
                    })()}
                  </div>
                ) : pending ? (
                  <Pending
                    item={pending}
                    status={status}
                    progress={progress}
                    look={look?.id === pending.id ? look : null}
                    retrying={retrying}
                    onRetry={retryLoad}
                  />
                ) : !selectedItem && failed ? (
                  // Nothing is selected (a failed photo is never auto-selected): show the latest failure.
                  <Failure name={failed.name} message={failed.error} onRetry={intake.open} />
                ) : null}
              </div>
              <Queue items={items} selected={selected} onSelect={setSelected} onRemove={remove} onAdd={intake.open} />
            </section>

            {current?.result ? (
              <Suspense
                fallback={
                  <aside className="panel panel--waiting">
                    <Spinner />
                  </aside>
                }
              >
                <Toolbar
                  fill={fill}
                  blurUrl={blurUrl}
                  imageUrls={imageUrls}
                  lastImage={lastImage}
                  onPickImage={() => imageInput.current?.click()}
                  custom={custom}
                  onFill={changeFill}
                  onCustom={changeCustom}
                  onDownload={save}
                  diagnostics={diagnostics}
                  timings={timings}
                  startupMs={startupMs}
                  draftMs={draftMs}
                  fellBack={fellBack}
                  onRetryGpu={retryGpu}
                  scaled={selectedItem?.scaled}
                  share={shareFiles}
                  format={format}
                  onFormat={setFormat}
                  frame={frame}
                  onFrame={setFrame}
                  passport={
                    fit && {
                      size: passportSize,
                      sheet: passportSheet,
                      issues: fit.issues,
                      guides: fit.guides,
                      sheetCount: fit.sheetCount,
                      finding: !faces || (!faces.list && !faces.failed),
                      failed: !!faces?.failed,
                    }
                  }
                  onPassportSize={setPassportSize}
                  onPassportSheet={setPassportSheet}
                  onPassportRetry={() => setFaceTry((n) => n + 1)}
                  shadow={shadow}
                  onShadow={setShadow}
                  match={match}
                  onMatch={changeMatch}
                  preview={framedReady ? framed.url : null}
                  outSize={
                    frame === 'photo' ? photoSize : framedReady ? { width: framed.width, height: framed.height } : null
                  }
                  webp={webp}
                  doneCount={doneCount}
                  onDownloadAll={saveAll}
                  onSticker={saveSticker}
                  zipping={zipping}
                  onShortcuts={() => setShortcutsOpen(true)}
                  upscale={
                    selected
                      ? {
                          offer: canUpscale(current.result),
                          gpu,
                          from: { width: current.result.original.width, height: current.result.original.height },
                          to: { width: current.result.original.width * 2, height: current.result.original.height * 2 },
                          state: up.busy === selected ? up.state : 'idle',
                          progress: up.progress,
                          tiles: up.busy === selected ? up.tiles : null,
                          elsewhere: !!up.busy && up.busy !== selected,
                          cleaning: filling === selected,
                          failed: up.state === 'error' || up.failedFor === selected,
                          upscaledFrom: current.result.upscaledFrom ?? null,
                          canUndo: (() => {
                            const last = current.history.done.at(-1)
                            return last?.kind === 'upscale' && last.after.result === current.result
                          })(),
                        }
                      : null
                  }
                  onUpscale={startUpscale}
                  onUpscaleRetry={() => {
                    up.retry()
                    startUpscale()
                  }}
                  onUpscaleUndo={() => stepHistory('undo')}
                />
              </Suspense>
            ) : (
              <aside className="panel panel--waiting">
                <p className="panel__hint">Background colours and the download appear here once a cut-out is ready.</p>
              </aside>
            )}
          </main>
        )}

        {menu && hasResult && !how.isOpen && (
          <ImageMenu
            x={menu.x}
            y={menu.y}
            format={format}
            share={shareFiles}
            onCopy={copyImage}
            onSave={save}
            onClose={closeMenu}
          />
        )}

        <Shortcuts open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} isMac={isMac} />

        {intake.over && (
          <div className="veil" aria-hidden="true">
            <div className="veil__frame">
              <DropMark className="veil__mark" />
              <p className="veil__title">Drop your images</p>
              <p className="veil__note">They stay on this device.</p>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function Mark() {
  return (
    <svg className="wordmark__mark" width="26" height="26" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="var(--ink)" />
      <rect
        x="6.5"
        y="6.5"
        width="15"
        height="15"
        rx="3.5"
        fill="none"
        stroke="var(--paper)"
        strokeWidth="1.6"
        strokeDasharray="2.6 2.2"
      />
      <circle cx="19.5" cy="19.5" r="6.5" fill="var(--accent)" />
    </svg>
  )
}

function StatusPill({ status, progress }: { status: Status; progress: number }) {
  const setup = status === 'idle' || status === 'loading'
  return (
    <span className="pill" data-status={status}>
      <span className="pill__dot" />
      {setup ? (
        <SetupText progress={progress} />
      ) : status === 'processing' ? (
        'Working'
      ) : status === 'error' ? (
        "Couldn't start"
      ) : (
        'Ready'
      )}
    </span>
  )
}

/** The model's files download once; after that (or from the cache) it still takes a moment to start. */
function SetupText({ progress, download }: { progress: number; download?: boolean }) {
  if (progress >= 1) return <>Starting up…</>
  return (
    <>
      Setting up{download ? ' · one-time download' : ''}{' '}
      <span className="mono model__pct">{Math.round(progress * 100)}%</span>
    </>
  )
}

function ModelLine({
  status,
  progress,
  error,
  retrying,
  onRetry,
}: {
  status: Status
  progress: number
  error: string | null
  retrying: { attempt: number; of: number } | null
  onRetry: () => void
}) {
  if (status === 'error') {
    return (
      <div className="model model--error" role="alert">
        <AlertIcon width={16} height={16} />
        <span className="model__text">
          The background remover couldn't load{error ? ` (${error})` : ''}. Check your connection, then try again.
        </span>
        <button type="button" className="button button--quiet button--sm" onClick={onRetry}>
          Try again
        </button>
      </div>
    )
  }
  if (status === 'idle' || status === 'loading') {
    return (
      <div className="model">
        <span className="model__text">
          {retrying ? (
            <>
              <Spinner /> Connection dropped. Trying again ({retrying.attempt} of {retrying.of})…
            </>
          ) : (
            <SetupText progress={progress} download />
          )}
        </span>
        <span
          className="bar"
          role="progressbar"
          aria-label="Setting up"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
        >
          <span className="bar__fill" style={{ transform: `scaleX(${Math.max(0.02, progress)})` }} />
        </span>
      </div>
    )
  }
  return (
    <div className="model model--ready">
      <span className="model__live" aria-hidden />
      <span className="model__text">Ready. Next time it starts without the download.</span>
    </div>
  )
}

function Pending({
  item,
  status,
  progress,
  look,
  retrying,
  onRetry,
}: {
  item: Item
  status: Status
  progress: number
  look: Look | null
  retrying: { attempt: number; of: number } | null
  onRetry: () => void
}) {
  const waiting = status === 'idle' || status === 'loading'
  return (
    <div className="pending">
      {look ? (
        <div className="draft" style={{ '--ratio': look.ratio, aspectRatio: look.ratio } as CSSProperties}>
          <img className="draft__img" src={look.url} alt="" draggable={false} />
        </div>
      ) : (
        <div className="pending__frame">
          <img className="pending__img" src={item.thumb} alt="" draggable={false} />
          <span className="pending__scan" aria-hidden="true" />
        </div>
      )}
      <p className="pending__caption">
        {status === 'error' ? (
          <>
            <AlertIcon width={16} height={16} />
            The background remover couldn't load.
            <button type="button" className="button button--quiet button--sm" onClick={onRetry}>
              Try again
            </button>
          </>
        ) : retrying ? (
          <>
            <Spinner />
            Connection dropped. Trying again ({retrying.attempt} of {retrying.of})…
          </>
        ) : (
          <>
            <Spinner />
            {waiting ? (
              <SetupText progress={progress} />
            ) : item.state === 'queued' ? (
              'Waiting its turn…'
            ) : look ? (
              'Sharpening edges…'
            ) : (
              'Removing background…'
            )}
          </>
        )}
      </p>
    </div>
  )
}

/** The first look, laid over the sharp cut-out and faded away; with reduced motion it just goes. */
function DraftFade({ look, onDone }: { look: Look; onDone: () => void }) {
  const [out, setOut] = useState(false)
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return onDone()
    const frame = requestAnimationFrame(() => requestAnimationFrame(() => setOut(true)))
    return () => cancelAnimationFrame(frame)
    // `onDone` is a new function each render; it is only called once, when the fade ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <div
      className={`draft draft--fade${out ? ' draft--out' : ''}`}
      style={{ '--ratio': look.ratio, aspectRatio: look.ratio } as CSSProperties}
      aria-hidden="true"
      onTransitionEnd={onDone}
    >
      <img className="draft__img" src={look.url} alt="" draggable={false} />
    </div>
  )
}

function Failure({ name, message, onRetry }: { name?: string; message?: string; onRetry: () => void }) {
  return (
    <div className="failure" role="alert">
      <span className="failure__icon">
        <AlertIcon width={22} height={22} />
      </span>
      <p className="failure__title">Couldn't cut out {name ?? 'that image'}</p>
      <p className="failure__text">{message ? `${message}. ` : ''}Try another image, or a smaller copy of this one.</p>
      <button type="button" className="button button--quiet" onClick={onRetry}>
        Choose another image
      </button>
    </div>
  )
}
