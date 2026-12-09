import { useMotionValue } from "motion/react"
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { onLayersChange } from "../3D/layers"
import { releaseSnapshot } from "../3D/main"
import { watchFrames } from "./frames"
import { LAYER_ATTRIBUTE, onMediaChange, type Snapshot, snapshot } from "./snapshot"

/**
 * React hook to handle async initializers
 * @param asyncfn Async initializer function, this only gets called once
 * @returns null while the promise is not yet resolved (or has rejected), and T once fullfilled
 */
export function useAwait<T>(asyncfn: () => Promise<T>): T | null {
  const [data, setData] = useState<T | null>(null)
  useEffect(() => {
    void asyncfn()
      .then(setData)
      .catch(() => setData(null))
  }, [])
  return data
}

/** How long after a capture with new images it is taken again, see `fresh` of the snapshot */
const RETAKE_MS = 400
/** How long to wait after an image or a font loads before capturing, so a burst of them is captured once */
const LOAD_SETTLE_MS = 150
/** How long to wait after an animation starts before capturing, so the ones that start together are captured once */
const ANIMATION_SETTLE_MS = 50
/** What is left out of the picture: an animation there changes nothing in it */
const NOT_IN_PICTURE = `[glass-ignore], [${LAYER_ATTRIBUTE}]`

/**
 * Resolves after the next frame has been drawn. Almost every step of a capture resolves as a microtask, so captures
 * taken one after the other would never let the page draw a frame: there is one between them, which keeps a resize
 * at full frame rate with a capture on most frames.
 */
const afterNextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))

/**
 *  # usePageSnapshot
 * React hook to capture the page, and capture it again when it changes.
 *
 * The page is captured again when `deps` or `blur` change, when it changes size, when an image or a font
 * finishes loading, since the capture before it was taken without them, and when an element becomes an animated
 * layer (`glass-layer`) or stops being one.
 *
 * ### Note
 * One capture runs at a time: whatever asks for one while it runs gets a single capture after it, a frame later. So
 * while the page keeps changing (a window being resized) it is captured about once a frame, and each one is shown,
 * since it is newer than the one on screen.
 *
 * @param deps The dependency array for the picture to be considered out of date, passed to {@link useEffect}
 * @param blur Blur amount for the picture
 * @param enabled When false nothing is captured, which is the expensive part, and there is no picture
 * @returns The current picture of the page, or null if not yet captured
 */
