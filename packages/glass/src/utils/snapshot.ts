// A picture of the page, for the glass to bend.
//
// It is drawn the way html-to-image did it, as an SVG image of a copy of the page, but the copy is styled differently.
// html-to-image wrote the computed style of every element on its copy, which in Chrome (it gives no computed cssText)
// is ~580 properties read one at a time per element: ~150ms of frozen page on the demo, and it grows with the page.
// Here the copy keeps its classes and gets the page's own stylesheets, so the browser styles it the way it styles the
// page, and what is left is a clone and a serialization.
//
// What the picture sees differently from the page, and what is done about it:
//   - an SVG image loads nothing, so images, fonts and the other urls are inlined as data urls (fetched once, kept)
//   - its viewport is the whole page, so viewport units are turned into px first, and <html> is given its width
//   - its `:root` is the <svg>, so rules on `:root` are made to match the copy of <html> too
//   - scripts don't run in it, so <noscript> would show and is taken out
//   - what the page draws by itself (canvas, video, iframes) and the scroll of inner scrollers aren't in it

const XHTML_NS = "http://www.w3.org/1999/xhtml"
const SVG_NS = "http://www.w3.org/2000/svg"

export type Snapshot = {
  /** The picture, which is smaller than the page where the page is bigger than a texture can be */
  canvas: HTMLCanvasElement
  /** The size of the page it shows, in CSS px */
  width: number
  height: number
  /**
   * It has a resource in it (an image, a font) that no picture had before, or one failed to load and will be asked for
   * again. WebKit can draw an SVG image before the images in it are decoded, and leave them out, and the network of a
   * page that is loading can fail: a picture like this one is worth taking again a moment later.
   */
  fresh: boolean
  /**
   * Where the page has animated layers (`glass-layer`): the same page with the backgrounds under them taken out (of
   * their ancestors, <html> and <body> among them), on a transparent background. It is what the page has in front of
   * its layers. The renderer works out what is behind them from it and `canvas`, so where a layer moves it can draw
   * the page, then the layer, then this over it. Null where the page has no layer.
   */
  over: HTMLCanvasElement | null
}

/** Marks an element that moves on its own (an animation) as a layer: see `snapshotLayer` and `3D/layers.ts` */
export const LAYER_ATTRIBUTE = "glass-layer"

/**
 * An element that can be a layer, or have its picture taken: a box of the page, or an `<svg>` in one (a spinner that
 * turns), which is a box too but not an HTMLElement. Not an element inside an SVG, which has no box of its own.
 */
export type BoxElement = HTMLElement | SVGSVGElement

export const isBoxElement = (el: Element): el is BoxElement =>
  el instanceof HTMLElement || (el instanceof SVGSVGElement && !el.ownerSVGElement)

/**
 * The size of the border box of `el` as it is laid out, without its transforms: its offset size. An `<svg>` has none,
 * so it is worked out from its computed `style` (which an animation that only turns it doesn't change).
 */
export function boxSize(el: BoxElement, style: CSSStyleDeclaration): [number, number] {
  if (el instanceof HTMLElement) return [el.offsetWidth, el.offsetHeight]
  // "auto" where it isn't laid out (display: none), which is no box
  let width = Number.parseFloat(style.width) || 0
  let height = Number.parseFloat(style.height) || 0
  if (width && height && style.boxSizing !== "border-box") {
    const px = (v: string) => Number.parseFloat(v) || 0
    width += px(style.paddingLeft) + px(style.paddingRight) + px(style.borderLeftWidth) + px(style.borderRightWidth)
    height += px(style.paddingTop) + px(style.paddingBottom) + px(style.borderTopWidth) + px(style.borderBottomWidth)
  }
  return [width, height]
}

/** url to its data url, fetched once */
const inlined = new Map<string, Promise<string | null>>()
/**
 * Counts what happened to the resources of the pictures: one inlined, or one that failed and is to be asked for again.
 * A picture during which it went up is worth taking again, see `fresh` of the snapshot.
 */
let inlinedCount = 0
/** How many times a resource is asked for before the pictures go without it */
const TRIES = 3
const failures = new Map<string, number>()

/** Decodes an image once, ahead of the SVG it goes in, which WebKit could otherwise draw before it is decoded */
const decoded = (dataUrl: string) => {
  const img = new Image()
  img.src = dataUrl
  return img.decode().then(
    () => dataUrl,
    () => dataUrl
  )
}

