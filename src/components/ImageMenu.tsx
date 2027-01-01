import { useEffect, useLayoutEffect, useRef } from 'react'
import { LABEL, type Format } from '../lib/compose'
import { CopyIcon, DownloadIcon, ShareIcon } from './icons'

/** The menu's least distance from a window edge. */
const EDGE = 8

type Props = {
  /** Where it was asked for, in viewport pixels. */
  x: number
  y: number
  format: Format
  /** The save button hands the picture to the share sheet. */
  share: boolean
  onCopy: () => void
  onSave: () => void
  onClose: () => void
}

/** The right-click menu of the finished picture. It is open for as long as it is mounted. A manual
 * popover: macOS and Linux raise contextmenu on press, and the release would light-dismiss an auto one. */
export function ImageMenu({ x, y, format, share, onCopy, onSave, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const menu = ref.current!
    const before = document.activeElement
    menu.showPopover()
    return () => {
      // Focus that has since moved elsewhere stays where it is.
      const held = menu.contains(document.activeElement) || document.activeElement === document.body
      if (held && before instanceof HTMLElement) before.focus({ preventScroll: true })
    }
  }, [])

  // Measured once shown; offsetWidth is not changed by the entrance transform.
  useLayoutEffect(() => {
    const menu = ref.current!
    const { clientWidth, clientHeight } = document.documentElement
    menu.style.left = `${Math.max(EDGE, Math.min(x, clientWidth - menu.offsetWidth - EDGE))}px`
    menu.style.top = `${Math.max(EDGE, Math.min(y, clientHeight - menu.offsetHeight - EDGE))}px`
    menu.querySelector('button')!.focus({ preventScroll: true })
  }, [x, y])

  useEffect(() => {
    const menu = ref.current!
    // Captured on window, so no key reaches the app's shortcuts while the menu is open.
    const onKey = (e: KeyboardEvent) => {
      // Save stays a shortcut.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') return
      e.stopPropagation()
      if (e.key === 'Tab') return onClose()
      const buttons = [...menu.querySelectorAll('button')]
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const next = {
        ArrowDown: (i + 1) % buttons.length,
        ArrowUp: (i <= 0 ? buttons.length : i) - 1,
        Home: 0,
        End: buttons.length - 1,
      }[e.key]
      if (e.key === 'Escape') onClose()
      else if (next !== undefined) buttons[next].focus()
      else return
      e.preventDefault()
    }
    const onPointerDown = (e: PointerEvent) => {
      if (!menu.contains(e.target as Node)) onClose()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('scroll', onClose, true)
    window.addEventListener('resize', onClose)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('scroll', onClose, true)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])

  // The action runs first, inside the click, which the clipboard and the share sheet both require.
  const choose = (action: () => void) => () => {
    action()
    onClose()
  }

  return (
    <div
      ref={ref}
      popover="manual"
      className="image-menu"
      role="menu"
      aria-label="Image"
      onContextMenu={(e) => e.preventDefault()}
    >
      <button type="button" role="menuitem" className="image-menu__item" onClick={choose(onCopy)}>
        <CopyIcon width={16} height={16} />
        Copy image
      </button>
      <button type="button" role="menuitem" className="image-menu__item" onClick={choose(onSave)}>
        {share ? <ShareIcon width={16} height={16} /> : <DownloadIcon width={16} height={16} />}
        {share ? 'Save or share' : `Download ${LABEL[format]}`}
      </button>
    </div>
  )
}