export function usePageSnapshot(deps: unknown[] = [], blur: number = 0, enabled: boolean = true): Snapshot | null {
  const [picture, setPicture] = useState<Snapshot | null>(null)
  const blurRef = useRef(blur)
  blurRef.current = blur

  const capturer = useMemo(() => {
    const state = {
      on: false,
      running: false,
      /** Something asked for a capture while one was running */
      again: false,
      /** The size of the page when it was last captured: a ResizeObserver reports it once when it starts, as a change */
      size: "",
    }
    /**
     * The animations of the page when it was last captured, which it shows as they end (see `snapshot`): one of them
     * that starts after it (a message of a list that pops in a moment after the one before) is already in it
     */
    let pictured = new WeakSet<Animation>()
    let timer: ReturnType<typeof setTimeout> | undefined

    /** Captures the page after `ms`, or after the last of the calls that come in the meantime */
    const schedule = (ms = 0) => {
      if (!state.on) return
      clearTimeout(timer)
      timer = setTimeout(() => void run(), ms)
    }

    const run = async () => {
      if (state.running) {
        state.again = true
        return
      }
      state.running = true
      do {
        state.again = false
        state.size = pageSize()
        // read as the page is copied, and the glass's only once the picture is: a capture that fails leaves the glass
        // the picture it had, without the animations of this one, which start a capture again when they start
        const animations = new WeakSet(document.getAnimations())
        try {
          const next = await snapshot(blurRef.current)
          // a capture that ended after the glass was turned off is thrown away
          if (state.on) {
            setPicture(next)
            pictured = animations
          } else releaseSnapshot(next)
          // one with an image no capture had before is taken again, in case WebKit drew it before decoding it, and
          // one where an image failed to load, to ask for it again
          if (next.fresh) schedule(RETAKE_MS)
        } catch {
          /* the page couldn't be drawn, the glass keeps the picture it had */
        }
        if (state.again) await afterNextFrame()
      } while (state.again && state.on)
      state.running = false
    }

    return {
      schedule,
      /**
       * An animation started: an entrance (an element shown once it scrolls into view) changes how the page looks
       * without changing its size, and the picture showed it as it was before. The picture shows every animation as it
       * ends, so it is taken again as soon as one starts, unless the last one was taken with it already there.
       */
      animationStarted(e: AnimationEvent) {
        const target = e.target
        if (!(target instanceof Element) || target.closest(NOT_IN_PICTURE)) return
        // with the ones of its ::before and ::after, which are its own only as part of its subtree
        const started = target
          .getAnimations({ subtree: true })
          .some(
            (a) =>
              a instanceof CSSAnimation &&
              a.animationName === e.animationName &&
              a.effect instanceof KeyframeEffect &&
              a.effect.target === target &&
              !pictured.has(a)
          )
        if (started) schedule(ANIMATION_SETTLE_MS)
      },
      resized() {
        if (pageSize() !== state.size) schedule()
      },
      start() {
        state.on = true
        schedule()
      },
      stop() {
        state.on = false
        clearTimeout(timer)
        state.size = ""
      },
    }
  }, [])

  useEffect(() => {
    if (!enabled) {
      setPicture(null)
      return
    }
    capturer.start()
    const observer = new ResizeObserver(() => capturer.resized())
    observer.observe(document.documentElement)
    // a load event doesn't bubble, but it can be caught on its way down
    const loaded = (e: Event) => {
      if (e.target instanceof HTMLImageElement) capturer.schedule(LOAD_SETTLE_MS)
    }
    const fontsLoaded = () => capturer.schedule(LOAD_SETTLE_MS)
    const animated = (e: AnimationEvent) => capturer.animationStarted(e)
    document.addEventListener("load", loaded, true)
    document.addEventListener("animationstart", animated, true)
    document.fonts.addEventListener("loadingdone", fontsLoaded)
    // the page restyled by a media query (the device's theme) looks different at the same size
    const stopMedia = onMediaChange(() => capturer.schedule())
    // a layer that comes or goes is left out of the picture, or back in it, and what is in front of them with it
    const stopLayers = onLayersChange(() => capturer.schedule())
    return () => {
      stopLayers()
      capturer.stop()
      observer.disconnect()
      document.removeEventListener("load", loaded, true)
      document.removeEventListener("animationstart", animated, true)
      document.fonts.removeEventListener("loadingdone", fontsLoaded)
      stopMedia()
    }
  }, [capturer, enabled])

  useEffect(() => capturer.schedule(), [capturer, blur, ...deps])

  // a picture is the whole page, so the one that was replaced has to be freed, or each capture leaves one on the GPU
  useEffect(
    () => () => {
      if (picture) releaseSnapshot(picture)
    },
    [picture]
  )

  return picture
}

const pageSize = () => `${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}`

/**
 * The rectangle of an element as it is drawn (transforms included), and the size of its box before them: the
 * canvas of a glass has the second and draws the first.
 */
export type GlassBounds = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly left: number
  readonly layoutWidth: number
  readonly layoutHeight: number
}

const boundsOf = (rect: DOMRect, layoutWidth: number, layoutHeight: number): GlassBounds => ({
  x: rect.x,
  y: rect.y,
  width: rect.width,
  height: rect.height,
  top: rect.top,
  right: rect.right,
  bottom: rect.bottom,
  left: rect.left,
  layoutWidth,
  layoutHeight,
})

const sameRect = (a: GlassBounds, b: DOMRect) =>
  Math.abs(a.x - b.x) < 0.01 &&
  Math.abs(a.y - b.y) < 0.01 &&
  Math.abs(a.width - b.width) < 0.01 &&
  Math.abs(a.height - b.height) < 0.01