function toDataUrl(url: string): Promise<string | null> {
  if (url.startsWith("data:")) return Promise.resolve(url)
  let data = inlined.get(url)
  if (!data) {
    data = fetch(url)
      .then((res) => (res.ok ? res.blob() : null))
      .then(
        (blob) =>
          blob &&
          new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(reader.result as string)
            reader.onerror = reject
            reader.readAsDataURL(blob)
          }).then((dataUrl) => (blob.type.startsWith("image/") ? decoded(dataUrl) : dataUrl))
      )
      .catch(() => null)
      .then((result) => {
        // A failure isn't kept, a few times: it may be the network of a page that is still loading, and the next
        // picture asks again. After that the pictures go without it.
        const failed = failures.get(url) ?? 0
        if (result) inlinedCount++
        else if (failed < TRIES - 1) {
          failures.set(url, failed + 1)
          inlined.delete(url)
          inlinedCount++
        }
        return result
      })
    inlined.set(url, data)
  }
  return data
}

/** What fits an image to its size on the page, by its data url and the size, made once */
const fitted = new Map<string, Promise<string>>()

/**
 * An image no bigger than the page draws it, for the picture, which is in CSS px: a photo of 3000px shown at 300px
 * would be a hundred times its pixels in the SVG, to encode, decode and draw on every capture. It is made smaller by
 * halves, so that the size it is made at changes only when the image's size on the page halves or doubles, and kept.
 * One that is less than twice the size it is drawn at, or drawn at its own size (`object-fit: none`), stays as it is.
 */
async function fitImage(img: HTMLImageElement, data: string) {
  const { naturalWidth: nw, naturalHeight: nh } = img
  const w = img.offsetWidth
  const h = img.offsetHeight
  if (!nw || !nh || !w || !h) return data
  // as big as it covers its box, whatever its object-fit does in it
  const halves = Math.floor(Math.log2(Math.min(nw / w, nh / h)))
  if (halves < 1) return data
  const fit = getComputedStyle(img).objectFit
  if (fit === "none" || fit === "scale-down") return data
  const width = Math.max(1, Math.round(nw / 2 ** halves))
  const height = Math.max(1, Math.round(nh / 2 ** halves))
  const key = `${width}x${height} ${data.length} ${data.slice(-48)}`
  let made = fitted.get(key)
  if (!made) {
    made = (async () => {
      const source = new Image()
      source.src = data
      await source.decode()
      const canvas = document.createElement("canvas")
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext("2d")
      if (!ctx) return data
      ctx.imageSmoothingQuality = "high"
      ctx.drawImage(source, 0, 0, width, height)
      // a photo stays a JPEG, what can be transparent a PNG; encoded off the main thread
      const type = data.startsWith("data:image/jpeg") ? "image/jpeg" : "image/png"
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.9))
      // iOS counts a canvas against the memory of the page until it is collected
      canvas.width = 0
      canvas.height = 0
      if (!blob) return data
      const smaller = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as string)
        reader.onerror = reject
        reader.readAsDataURL(blob)
      })
      return decoded(smaller)
    })().catch(() => data)
    fitted.set(key, made)
  }
  return made
}

const URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g

/** Inlines the urls in a piece of CSS, resolved against `base`. References to the document (`url(#id)`) stay. */
async function inlineUrls(css: string, base: string) {
  const urls = new Map<string, string>()
  for (const [, , raw] of css.matchAll(URL_RE)) {
    if (raw.startsWith("#") || raw.startsWith("data:")) continue
    try {
      urls.set(raw, new URL(raw, base).href)
    } catch {
      /* not a url */
    }
  }
  if (urls.size === 0) return css
  const data = new Map<string, string | null>()
  await Promise.all([...urls].map(async ([raw, href]) => data.set(raw, await toDataUrl(href))))
  return css.replace(URL_RE, (match, _quote, raw: string) => {
    const inline = data.get(raw)
    return inline ? `url("${inline}")` : match
  })
}

/** Viewport units of any kind (`100dvh`, `50vw`, `10vmin`) */
const VIEWPORT_RE = /(?<![\w-])(-?\d*\.?\d+)(s|l|d)?(vh|vw|vi|vb|vmin|vmax)\b/g

type Prefix = "" | "s" | "l" | "d"
/** px per viewport unit, for each of the plain, small, large and dynamic viewports, as [width, height] */
type ViewportUnits = Record<Prefix, readonly [number, number]>

let viewport: ViewportUnits = { "": [0, 0], s: [0, 0], l: [0, 0], d: [0, 0] }

/**
 * Measures what the viewport units are on the page, by sizing an element with them. Nothing the window says gives
 * them: `innerWidth` is the visual viewport, which a phone zoomed out to fit a page wider than its screen makes bigger
 * than the layout one the units are of, and the small, large and dynamic heights are where its toolbars stand.
 */
function measureViewport(): ViewportUnits {
  const probe = document.createElement("div")
  probe.style.cssText = "position: fixed; top: 0; left: 0; visibility: hidden; pointer-events: none;"
  document.body.append(probe)
  const size = (prefix: Prefix): [number, number] => {
    probe.style.width = "0"
    probe.style.height = "0"
    probe.style.width = `100${prefix}vw`
    probe.style.height = `100${prefix}vh`
    return [probe.offsetWidth / 100, probe.offsetHeight / 100]
  }
  const plain = size("")
  // a browser without the small, large and dynamic units has only the plain ones
  const or = ([w, h]: [number, number]) => [w || plain[0], h || plain[1]] as const
  const units = { "": plain, s: or(size("s")), l: or(size("l")), d: or(size("d")) }
  probe.remove()
  return units
}

/**
 * Viewport units in declarations turned into px. Only in declarations: a selector can hold what reads like one, as
 * Tailwind's `.h-\[72vh\]` does, and rewritten it would no longer match its class.
 */
function fixViewport(css: string) {
  return css.replace(VIEWPORT_RE, (_, n: string, prefix: Prefix | undefined, unit: string) => {
    const [vw, vh] = viewport[prefix ?? ""]
    const per =
      unit === "vw" || unit === "vi"
        ? vw
        : unit === "vh" || unit === "vb"
          ? vh
          : unit === "vmin"
            ? Math.min(vw, vh)
            : Math.max(vw, vh)
    return `${Number(n) * per}px`
  })
}

/** A selector of the page as the picture needs it: `:root` is its <svg>, so rules on `:root` match the copy of <html> too */
const fixSelector = (selector: string) => selector.replace(/:root\b/g, ":is(:root, html)")

/** The first source of a font, which is the one the browser would use: the rest are copies in other formats */
function firstSource(rule: CSSFontFaceRule) {
  const src = rule.style.getPropertyValue("src")
  const first = src.split(/,(?![^(]*\))/)[0]
  return first && first !== src ? rule.cssText.replace(src, first) : rule.cssText
}