/**
 * # useMotionBounds
 * Custom hook to track the bounding rectangle of a DOM element using motion values.
 *
 * Having the bounds as motion values allows for smooth animations without constant re-renders.
 *
 * The rectangle is where the element is drawn, transforms included. Only the 3D glass, which `watch`es it, needs where
 * that is: a transform (a press, a transition, an animation) moves it without an event, so it is read on every frame
 * then, and only changes when it moved. Otherwise it is read when the element changes size, which is all the CSS glass
 * needs of it: following the scroll as well read the rectangle of every CSS glass on the page on every scroll event.
 *
 * _The DOM is the biggest threat to performance yet again_
 *
 * @param watch Read the rectangle on every frame. Costs a read of it per frame, so only for what is being drawn.
 * @return A tuple containing:
 *   - A ref to be attached to the target DOM element.
 *   - A MotionValue representing the bounding rectangle of the element.
 */
export function useMotionBounds(watch = false) {
  const motionValues = useMotionValue<GlassBounds>({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    layoutWidth: 0,
    layoutHeight: 0,
  })
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const update = () => {
      if (ref.current) {
        motionValues.set(
          boundsOf(ref.current.getBoundingClientRect(), ref.current.offsetWidth, ref.current.offsetHeight)
        )
      }
    }
    update()
    // while it is watched every frame reads it, and the observer would only read it again
    if (watch || !ref.current) return
    const observer = new ResizeObserver(update)
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [ref.current, watch])

  useEffect(() => {
    if (!watch) return
    return watchFrames(() => {
      const el = ref.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (sameRect(motionValues.get(), rect)) return
      const bounds = boundsOf(rect, el.offsetWidth, el.offsetHeight)
      return () => motionValues.set(bounds)
    })
  }, [watch, motionValues])

  return [ref, motionValues] as const
}

/**
 * # useIncreasedContrast
 * Simple hook to detect if the user has requested increased contrast.
 *
 * @returns true if the user has set a preference for increased contrast
 */
export function useIncreasedContrast() {
  const [increasedContrast, setIncreasedContrast] = useState(false)

  useLayoutEffect(() => {
    const mq = window.matchMedia("(prefers-contrast: more)")
    setIncreasedContrast(mq.matches)

    const handleChange = (event: MediaQueryListEvent) => {
      setIncreasedContrast(event.matches)
    }

    mq.addEventListener("change", handleChange)
    return () => {
      mq.removeEventListener("change", handleChange)
    }
  }, [])

  return increasedContrast
}

/**
 * # useComputedStyle
 *
 * React hook to compute a value based on the computed style of a DOM element, again whenever the element resizes.
 *
 * @param transform callback function to create a value from the computed style of the element
 * @returns a tuple, with a ref for the element whose style needs to be referenced and the transformed value
 */
export function useComputedStyle<T extends HTMLElement, R>(transform: (style: CSSStyleDeclaration) => R) {
  const ref = useRef<T | null>(null)
  const [computed, setComputed] = useState<R | null>(null)
  const latest = useRef(transform)
  latest.current = transform

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    // read again when the element resizes, as a percentage resolves against its size. The state is kept when the
    // result is the same, so a resize that changes nothing renders nothing
    const read = () => {
      const result = latest.current(window.getComputedStyle(el))
      setComputed((prev) => (prev && JSON.stringify(prev) === JSON.stringify(result) ? prev : result))
    }
    read()
    const observer = new ResizeObserver(read)
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref.current])

  return [ref, computed] as const
}

/**
 * # useInView
 * Tells whether an element is on the screen, or about to be.
 *
 * Each 3D glass is a WebGL context and a render loop, so glass that is far off screen
 * shouldn't have one. It starts as not in view, so nothing is built before it is seen.
 *
 * @param ref The element to watch
 * @param rootMargin How far past the screen counts as in view, to be ready before a scroll gets there
 * @returns true while the element is within the margin of the screen
 */
export function useInView(ref: RefObject<Element | null>, rootMargin = "200px") {
  const [inView, setInView] = useState(false)

  useEffect(() => {
    const element = ref.current
    if (!element) return
    if (typeof IntersectionObserver === "undefined") {
      setInView(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        // the last entry is where the element stands now
        const entry = entries[entries.length - 1]
        if (entry) setInView(entry.isIntersecting)
      },
      { rootMargin }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, rootMargin])

  return inView
}