const normalizeFamily = (family: string) => family.replace(/["']/g, "").trim()
const normalizeRange = (range: string) => range.replace(/\s/g, "").toUpperCase() || "U+0-10FFFF"

/**
 * The fonts the page has loaded, as `family|unicode-range`. A font face that isn't loaded isn't drawn anywhere on the
 * page, and inlining it (Google Fonts has dozens of subsets per family) would only make the picture heavier.
 */
function loadedFonts() {
  const loaded = new Set<string>()
  for (const face of document.fonts) {
    if (face.status === "loaded") loaded.add(`${normalizeFamily(face.family)}|${normalizeRange(face.unicodeRange)}`)
  }
  return loaded
}

function rulesText(rules: CSSRuleList, fonts: Set<string>): string {
  let text = ""
  for (const rule of rules) {
    if (rule instanceof CSSImportRule) {
      // the sheet it imports, in its place
      const sheet = rule.styleSheet
      if (sheet) text += `${safeRules(sheet, fonts)}\n`
    } else if (rule instanceof CSSFontFaceRule) {
      const key = `${normalizeFamily(rule.style.getPropertyValue("font-family"))}|${normalizeRange(rule.style.getPropertyValue("unicode-range"))}`
      if (fonts.has(key)) text += `${firstSource(rule)}\n`
    } else {
      text += `${ruleText(rule, fonts)}\n`
    }
  }
  return text
}

/**
 * Media queries, decided on the page. The picture is an SVG image with its own media: it is as wide as everything on
 * the page and has no scrollbar, so a window just past a breakpoint by less than its scrollbar is under it in the
 * picture, and the picture is laid out for another screen (a gallery of one column for one of two). Each `@media` is
 * asked of the page instead, and what holds goes in as it is, without the query.
 */
const mediaLists = new Map<string, MediaQueryList>()
const mediaListeners = new Set<() => void>()
const mediaChanged = () => {
  for (const listener of mediaListeners) listener()
}
function mediaMatches(query: string) {
  if (!query || query === "all") return true
  let list = mediaLists.get(query)
  if (!list) {
    list = window.matchMedia(query)
    list.addEventListener("change", mediaChanged)
    mediaLists.set(query, list)
  }
  return list.matches
}

/**
 * Calls `listener` when one of the media queries of the page's CSS changes what it says: the device going to its dark
 * theme, a phone turned, more contrast asked for. The page looks different then without changing its size or its
 * DOM, so nothing else would tell the glass to take its pictures again.
 *
 * @returns A function that stops it
 */
export function onMediaChange(listener: () => void) {
  mediaListeners.add(listener)
  return () => {
    mediaListeners.delete(listener)
  }
}
/** What the media queries met so far say now: when it changes, the CSS made with them is out of date */
const mediaKey = () => [...mediaLists.values()].map((list) => (list.matches ? 1 : 0)).join("")

/** What comes before the block of a rule: its selector, or its `@media (...)` */
const prelude = (rule: CSSRule) => rule.cssText.slice(0, rule.cssText.indexOf("{")).trim()

/** A rule with the viewport units of its declarations turned into px, and those of the rules inside it */
function ruleText(rule: CSSRule, fonts: Set<string>): string {
  if (rule instanceof CSSStyleRule) {
    // a style rule can hold nested rules too
    const nested = rule.cssRules.length > 0 ? rulesText(rule.cssRules, fonts) : ""
    return `${fixSelector(rule.selectorText)} { ${fixViewport(rule.style.cssText)} ${nested}}`
  }
  if (rule instanceof CSSKeyframesRule) {
    const frames = [...rule.cssRules].map((frame) =>
      frame instanceof CSSKeyframeRule ? `${frame.keyText} { ${fixViewport(frame.style.cssText)} }` : frame.cssText
    )
    return `${prelude(rule)} { ${frames.join(" ")} }`
  }
  if (rule instanceof CSSMediaRule) return mediaMatches(rule.media.mediaText) ? rulesText(rule.cssRules, fonts) : ""
  // @supports, @layer, @container: their prelude as it is
  if (rule instanceof CSSGroupingRule) return `${prelude(rule)} {\n${rulesText(rule.cssRules, fonts)}}`
  return rule.cssText
}

function safeRules(sheet: CSSStyleSheet, fonts: Set<string>) {
  try {
    return rulesText(sheet.cssRules, fonts)
  } catch {
    return ""
  }
}

/** The text of the stylesheets another origin doesn't let the page read, fetched once */
const fetched = new Map<string, Promise<string>>()

/** The CSS of each stylesheet as the picture needs it, kept until the sheet, the fonts or the viewport change */
const prepared = new WeakMap<CSSStyleSheet, { key: string; css: Promise<string> }>()

function prepare(sheet: CSSStyleSheet, fonts: Set<string>, fontsKey: string): Promise<string> {
  if (sheet.disabled || !mediaMatches(sheet.media.mediaText)) return Promise.resolve("")
  let rules: CSSRuleList | null = null
  try {
    rules = sheet.cssRules
  } catch {
    /* another origin's */
  }
  const key = `${rules?.length ?? "x"}|${fontsKey}|${JSON.stringify(viewport)}|${mediaKey()}`
  const cached = prepared.get(sheet)
  if (cached?.key === key) return cached.css

  const base = sheet.href ?? document.baseURI
  let raw: Promise<string>
  if (rules) raw = Promise.resolve(rulesText(rules, fonts))
  else if (sheet.href) {
    const href = sheet.href
    let text = fetched.get(href)
    if (!text) {
      text = fetch(href)
        .then((res) => (res.ok ? res.text() : ""))
        .catch(() => "")
      fetched.set(href, text)
    }
    // without its rules there is no telling a selector from a declaration: a sheet another origin hosts is hardly
    // made of utility classes, and is rewritten whole
    raw = text.then((css) => fixSelector(fixViewport(css)))
  } else raw = Promise.resolve("")

  // the urls after the viewport units: the data urls could hold something that reads like one
  const css = raw.then((text) => inlineUrls(text, base))
  prepared.set(sheet, { key, css })
  return css
}

/** A glass: the element its layers are drawn in */
const GLASS = ":has(> ._polinetwork_glass-content)"
/** The cascade layer of the defaults the picture gives the page, see GLASS_STACK_CSS */
const BASE_LAYER_NAME = "_polinetwork_glass_base"
/**
 * The layers of a glass (its drop shadow, its ring, its tint) are under what it holds with a z-index of -1, and WebKit
 * doesn't paint a box with such children in an SVG image at all, with all it holds: a CSS glass on the page (a card,
 * the footer, a field) was missing from its picture on iOS, text included, and so from under any 3D glass over it.
 * In the picture they are put in the same order without one: the layers at 0, what the glass holds at 1 over them.
 *
 * What the glass holds gets that as a default, below every rule of the page: in a cascade layer declared before all of
 * the page's CSS ({@link BASE_LAYER}), which loses to the page's own layers and to its CSS outside any. Without a
 * weight (`:where`) but outside a layer, it beat the utilities of Tailwind v4, which are in one: a link laid over a card
 * (`absolute inset-0`) became `relative`, an empty item of the card's column, and the card and all the page below it
 * came out 30px lower in the picture than on the page.
 */
const GLASS_STACK_CSS = `
${GLASS} { z-index: 0 !important; }
${GLASS} > ._polinetwork_glass-drop, ${GLASS} > ._polinetwork_glass-ring, ${GLASS} > ._polinetwork_glass-content {
  z-index: 0 !important;
}
@layer ${BASE_LAYER_NAME} {
  ${GLASS} > :not([class*="_polinetwork_glass"]) { position: relative; z-index: 1; }
}
`

/** Declares the layer of the defaults of the picture: put before all the page's CSS, it is the weakest layer of all */
const BASE_LAYER = `@layer ${BASE_LAYER_NAME};`

/**
 * The picture is a new document, where every CSS animation of the page starts over from its first frame, and stays
 * there: an entrance that rises and fades in (a heading 10px low at 65% opacity) was bent by the glass low and faded
 * for as long as the picture lasted, well after it had settled on the page. In the picture each one is as it ends,
 * as if it had run for ever: where it stays (`forwards`), or the element as styled once it is done. One that loops is
 * at some point of its loop. The delay is a time, so it doesn't touch an animation driven by the scroll.
 */
const SETTLED_CSS = "*, *::before, *::after { animation-delay: -100000s !important; }"

/** All of the page's CSS. `ignore`: without what is marked to be left out, as the picture of the page needs it */
async function pageCss(ignore = true) {
  const fonts = loadedFonts()
  const fontsKey = [...fonts].sort().join(",")
  const sheets = [...document.styleSheets, ...document.adoptedStyleSheets]
  const parts = await Promise.all(sheets.map((sheet) => prepare(sheet, fonts, fontsKey)))
  // first of all, which is what makes its layer the weakest
  parts.unshift(BASE_LAYER)
  parts.push(GLASS_STACK_CSS, SETTLED_CSS)
  // The glass doesn't see itself, nor anything marked to be left out, but they keep their place in the layout. The
  // layers are left out too: the renderer draws them where they are on each frame, from pictures of their own.
  if (ignore) {
    parts.push(
      `[glass-ignore], [glass-ignore] *, [${LAYER_ATTRIBUTE}], [${LAYER_ATTRIBUTE}] * { visibility: hidden !important; }`
    )
  }
  return parts.join("\n")
}

/** Stands in the CSS of the picture of the page for the rule that takes out what is under the layers */
const OVER_MARK = "/*glass-over*/"
/**
 * What is under a layer: the backgrounds of its ancestors, which are painted before it. Anything else that is painted
 * before it (a sibling with a background, under it in z-index) is taken as in front of it: the picture can't tell.
 */
const OVER_CSS = `:has([${LAYER_ATTRIBUTE}]) { background: transparent !important; }`

const isTransparent = (color: string) => color === "transparent" || /\/\s*0\)$|,\s*0\)$/.test(color)

/**
 * The colors the page is painted on, bottom first: the browser's canvas (white, or dark under a dark color scheme),
 * and the background of <html>, or of <body> where <html> has none. CSS spreads that one over the whole canvas, past
 * the box of either, which the copy in the picture can't do: where the page is wider or taller than its <html> (a
 * phone, with something overflowing it) the picture would be empty there, and the glass would show it gray.
 */
function canvasColors() {
  const probe = document.createElement("div")
  probe.style.cssText = "position: absolute; visibility: hidden; background-color: Canvas;"
  document.documentElement.append(probe)
  const colors = [getComputedStyle(probe).backgroundColor]
  probe.remove()
  const root = [document.documentElement, document.body]
    .map((el) => getComputedStyle(el).backgroundColor)
    .find((color) => !isTransparent(color))
  if (root) colors.push(root)
  return colors
}

/** The biggest texture this device takes, and so the biggest the picture can be */
let maxTexture = 0
function maxTextureSize() {
  if (!maxTexture) {
    const gl = document.createElement("canvas").getContext("webgl")
    maxTexture = Math.min(16384, gl?.getParameter(gl.MAX_TEXTURE_SIZE) ?? 4096)
    gl?.getExtension("WEBGL_lose_context")?.loseContext()
  }
  return maxTexture
}

/** Puts on the copy what the page holds in properties and not in its markup: images as they loaded, form values */
async function copyState(page: Element, copy: Element) {
  // a clone has the same elements in the same order, so the nth match in one is the nth in the other
  const pageImages = page.querySelectorAll("img")
  const copyImages = copy.querySelectorAll("img")
  // a <source> of a <picture> is chosen over the src of its <img>, and its url isn't loaded in the picture
  // (the element stays, so the rules that look at its place in the <picture> still match the <img>)
  for (const source of copy.querySelectorAll("picture > source")) {
    source.removeAttribute("srcset")
    source.removeAttribute("src")
  }
  const images = [...pageImages].map(async (img, i) => {
    const clone = copyImages[i]
    clone.removeAttribute("srcset")
    clone.removeAttribute("sizes")
    clone.removeAttribute("loading")
    const src = img.currentSrc || img.src
    // An image that the page hasn't loaded (a lazy one far below) isn't drawn on it either. Nor one in a layer, which
    // has a picture of its own, unless that layer is what this picture is of.
    const layer = img.closest(`[${LAYER_ATTRIBUTE}]`)
    const left = img.closest("[glass-ignore]") || (layer && layer !== page)
    const data = src && img.complete && !left ? await toDataUrl(src) : null
    if (data) clone.setAttribute("src", await fitImage(img, data))
    else clone.removeAttribute("src")
  })

  const pageSvgImages = page.querySelectorAll("image")
  const copySvgImages = copy.querySelectorAll("image")
  const svgImages = [...pageSvgImages].map(async (image, i) => {
    const href = image.href.baseVal
    if (!href) return
    const data = await toDataUrl(new URL(href, document.baseURI).href)
    if (data) copySvgImages[i].setAttribute("href", data)
  })

  const pageFields = page.querySelectorAll("input, textarea, select")
  const copyFields = copy.querySelectorAll("input, textarea, select")
  pageFields.forEach((field, i) => {
    const clone = copyFields[i]
    if (field instanceof HTMLInputElement) {
      if (field.type === "checkbox" || field.type === "radio") clone.toggleAttribute("checked", field.checked)
      else clone.setAttribute("value", field.value)
    } else if (field instanceof HTMLTextAreaElement) {
      clone.textContent = field.value
    } else if (field instanceof HTMLSelectElement) {
      const options = clone.querySelectorAll("option")
      for (const [j, option] of [...field.options].entries()) options[j]?.toggleAttribute("selected", option.selected)
    }
  })

  // inline styles have urls and viewport units too
  const styled = [...copy.querySelectorAll<HTMLElement>("[style]")].map(async (el) => {
    const style = el.getAttribute("style") ?? ""
    if (!/url\(|v[hwib]\b|vmin|vmax/.test(style)) return
    el.setAttribute("style", await inlineUrls(fixViewport(style), document.baseURI))
  })

  await Promise.all([...images, ...svgImages, ...styled])
}

/**
 * Takes a picture of the whole page.
 *
 * @param blur Blur of the picture, in px
 * @returns The picture, and the size of the page it shows
 */
export async function snapshot(blur = 0): Promise<Snapshot> {
  const inlinedBefore = inlinedCount
  const page = document.documentElement
  const width = page.scrollWidth
  const height = page.scrollHeight

  viewport = measureViewport()

  const copy = page.cloneNode(true) as HTMLElement
  // the picture is as wide as everything on the page, which is wider than the page itself where something overflows
  // it: the copy of <html> keeps the width of the page, or what is centered or wraps in it would be laid out wider
  const pageStyle = getComputedStyle(page)
  copy.style.width = pageStyle.width
  // On the page the overflow of <html> is the window's, and so is that of <body> where <html> has none: neither box
  // scrolls or clips. In the picture <html> isn't the root, so each would be a box that scrolls: a body with
  // `overflow-y: scroll` drew a scrollbar of its own, where scrollbars take room, and the page was laid out narrower
  // in it, everything centered 7px to the left.
  copy.style.setProperty("overflow", "visible", "important")
  if (pageStyle.overflowX === "visible" && pageStyle.overflowY === "visible") {
    copy.querySelector("body")?.style.setProperty("overflow", "visible", "important")
  }
  const [css] = await Promise.all([pageCss(), copyState(page, copy)])

  // what the page styles with is replaced by its CSS in one sheet, and what only matters to a live page is dropped
  for (const el of copy.querySelectorAll('script, noscript, style, link[rel~="stylesheet"]')) el.remove()
  const layered = copy.querySelector(`[${LAYER_ATTRIBUTE}]`) !== null
  const style = document.createElementNS(XHTML_NS, "style")
  style.textContent = layered ? css + OVER_MARK : css
  const head = copy.querySelector("head")
  if (head) head.replaceChildren(style)
  else copy.prepend(style)
  if (blur) copy.style.filter = `blur(${blur}px)`

  const markup = new XMLSerializer().serializeToString(copy)
  const svg = (inner: string) =>
    `<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<foreignObject x="0" y="0" width="100%" height="100%">${inner}</foreignObject>` +
    "</svg>"

  // a data url and not a blob one: Chrome taints a canvas that draws an SVG with a foreignObject from a blob, and a
  // tainted canvas can't be a texture
  const load = async (source: string) => {
    const img = new Image()
    img.decoding = "async"
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`
    await img.decode()
    return img
  }
  // What is in front of the layers is the same copy with one more rule, serialized once: the mark stands in for it
  const [img, overImg] = await Promise.all([
    load(svg(markup)),
    layered ? load(svg(markup.replace(OVER_MARK, OVER_CSS))) : null,
  ])

  // a page bigger than a texture can be is drawn smaller, and stretched back to its size when it is drawn
  const scale = Math.min(1, maxTextureSize() / width, maxTextureSize() / height)
  const draw = (image: HTMLImageElement, colors: string[]) => {
    const canvas = document.createElement("canvas")
    canvas.width = Math.max(1, Math.floor(width * scale))
    canvas.height = Math.max(1, Math.floor(height * scale))
    const ctx = canvas.getContext("2d")
    if (ctx) {
      for (const color of colors) {
        ctx.fillStyle = color
        ctx.fillRect(0, 0, canvas.width, canvas.height)
      }
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    }
    return canvas
  }
  const canvas = draw(img, canvasColors())
  // on nothing: what is under the layers is what is left out of it
  const over = overImg ? draw(overImg, []) : null
  return { canvas, width, height, fresh: inlinedCount > inlinedBefore, over }
}

/**
 * What the ancestors of an element are made of in the picture of the element: their classes and attributes, for the
 * selectors and the inheritance of its style, and nothing of their own (no background, no box, no effect, no scrollbar:
 * a page with `overflow-y: scroll` on its body drew one down the side of every picture) to be seen around it. Its shadow, which the glass casts below itself, and its canvas, which the renderer draws, are left out.
 *
 * No backdrop filter either: what is behind the glass inside it (a button on a panel) is the canvas of the panel, left
 * out, so there is nothing to filter, and WebKit doesn't paint an element with one in an SVG image at all, which left
 * the CSS glass of buttons and switches out of what the layers above see on iOS.
 */
const ELEMENT_CSS = `
[data-glass-shell] {
  background: transparent !important; border-color: transparent !important; box-shadow: none !important;
  outline: none !important; transform: none !important; filter: none !important; backdrop-filter: none !important;
  position: static !important;
  perspective: none !important; contain: none !important; clip-path: none !important; mask: none !important;
  will-change: auto !important; overflow: visible !important; scrollbar-gutter: auto !important;
}
[data-glass-shell]::before, [data-glass-shell]::after { display: none !important; }
._polinetwork_glass-drop, ._polinetwork_glass-ring, canvas { visibility: hidden !important; }
* { -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
`

/**
 * Takes a picture of one element of the page: what a glass has over its glass (its tint, its edges, what is in it), for
 * what is behind a higher layer of glass. It is the element as it is laid out, without its transforms, on a
 * transparent background, with `margin` px around it for what overflows it.
 *
 * @returns The picture, `margin` px bigger than the box of the element on each side, and whether it is fresh (see
 * {@link Snapshot})
 */
export async function snapshotElement(
  el: BoxElement,
  margin: number,
  extra = ""
): Promise<{ canvas: HTMLCanvasElement; fresh: boolean }> {
  const inlinedBefore = inlinedCount
  if (!viewport[""][0]) viewport = measureViewport()
  const [width, height] = boxSize(el, getComputedStyle(el))

  // the element in empty copies of its ancestors
  const root = document.documentElement.cloneNode(false) as HTMLElement
  const head = document.createElementNS(XHTML_NS, "head")
  root.append(head)
  let shell: HTMLElement = root
  root.setAttribute("data-glass-shell", "")
  const ancestors: HTMLElement[] = []
  for (let n = el.parentElement; n && n !== document.documentElement; n = n.parentElement) ancestors.unshift(n)
  for (const ancestor of ancestors) {
    const copy = ancestor.cloneNode(false) as HTMLElement
    copy.setAttribute("data-glass-shell", "")
    shell.append(copy)
    shell = copy
  }
  const copy = el.cloneNode(true) as BoxElement
  shell.append(copy)

  const [css] = await Promise.all([pageCss(false), copyState(el, copy)])
  for (const node of copy.querySelectorAll('script, noscript, style, link[rel~="stylesheet"]')) node.remove()
  // Where the picture is, and as big as the box, whatever the layout and the transforms of the page put on it. Placed
  // from the top left of the picture: its ancestors are all static, so that is what it is absolute to. Not fixed,
  // which WebKit has been known to place wrong inside a foreignObject.
  copy.style.cssText +=
    `;position: absolute !important; inset: auto !important; left: ${margin}px !important; top: ${margin}px !important;` +
    ` width: ${width}px !important; height: ${height}px !important; margin: 0 !important; transform: none !important;` +
    ` translate: none !important; scale: none !important; rotate: none !important;${extra}`
  const style = document.createElementNS(XHTML_NS, "style")
  style.textContent = css + ELEMENT_CSS
  head.append(style)

  const w = width + margin * 2
  const h = height + margin * 2
  const svg =
    `<svg xmlns="${SVG_NS}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<foreignObject x="0" y="0" width="100%" height="100%">${new XMLSerializer().serializeToString(root)}</foreignObject>` +
    "</svg>"
  const img = new Image()
  img.decoding = "async"
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  await img.decode()

  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1, w)
  canvas.height = Math.max(1, h)
  canvas.getContext("2d")?.drawImage(img, 0, 0, w, h)
  return { canvas, fresh: inlinedCount > inlinedBefore }
}

/** How much is around a layer in its picture past the reach of its blur, in px */
const LAYER_MARGIN = 8

/** How far the blurs of a filter reach, in px */
function blurReach(filter: string) {
  let sum = 0
  for (const match of filter.matchAll(/blur\(([\d.]+)px\)/g)) sum += Number(match[1])
  return Math.ceil(sum * 3)
}

/**
 * Takes a picture of a layer (an element marked `glass-layer`), which the renderer moves on each frame to where the
 * layer is drawn: without its transform and its opacity, which it reads there, and with no animation, which would
 * otherwise be caught where it starts. The filters of its ancestors are put on it, since its copy is out of them: a
 * box of blobs blurred together is the most usual way to make them, and it is each blob that moves.
 *
 * @returns The picture, `margin` px bigger than the box of the layer on each side, enough for what its blurs spread
 */
export async function snapshotLayer(
  el: BoxElement
): Promise<{ canvas: HTMLCanvasElement; fresh: boolean; margin: number }> {
  const filters: string[] = []
  for (let n: Element | null = el; n && n !== document.documentElement; n = n.parentElement) {
    const filter = getComputedStyle(n).filter
    if (filter && filter !== "none") filters.push(filter)
  }
  const filter = filters.join(" ")
  const margin = blurReach(filter) + LAYER_MARGIN
  const { canvas, fresh } = await snapshotElement(
    el,
    margin,
    ` filter: ${filter || "none"} !important; opacity: 1 !important; animation: none !important;` +
      " transition: none !important;"
  )
  return { canvas, fresh, margin }
}
