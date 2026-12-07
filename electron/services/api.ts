import { type Session } from 'electron'
import FormDataNode from 'form-data'
import { BASE_URL, COLLECTOR_UA, PROGRESS_SEPARATOR } from '../../src/config'

export { BASE_URL, COLLECTOR_UA }

let authFailureHandler: (() => void) | null = null
let authFailureFired = false

export function setAuthFailureHandler(cb: () => void): void {
  authFailureHandler = cb
  authFailureFired = false
}

export function resetAuthFailureState(): void {
  authFailureFired = false
}

export function notifyAuthFailure(): void {
  if (authFailureFired || !authFailureHandler) return
  authFailureFired = true
  authFailureHandler()
}

/**
 * Server session expired or not logged in.
 * writer.php validation errors are also result:0, so only a login prompt counts as auth failure.
 * A result:0 with no message, as in isLogin.json, is still an auth failure.
 */
export function isAuthFailureResponse(data: unknown): boolean {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false
  const d = data as {
    result?: number
    actionData?: { html?: string; text?: string }
  }
  if (d.result !== 0) return false
  const html = String(d.actionData?.html ?? d.actionData?.text ?? '')
  if (/로그인|log\s*in|sign\s*in|session/i.test(html)) return true
  if (html.includes('[ERROR]')) return false
  return true
}

export type AuthStatus = {
  loggedIn: boolean
  /** Used when the server could not be reached. Login state is unknown, so keep the previous value. */
  unreachable?: boolean
  mb_nick?: string
  mb_no?: number
  version?: { latest: string; required: boolean }
  scene?: SceneDurationLimits
}

/** Min/max scene cut length in seconds. maxDurationSec 0 = no upper bound */
export type SceneSpanLimits = {
  minDurationSec: number
  maxDurationSec: number
}

export type SceneDurationLimits = {
  public: SceneSpanLimits
  private: SceneSpanLimits
  maxExportVideoWidth: number
}

const DEFAULT_PUBLIC_SPAN: SceneSpanLimits = { minDurationSec: 5, maxDurationSec: 600 }
const DEFAULT_PRIVATE_SPAN: SceneSpanLimits = { minDurationSec: 5, maxDurationSec: 0 }

export const DEFAULT_SCENE_DURATION: SceneDurationLimits = {
  public: DEFAULT_PUBLIC_SPAN,
  private: DEFAULT_PRIVATE_SPAN,
  maxExportVideoWidth: 400,
}

/** Same-marker tolerance in seconds. setup `collector.marker.epsSec`. 5 if missing. */
export const DEFAULT_MARKER_EPS_SEC = 5

let cachedMarkerEpsSec: number | null = null

export function parseMarkerEpsSec(data: unknown): number {
  if (typeof data !== 'object' || data === null) return cachedMarkerEpsSec ?? DEFAULT_MARKER_EPS_SEC
  const marker = (data as { marker?: { epsSec?: unknown } }).marker
  const eps = Number(marker?.epsSec)
  if (!Number.isFinite(eps) || eps < 0) return cachedMarkerEpsSec ?? DEFAULT_MARKER_EPS_SEC
  cachedMarkerEpsSec = eps
  return eps
}

export function getCachedMarkerEpsSec(): number {
  return cachedMarkerEpsSec ?? DEFAULT_MARKER_EPS_SEC
}

function parseSceneSpan(raw: unknown, fallback: SceneSpanLimits): SceneSpanLimits {
  if (typeof raw !== 'object' || raw === null) return fallback
  const span = raw as { minDurationSec?: unknown; maxDurationSec?: unknown }
  const min = Number(span.minDurationSec)
  const max = Number(span.maxDurationSec)
  if (!Number.isFinite(min) || min < 0 || !Number.isFinite(max) || max < 0) return fallback
  if (max > 0 && max < min) return fallback
  return { minDurationSec: Math.floor(min), maxDurationSec: Math.floor(max) }
}

function parseSceneDurationLimits(data: unknown): SceneDurationLimits {
  parseMarkerEpsSec(data)
  if (typeof data !== 'object' || data === null) return DEFAULT_SCENE_DURATION
  const sc = (data as { scene?: unknown }).scene
  if (!sc || typeof sc !== 'object') return DEFAULT_SCENE_DURATION
  const scene = sc as {
    public?: unknown
    private?: unknown
    maxExportVideoWidth?: unknown
  }
  const exportWidth = Number(scene.maxExportVideoWidth)
  const maxExportVideoWidth =
    Number.isFinite(exportWidth) && exportWidth >= 64
      ? Math.floor(exportWidth)
      : DEFAULT_SCENE_DURATION.maxExportVideoWidth
  return {
    public: parseSceneSpan(scene.public, DEFAULT_PUBLIC_SPAN),
    private: parseSceneSpan(scene.private, DEFAULT_PRIVATE_SPAN),
    maxExportVideoWidth,
  }
}

/**
 * Read only the scene length limits from isLogin.json. DEFAULT_SCENE_DURATION on failure.
 */
export async function fetchSceneDurationLimits(ses: Session): Promise<SceneDurationLimits> {
  try {
    const res = await ses.fetch(`${BASE_URL}/index.php?link=page/api/isLogin.json`, {
      redirect: 'follow',
      headers: COMMON_HEADERS,
    })
    if (!res.ok) return DEFAULT_SCENE_DURATION
    const data = (await res.json()) as unknown
    return parseSceneDurationLimits(data)
  } catch {
    return DEFAULT_SCENE_DURATION
  }
}

const COMMON_HEADERS = {
  'User-Agent': COLLECTOR_UA,
  Accept: 'application/json, text/html, */*',
  'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.8',
}

/**
 * Penijoy API request wrapper.
 * ses.fetch() uses Chromium's network stack, so
 * - persist:penijoy session cookies are included automatically
 * - the Cloudflare TLS and HTTP/2 fingerprint is accepted
 */
export async function apiFetch(
  path: string,
  options: RequestInit = {},
  ses: Session
): Promise<Response> {
  const url = path.startsWith('http') ? path : `${BASE_URL}${path}`
  return ses.fetch(url, {
    ...options,
    headers: { ...COMMON_HEADERS, ...options.headers },
  })
}



/**
 * Check that the persist:penijoy session is still logged in.
 * Calls isLogin.json and checks only the server session (result: 0 means not logged in).
 * On success also returns mb_nick, mb_no, and version.
 */
/** penijoy/movie/v/{mv_no}&dataType=json — view.view fields */
export type SceneCastMember = {
  ac_no: number
  name: string
  nameJa: string
  thumbUrl: string
}

export type SceneActorMember = {
  ak_no: number
  name: string
  nameJa: string
  thumbUrl: string
}

export type MovieViewData = {
  mv_no: number
  mv_id: string
  thumbUrl: string
  title: string
  /** Actresses — movie crossBridge filmography */
  cast: SceneCastMember[]
  /** Actors — movie crossBridge actor */
  actors: SceneActorMember[]
}

function resolveServerUrl(path: string): string {
  if (path.startsWith('http://') || path.startsWith('https://')) return path
  if (path.startsWith('./')) return `${BASE_URL}/${path.slice(2)}`
  if (path.startsWith('/')) return `${BASE_URL}${path}`
  return `${BASE_URL}/${path}`
}

function parseMovieViewPayload(data: unknown): Omit<MovieViewData, 'cast' | 'actors'> | null {
  if (typeof data !== 'object' || data === null) return null
  const root = data as {
    data?: { view?: Record<string, unknown> }
    view?: Record<string, unknown>
  }

  // LinkSetup ajaxReturn: { result: 1, data: { view, idx, moduleType, ... } }
  const view = root.data?.view ?? root.view
  if (!view || typeof view !== 'object') return null

  const mvNo = Number(view.mv_no)
  const mvId = typeof view.mv_id === 'string' ? view.mv_id : String(view.mv_id ?? '')
  if (!Number.isFinite(mvNo) || mvNo <= 0 || !mvId) return null

  const mstorage = view.mstorage as {
    thumb?: { filePath?: string }[]
    cover?: { filePath?: string }[]
  } | undefined

  const thumbRaw =
    mstorage?.thumb?.[0]?.filePath ||
    (typeof view.thumbPath === 'string' ? view.thumbPath : '') ||
    mstorage?.cover?.[0]?.filePath ||
    (typeof view.coverPath === 'string' ? view.coverPath : '')

  const title =
    (typeof view.mv_title_en === 'string' && view.mv_title_en) ||
    (typeof view.mv_title_ko === 'string' && view.mv_title_ko) ||
    (typeof view.mv_title_ja === 'string' && view.mv_title_ja) ||
    ''

  return {
    mv_no: mvNo,
    mv_id: mvId,
    thumbUrl: thumbRaw ? resolveServerUrl(thumbRaw) : '',
    title,
  }
}

function parseFilmographyAcNos(view: Record<string, unknown>): number[] {
  const bridge = view.aCrossBridge as { filmography?: { idx?: unknown }[] } | undefined
  const rows = bridge?.filmography
  if (!Array.isArray(rows)) return []

  const ids: number[] = []
  for (const row of rows) {
    const acNo = Number(row?.idx)
    if (Number.isFinite(acNo) && acNo > 0 && !ids.includes(acNo)) ids.push(acNo)
  }
  return ids
}

function parseMovieActorAkNos(view: Record<string, unknown>): number[] {
  const bridge = view.aCrossBridge as { actor?: { idx?: unknown }[] } | undefined
  const rows = bridge?.actor
  if (!Array.isArray(rows)) return []

  const ids: number[] = []
  for (const row of rows) {
    const akNo = Number(row?.idx)
    if (Number.isFinite(akNo) && akNo > 0 && !ids.includes(akNo)) ids.push(akNo)
  }
  return ids
}

function parseActressViewPayload(data: unknown): SceneCastMember | null {
  if (typeof data !== 'object' || data === null) return null
  const root = data as {
    data?: { view?: Record<string, unknown> }
    view?: Record<string, unknown>
  }
  const view = root.data?.view ?? root.view
  if (!view || typeof view !== 'object') return null

  const acNo = Number(view.ac_no ?? view.idx)
  if (!Number.isFinite(acNo) || acNo <= 0) return null

  const name =
    (typeof view.ac_name === 'string' && view.ac_name) ||
    (typeof view.ac_name_en === 'string' && view.ac_name_en) ||
    (typeof view.ac_name_ja === 'string' && view.ac_name_ja) ||
    (typeof view.text === 'string' && view.text) ||
    `Actress #${acNo}`

  const nameJa = typeof view.ac_name_ja === 'string' ? view.ac_name_ja : ''

  const mstorage = view.mstorage as { thumb?: { thumbPath?: string; filePath?: string }[] } | undefined
  const thumbRaw =
    (typeof view.thumbPath === 'string' ? view.thumbPath : '') ||
    mstorage?.thumb?.[0]?.thumbPath ||
    mstorage?.thumb?.[0]?.filePath ||
    ''

  return {
    ac_no: acNo,
    name,
    nameJa,
    thumbUrl: thumbRaw ? resolveServerUrl(thumbRaw) : '',
  }
}

async function fetchActressBrief(acNo: number, ses: Session): Promise<SceneCastMember | null> {
  try {
    const res = await apiFetch(
      `/index.php?link=penijoy/actress/v/${acNo}&dataType=json`,
      { method: 'GET' },
      ses
    )
    if (!res.ok) return null
    const data = (await res.json()) as unknown
    if (isAuthFailureResponse(data)) return null
    return parseActressViewPayload(data)
  } catch {
    return null
  }
}

async function fetchMovieCast(
  view: Record<string, unknown>,
  ses: Session
): Promise<SceneCastMember[]> {
  const acNos = parseFilmographyAcNos(view)
  if (!acNos.length) return []

  const results = await Promise.all(acNos.map((acNo) => fetchActressBrief(acNo, ses)))
  return results.filter((m): m is SceneCastMember => m !== null)
}

function parseActorViewPayload(data: unknown): SceneActorMember | null {
  if (typeof data !== 'object' || data === null) return null
  const root = data as {
    data?: { view?: Record<string, unknown> }
    view?: Record<string, unknown>
  }
  const view = root.data?.view ?? root.view
  if (!view || typeof view !== 'object') return null

  const akNo = Number(view.ak_no ?? view.idx)
  if (!Number.isFinite(akNo) || akNo <= 0) return null

  const name =
    (typeof view.ak_name === 'string' && view.ak_name) ||
    (typeof view.ak_name_en === 'string' && view.ak_name_en) ||
    (typeof view.ak_name_ja === 'string' && view.ak_name_ja) ||
    (typeof view.text === 'string' && view.text) ||
    `Actor #${akNo}`

  const nameJa =
    (typeof view.ak_name_ja === 'string' && view.ak_name_ja) ||
    (typeof view.subText === 'string' ? view.subText : '')

  const mstorage = view.mstorage as { thumb?: { thumbPath?: string; filePath?: string }[] } | undefined
  const thumbRaw =
    (typeof view.thumbPath === 'string' ? view.thumbPath : '') ||
    mstorage?.thumb?.[0]?.thumbPath ||
    mstorage?.thumb?.[0]?.filePath ||
    ''

  return {
    ak_no: akNo,
    name,
    nameJa,
    thumbUrl: thumbRaw ? resolveServerUrl(thumbRaw) : '',
  }
}

async function fetchActorBrief(akNo: number, ses: Session): Promise<SceneActorMember | null> {
  try {
    const res = await apiFetch(
      `/index.php?link=penijoy/actor/v/${akNo}&dataType=json`,
      { method: 'GET' },
      ses
    )
    if (!res.ok) return null
    const data = (await res.json()) as unknown
    if (isAuthFailureResponse(data)) return null
    return parseActorViewPayload(data)
  } catch {
    return null
  }
}

async function fetchMovieActors(
  view: Record<string, unknown>,
  ses: Session
): Promise<SceneActorMember[]> {
  const akNos = parseMovieActorAkNos(view)
  if (!akNos.length) return []

  const results = await Promise.all(akNos.map((akNo) => fetchActorBrief(akNo, ses)))
  return results.filter((m): m is SceneActorMember => m !== null)
}

/**
 * Movie detail JSON — index.php?link=penijoy/movie/v/{mv_no}&dataType=json
 */
export async function fetchMovieView(
  mvNo: number,
  ses: Session
): Promise<{ ok: true; movie: MovieViewData } | { ok: false; error: string; auth?: boolean }> {
  if (!Number.isFinite(mvNo) || mvNo <= 0) {
    return { ok: false, error: 'Invalid mv_no' }
  }
  try {
    const res = await apiFetch(
      `/index.php?link=penijoy/movie/v/${mvNo}&dataType=json`,
      { method: 'GET' },
      ses
    )
    if (!res.ok) return { ok: false, error: `Server error (${res.status})` }
    const data = (await res.json()) as unknown
    if (isAuthFailureResponse(data)) {
      notifyAuthFailure()
      return { ok: false, error: 'Session expired. Please sign in again.', auth: true }
    }

    const root = data as {
      data?: { view?: Record<string, unknown> }
      view?: Record<string, unknown>
    }
    const view = root.data?.view ?? root.view
    const movieBase = parseMovieViewPayload(data)
    if (!movieBase || !view) return { ok: false, error: 'Invalid movie response from server' }

    const [cast, actors] = await Promise.all([
      fetchMovieCast(view, ses),
      fetchMovieActors(view, ses),
    ])
    const movie: MovieViewData = { ...movieBase, cast, actors }
    return { ok: true, movie }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

function parseActorListItem(item: Record<string, unknown>): SceneActorMember | null {
  const akNo = Number(item.ak_no ?? item.idx)
  if (!Number.isFinite(akNo) || akNo <= 0) return null

  const name =
    (typeof item.ak_name === 'string' && item.ak_name) ||
    (typeof item.ak_name_en === 'string' && item.ak_name_en) ||
    (typeof item.ak_name_ja === 'string' && item.ak_name_ja) ||
    (typeof item.text === 'string' && item.text) ||
    `Actor #${akNo}`

  const nameJa =
    (typeof item.ak_name_ja === 'string' && item.ak_name_ja) ||
    (typeof item.subText === 'string' ? item.subText : '')

  const mstorage = item.mstorage as {
    thumb?: { thumbPath?: string; filePath?: string }[]
  } | undefined
  const thumbRaw =
    (typeof item.thumbPath === 'string' ? item.thumbPath : '') ||
    mstorage?.thumb?.[0]?.thumbPath ||
    mstorage?.thumb?.[0]?.filePath ||
    ''

  return {
    ak_no: akNo,
    name,
    nameJa,
    thumbUrl: thumbRaw ? resolveServerUrl(thumbRaw) : '',
  }
}

function parseActorListResponse(data: unknown): SceneActorMember[] {
  if (typeof data !== 'object' || data === null) return []
  const root = data as { data?: { list?: unknown[] }; list?: unknown[] }
  const list = root.data?.list ?? root.list
  if (!Array.isArray(list)) return []

  const actors: SceneActorMember[] = []
  for (const row of list) {
    if (typeof row !== 'object' || row === null) continue
    const parsed = parseActorListItem(row as Record<string, unknown>)
    if (parsed) actors.push(parsed)
  }
  return actors
}

/**
 * Actor autocomplete — index.php?link=penijoy/actor/l&dataType=json&mode=autocomplete&ak_name=
 */
export async function searchActorsAutocomplete(
  query: string,
  ses: Session
): Promise<{ ok: true; actors: SceneActorMember[] } | { ok: false; error: string; auth?: boolean }> {
  try {
    const q = query.trim()
    const params = new URLSearchParams({
      link: 'penijoy/actor/l',
      dataType: 'json',
      mode: 'autocomplete',
      ak_name: q,
    })
    const res = await apiFetch(`/index.php?${params.toString()}`, { method: 'GET' }, ses)
    if (!res.ok) return { ok: false, error: `Server error (${res.status})` }
    const data = (await res.json()) as unknown
    if (isAuthFailureResponse(data)) {
      notifyAuthFailure()
      return { ok: false, error: 'Session expired. Please sign in again.', auth: true }
    }
    return { ok: true, actors: parseActorListResponse(data) }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

export type CategoryTreeNode = {
  ct_no: number
  title: string
  labelEn: string
  labelKo: string
  labelJa: string
  isOption: boolean
  hasChildren: boolean
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/gi, "'")
}

function parseCategoryTreeList(data: unknown): CategoryTreeNode[] {
  if (typeof data !== 'object' || data === null) return []
  const root = data as {
    data?: { list?: Record<string, unknown>[] }
    list?: Record<string, unknown>[]
  }
  const rows = root.data?.list ?? root.list
  if (!Array.isArray(rows)) return []

  const nodes: CategoryTreeNode[] = []
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue
    const ctNo = Number(item.ct_no ?? item.idx ?? item.key)
    if (!Number.isFinite(ctNo) || ctNo <= 0) continue

    const title =
      (typeof item.title === 'string' && item.title) ||
      (typeof item.text === 'string' && item.text) ||
      (typeof item.ct_name === 'string' && item.ct_name) ||
      `Category #${ctNo}`

    const labelEn = typeof item.ct_name_en === 'string' ? item.ct_name_en : title
    const labelKo = typeof item.ct_name_ko === 'string' ? item.ct_name_ko : ''
    const labelJa = typeof item.ct_name_ja === 'string' ? item.ct_name_ja : ''
    const isOption = Number(item.ct_is_option) === 1
    // Posture hybrids are is_option=1 but still have children (lazy / ct_child_count).
    const hasChildren =
      Boolean(item.lazy) ||
      Number(item.ct_child_count) > 0 ||
      (!isOption && item.folder === true)

    nodes.push({
      ct_no: ctNo,
      title: decodeHtmlEntities(title),
      labelEn: decodeHtmlEntities(labelEn),
      labelKo: decodeHtmlEntities(labelKo),
      labelJa: decodeHtmlEntities(labelJa),
      isOption,
      hasChildren,
    })
  }
  return nodes
}

/**
 * category/scene tree — index.php?link=category/scene/l&dataType=json
 * @param parentCtNo null = root, number = lazy-load children
 */
export async function fetchCategorySceneTree(
  parentCtNo: number | null,
  ses: Session
): Promise<{ ok: true; nodes: CategoryTreeNode[] } | { ok: false; error: string; auth?: boolean }> {
  try {
    const ctQuery = parentCtNo != null && parentCtNo > 0 ? `&ct_no=${parentCtNo}` : ''
    const res = await apiFetch(
      `/index.php?link=category/scene/l&dataType=json${ctQuery}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Is-Only-Content': 'true',
        },
        body: new URLSearchParams({ dataType: 'json' }).toString(),
      },
      ses
    )
    if (!res.ok) return { ok: false, error: `Server error (${res.status})` }
    const data = (await res.json()) as unknown
    if (isAuthFailureResponse(data)) {
      notifyAuthFailure()
      return { ok: false, error: 'Session expired. Please sign in again.', auth: true }
    }
    return { ok: true, nodes: parseCategoryTreeList(data) }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

/** @deprecated Use fetchCategorySceneTree */
export async function fetchCategoryMovieTree(
  parentCtNo: number | null,
  ses: Session
): Promise<{ ok: true; nodes: CategoryTreeNode[] } | { ok: false; error: string; auth?: boolean }> {
  return fetchCategorySceneTree(parentCtNo, ses)
}

function parseCategoryKeyPath(raw: unknown): number[] {
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split('/')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0)
  }
  if (Array.isArray(raw)) {
    const out: number[] = []
    for (const item of raw) {
      if (typeof item === 'number' && Number.isFinite(item) && item > 0) {
        out.push(item)
        continue
      }
      if (item && typeof item === 'object') {
        const idx = Number((item as { idx?: unknown; ct_no?: unknown }).idx
          ?? (item as { ct_no?: unknown }).ct_no)
        if (Number.isFinite(idx) && idx > 0) out.push(idx)
      }
    }
    return out
  }
  return []
}

/**
 * Path of one category/scene node — index.php?link=category/scene/v/{ct_no}&dataType=json
 * Returns the ancestor ct_no chain from sKeyPath / aPath (root → … → self)
 */
export async function fetchCategoryScenePath(
  ctNo: number,
  ses: Session
): Promise<{ ok: true; pathCtNos: number[] } | { ok: false; error: string; auth?: boolean }> {
  if (!Number.isFinite(ctNo) || ctNo <= 0) {
    return { ok: false, error: 'Invalid category id' }
  }
  try {
    const res = await apiFetch(
      `/index.php?link=category/scene/v/${ctNo}&dataType=json`,
      { method: 'GET' },
      ses
    )
    if (!res.ok) return { ok: false, error: `Server error (${res.status})` }
    const data = (await res.json()) as unknown
    if (isAuthFailureResponse(data)) {
      notifyAuthFailure()
      return { ok: false, error: 'Session expired. Please sign in again.', auth: true }
    }
    const root = data as {
      data?: { view?: Record<string, unknown> }
      view?: Record<string, unknown>
    }
    const view = root.data?.view ?? root.view
    if (!view || typeof view !== 'object') {
      return { ok: false, error: 'Invalid category response from server' }
    }
    let pathCtNos = parseCategoryKeyPath(view.sKeyPath)
    if (!pathCtNos.length) pathCtNos = parseCategoryKeyPath(view.aPath)
    if (!pathCtNos.length) {
      const self = Number(view.ct_no ?? view.idx ?? ctNo)
      if (Number.isFinite(self) && self > 0) pathCtNos = [self]
    }
    if (!pathCtNos.length) return { ok: false, error: 'Category path not found' }
    if (pathCtNos[pathCtNos.length - 1] !== ctNo) {
      pathCtNos = [...pathCtNos.filter((n) => n !== ctNo), ctNo]
    }
    return { ok: true, pathCtNos }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

export type CategorySearchNode = {
  ct_no: number
  title: string
  labelEn: string
  labelKo: string
  labelJa: string
  titlePath: string
  pathCtNos: number[]
}

/** listSetup separator (config/setup.php: $setup['separator']) */
const CATEGORY_SEARCH_SEPARATOR = '-|.*.|-'
const CATEGORY_SEARCH_FIELDS = ['ct_name_en', 'ct_name_ja', 'ct_name_ko', 'ct_name'].join(
  CATEGORY_SEARCH_SEPARATOR
)

function parseCategorySearchList(data: unknown): CategorySearchNode[] {
  if (typeof data !== 'object' || data === null) return []
  const root = data as {
    data?: { list?: Record<string, unknown>[] }
    list?: Record<string, unknown>[]
  }
  const rows = root.data?.list ?? root.list
  if (!Array.isArray(rows)) return []

  const nodes: CategorySearchNode[] = []
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue
    const ctNo = Number(item.ct_no ?? item.idx ?? item.key)
    if (!Number.isFinite(ctNo) || ctNo <= 0) continue

    const title =
      (typeof item.title === 'string' && item.title) ||
      (typeof item.ct_name === 'string' && item.ct_name) ||
      `Category #${ctNo}`
    const labelEn = typeof item.ct_name_en === 'string' ? item.ct_name_en : title
    const labelKo = typeof item.ct_name_ko === 'string' ? item.ct_name_ko : ''
    const labelJa = typeof item.ct_name_ja === 'string' ? item.ct_name_ja : ''
    const titlePath = typeof item.sTitlePath === 'string' ? item.sTitlePath : title
    const pathCtNos = parseCategoryKeyPath(item.sKeyPath)
    if (!pathCtNos.length) {
      const self = Number(item.ct_no ?? item.idx ?? item.key)
      if (Number.isFinite(self) && self > 0) pathCtNos.push(self)
    }

    nodes.push({
      ct_no: ctNo,
      title: decodeHtmlEntities(title),
      labelEn: decodeHtmlEntities(labelEn),
      labelKo: decodeHtmlEntities(labelKo),
      labelJa: decodeHtmlEntities(labelJa),
      titlePath: decodeHtmlEntities(titlePath),
      pathCtNos,
    })
  }
  return nodes
}

/**
 * Search category/scene option nodes — mode=autocomplete, results include sTitlePath (parent path)
 */
export async function searchCategoryScene(
  term: string,
  ses: Session
): Promise<{ ok: true; nodes: CategorySearchNode[] } | { ok: false; error: string; auth?: boolean }> {
  const stx = term.trim()
  if (!stx) return { ok: true, nodes: [] }
  try {
    const res = await apiFetch(
      `/index.php?link=category/scene/l&dataType=json`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Is-Only-Content': 'true',
        },
        body: new URLSearchParams({
          dataType: 'json',
          mode: 'autocomplete',
          sop: 'or',
          sfl: CATEGORY_SEARCH_FIELDS,
          stx,
        }).toString(),
      },
      ses
    )
    if (!res.ok) return { ok: false, error: `Server error (${res.status})` }
    const data = (await res.json()) as unknown
    if (isAuthFailureResponse(data)) {
      notifyAuthFailure()
      return { ok: false, error: 'Session expired. Please sign in again.', auth: true }
    }
    return { ok: true, nodes: parseCategorySearchList(data) }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

/** @deprecated Use searchCategoryScene */
export async function searchCategoryMovie(
  term: string,
  ses: Session
): Promise<{ ok: true; nodes: CategorySearchNode[] } | { ok: false; error: string; auth?: boolean }> {
  return searchCategoryScene(term, ses)
}

export type SceneModuleType = 'scene' | 'scenePrivate'

export type RegisterScenePayload = {
  /** scenePrivate: range plus start/end frames only, no form and no video */
  type: SceneModuleType
  mv_no: number
  sc_start_sec: number
  sc_end_sec: number
  src_duration_sec: number
  src_file_size_bytes: number
  sc_note: string
  sceneActressIds: number[]
  sceneActorIds: number[]
  categoryCtNos: number[]
  thumb: Buffer
  screenshots: Buffer[]
  video?: Buffer
}

export type RegisterSceneOk = {
  ok: true
  sc_no: number
  data: Record<string, unknown>
}

export type RegisterSceneFail = {
  ok: false
  error: string
  auth?: boolean
}

/** Server ob_flush progress chunk */
export type SceneUploadProgress = {
  loaded: number
  total: number
  percentage: number
}

/**
 * Read a writer stream, forward progress chunks (split by progressSeparator) to onProgress,
 * and return the final JSON segment after the last separator plus the full raw body.
 */
async function readWriterProgressStream(
  res: Response,
  onProgress?: (p: SceneUploadProgress) => void,
): Promise<{ full: string; result: string }> {
  const body = res.body as ReadableStream<Uint8Array> | null
  if (!body || typeof body.getReader !== 'function') {
    const full = await res.text()
    return { full, result: full }
  }

  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let full = ''
  let buffer = ''

  const drainSegments = () => {
    let idx: number
    while ((idx = buffer.indexOf(PROGRESS_SEPARATOR)) !== -1) {
      const segment = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + PROGRESS_SEPARATOR.length)
      if (!segment) continue
      try {
        const obj = JSON.parse(segment) as {
          loaded?: number
          total?: number
          percentage?: number
          result?: unknown
        }
        if (obj && typeof obj.percentage === 'number' && obj.result === undefined) {
          onProgress?.({
            loaded: obj.loaded ?? 0,
            total: obj.total ?? 0,
            percentage: obj.percentage,
          })
        }
      } catch {
        // Segments that are not progress (the final result and similar) are left for result parsing
      }
    }
  }

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = decoder.decode(value, { stream: true })
    full += chunk
    buffer += chunk
    drainSegments()
  }
  full += decoder.decode()
  buffer += ''
  drainSegments()

  // Whatever remains in the buffer after the last separator is the final JSON (if there is no separator, the whole body is the result)
  return { full, result: buffer.trim() || full }
}

function parseWriterResponseText(text: string): unknown | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    // Mixed response: progress chunks plus a final JSON (progressSeparator)
  }
  const jsonStart = trimmed.lastIndexOf('{')
  if (jsonStart < 0) return null
  try {
    return JSON.parse(trimmed.slice(jsonStart)) as unknown
  } catch {
    return null
  }
}

function parseWriterErrorMessage(data: unknown): string {
  if (typeof data !== 'object' || data === null) return 'Registration failed'
  const root = data as {
    actionData?: { html?: string; text?: string }
    data?: { error?: string }
    msg?: string
  }
  const html = root.actionData?.html ?? root.actionData?.text ?? ''
  if (typeof html === 'string' && html.trim()) {
    return html.replace(/<[^>]+>/g, '').trim()
  }
  if (typeof root.data?.error === 'string' && root.data.error) return root.data.error
  if (typeof root.msg === 'string' && root.msg) return root.msg
  return 'Registration failed'
}

function formDataToBuffer(form: FormDataNode): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    form.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    form.on('end', () => resolve(Buffer.concat(chunks)))
    form.on('error', reject)
    form.resume()
  })
}

/**
 * writer.php?link=penijoy/{scene|scenePrivate}/u — register a new scene (multipart).
 * Electron's main-process session.fetch can stall on a FormData body built from Blob(Buffer),
 * so build the Buffer body with form-data instead.
 */
export async function registerScene(
  ses: Session,
  payload: RegisterScenePayload,
  onUploadProgress?: (p: SceneUploadProgress) => void,
): Promise<RegisterSceneOk | RegisterSceneFail> {
  try {
    const form = new FormDataNode()
    form.append('dataType', 'json')
    form.append('mv_no', String(payload.mv_no))
    form.append('sc_start_sec', String(Math.floor(payload.sc_start_sec)))
    form.append('sc_end_sec', String(Math.floor(payload.sc_end_sec)))
    form.append('src_duration_sec', String(Math.floor(payload.src_duration_sec)))
    form.append('src_file_size_bytes', String(Math.floor(payload.src_file_size_bytes)))
    form.append('sc_note', payload.sc_note ?? '')
    form.append('is_hidden', '0')

    for (const acNo of payload.sceneActressIds) {
      form.append('sceneActress[]', String(acNo))
    }
    for (const akNo of payload.sceneActorIds) {
      form.append('sceneActor[]', String(akNo))
    }
    for (const ctNo of payload.categoryCtNos) {
      form.append('categoryCtNos[]', String(ctNo))
    }

    form.append('thumb', payload.thumb, {
      filename: 'thumb.jpg',
      contentType: 'image/jpeg',
      knownLength: payload.thumb.length,
    })
    payload.screenshots.forEach((buf, i) => {
      form.append('screenshot[]', buf, {
        filename: `screenshot-${i}.jpg`,
        contentType: 'image/jpeg',
        knownLength: buf.length,
      })
    })
    if (payload.video && payload.video.length > 0) {
      form.append('video', payload.video, {
        filename: 'scene.mp4',
        contentType: 'video/mp4',
        knownLength: payload.video.length,
      })
    }

    const body = await formDataToBuffer(form)
    const multipartHeaders = form.getHeaders()

    const url = `${BASE_URL}/writer.php?link=penijoy/${payload.type}/u&dataType=json`
    const requestHeaders = {
      ...COMMON_HEADERS,
      ...multipartHeaders,
      'X-Requested-With': 'XMLHttpRequest',
      Referer: `${BASE_URL}/`,
      'X-Expected-Response-Type': 'json',
    }

    console.log('[registerScene] request', {
      url,
      method: 'POST',
      fields: {
        dataType: 'json',
        mv_no: payload.mv_no,
        sc_start_sec: Math.floor(payload.sc_start_sec),
        sc_end_sec: Math.floor(payload.sc_end_sec),
        src_duration_sec: Math.floor(payload.src_duration_sec),
        src_file_size_bytes: Math.floor(payload.src_file_size_bytes),
        sc_note: payload.sc_note ?? '',
        is_hidden: '0',
        sceneActressIds: payload.sceneActressIds,
        sceneActorIds: payload.sceneActorIds,
        categoryCtNos: payload.categoryCtNos,
        thumbBytes: payload.thumb.length,
        screenshotCount: payload.screenshots.length,
        screenshotBytes: payload.screenshots.map((buf) => buf.length),
        videoBytes: payload.video?.length ?? 0,
      },
      bodyBytes: body.length,
      headers: requestHeaders,
    })

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 180_000)

    let res: Response
    try {
      res = await ses.fetch(url, {
        method: 'POST',
        body: new Uint8Array(body),
        redirect: 'follow',
        signal: controller.signal,
        headers: requestHeaders,
      })
    } finally {
      clearTimeout(timeout)
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      console.log('[registerScene] response (http error)', {
        url,
        status: res.status,
        statusText: res.statusText,
        body: errText,
      })
      const snippet = errText.replace(/\s+/g, ' ').trim().slice(0, 200)
      return { ok: false, error: snippet ? `Server error (${res.status}): ${snippet}` : `Server error (${res.status})` }
    }

    const { full: text, result: resultText } = await readWriterProgressStream(res, onUploadProgress)
    const data = parseWriterResponseText(resultText)
    if (data === null) {
      console.log('[registerScene] response (invalid json)', {
        url,
        status: res.status,
        statusText: res.statusText,
        body: text,
      })
      const snippet = resultText.replace(/\s+/g, ' ').trim().slice(0, 200)
      return { ok: false, error: snippet ? `Invalid server response: ${snippet}` : 'Invalid server response' }
    }

    console.log('[registerScene] response', {
      url,
      status: res.status,
      statusText: res.statusText,
      rawBody: text,
      parsed: data,
    })

    if (isAuthFailureResponse(data)) {
      notifyAuthFailure()
      return { ok: false, error: 'Session expired. Please sign in again.', auth: true }
    }

    const root = data as { result?: number; data?: Record<string, unknown> }
    if (root.result !== 1 || !root.data) {
      return { ok: false, error: parseWriterErrorMessage(data) }
    }

    const scNo = Number(root.data.idx ?? root.data.sc_no)
    if (!Number.isFinite(scNo) || scNo <= 0) {
      return { ok: false, error: 'Scene id missing in server response' }
    }

    return { ok: true, sc_no: scNo, data: root.data }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      console.log('[registerScene] response (timeout)', { error: 'Upload timed out (180s)' })
      return { ok: false, error: 'Upload timed out (180s). Check server connectivity.' }
    }
    console.log('[registerScene] response (exception)', { error: String(err) })
    return { ok: false, error: String(err) }
  }
}

// ── Markers (page/api/marker*.json) ─────────────────────────────────────────
// The server uses result:0 only for login failure. Other errors are { ok:false, error }.

export type ServerMarkerImage = { url: string; thumb: string }

export type ServerMarker = {
  mr_no: number
  mv_no: number
  src_file_size_bytes: number
  src_duration_sec: number
  mr_time_ms: number
  category_count?: number
  user_rating?: number
  image: ServerMarkerImage | null
}

type MarkerApiResult<T> = ({ ok: true } & T) | { ok: false; error: string; auth?: boolean }

async function readMarkerApiResponse<T>(res: Response): Promise<MarkerApiResult<T>> {
  if (!res.ok) return { ok: false, error: `Server error (${res.status})` }
  const data = await res.json().catch(() => null) as unknown
  if (isAuthFailureResponse(data)) {
    notifyAuthFailure()
    return { ok: false, error: 'Session expired', auth: true }
  }
  const root = data as ({ ok?: boolean; error?: string } & T) | null
  if (!root || root.ok !== true) return { ok: false, error: root?.error ?? 'Invalid server response' }
  return root as { ok: true } & T
}

/** Register a marker (same mr_no if it already exists) and optionally replace the screenshot */
export async function saveMarker(
  ses: Session,
  payload: { mv_no: number; src_file_size_bytes: number; mr_time_ms: number; src_duration_sec?: number },
  image?: Buffer,
): Promise<MarkerApiResult<{ mr_no: number; mr_time_ms?: number; created?: boolean; image: ServerMarkerImage | null }>> {
  try {
    const form = new FormDataNode()
    form.append('mv_no', String(payload.mv_no))
    form.append('src_file_size_bytes', String(payload.src_file_size_bytes))
    form.append('mr_time_ms', String(payload.mr_time_ms))
    if (payload.src_duration_sec && payload.src_duration_sec > 0) {
      form.append('src_duration_sec', String(Math.floor(payload.src_duration_sec)))
    }
    if (image) {
      form.append('image', image, { filename: 'marker.jpg', contentType: 'image/jpeg', knownLength: image.length })
    }
    const body = await formDataToBuffer(form)
    const res = await apiFetch('/index.php?link=page/api/markerSave.json', {
      method: 'POST',
      body: new Uint8Array(body),
      headers: { ...form.getHeaders(), 'X-Requested-With': 'XMLHttpRequest' },
    }, ses)
    return await readMarkerApiResponse(res)
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

/** Delete one marker (mr_no) or every marker for that file (mv_no + src_file_size_bytes) */
export async function deleteMarker(
  ses: Session,
  target: { mr_no: number } | { mv_no: number; src_file_size_bytes: number },
): Promise<MarkerApiResult<object>> {
  try {
    const params = Object.fromEntries(Object.entries(target).map(([k, v]) => [k, String(v)]))
    const res = await apiFetch('/index.php?link=page/api/markerDelete.json', {
      method: 'POST',
      body: new URLSearchParams(params).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
    }, ses)
    return await readMarkerApiResponse(res)
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

/** Move my markers and scenes of one file (title + file size) to the new size after the original was replaced */
export async function moveMarkerFile(
  ses: Session,
  data: { mv_no: number; from_size: number; to_size: number; src_duration_sec: number },
): Promise<MarkerApiResult<{ markers: number; scenes: number }>> {
  try {
    const params = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)]))
    const res = await apiFetch('/index.php?link=page/api/markerMoveFile.json', {
      method: 'POST',
      body: new URLSearchParams(params).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
    }, ses)
    return await readMarkerApiResponse(res)
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

export type MarkerNavServerMarker = {
  mr_no: number
  mv_no: number
  src_file_size_bytes: number
  mr_time_ms: number
  user_rating: number
  actresses: number[]
  categories: number[]
}
export type MarkerNavActress = { ac_no: number; name: string; name_ja: string; thumb: string; count: number }
export type MarkerNavCategory = { ct_no: number; name: string; depth: number }

/** Every marker I own with cast, My Category and rating — scene editor marker navigation */
export async function fetchMarkerNav(ses: Session): Promise<MarkerApiResult<{
  markers: MarkerNavServerMarker[]
  actresses: MarkerNavActress[]
  categories: MarkerNavCategory[]
}>> {
  try {
    const res = await apiFetch('/index.php?link=page/api/markerNav.json', {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    }, ses)
    const r = await readMarkerApiResponse<{
      markers: MarkerNavServerMarker[]
      actresses: MarkerNavActress[]
      categories: MarkerNavCategory[]
    }>(res)
    if (r.ok) r.actresses = r.actresses.map((a) => ({ ...a, thumb: a.thumb ? resolveServerUrl(a.thumb) : '' }))
    return r
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

export type MyScene = {
  sc_no: number
  type: SceneModuleType
  sc_start_sec: number
  sc_end_sec: number
  start_image: string
  end_image: string
}

/** Scenes I registered for this title (public and private) — scene editor bottom timeline */
export async function fetchMyScenes(ses: Session, mvNo: number): Promise<MarkerApiResult<{ scenes: MyScene[] }>> {
  try {
    const res = await apiFetch(`/index.php?link=page/api/sceneMine.json&mv_no=${mvNo}`, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    }, ses)
    return await readMarkerApiResponse(res)
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

/** Delete one scene I registered (sceneDelete.json, auth d=self) */
export async function deleteMyScene(
  ses: Session,
  type: SceneModuleType,
  scNo: number,
): Promise<MarkerApiResult<{ deleted: string[] }>> {
  try {
    const res = await apiFetch('/index.php?link=page/api/sceneDelete.json', {
      method: 'POST',
      body: new URLSearchParams({ 'scenes[]': `${type}:${scNo}` }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
    }, ses)
    return await readMarkerApiResponse(res)
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

export async function fetchMarkers(ses: Session, mvNo: number): Promise<MarkerApiResult<{ markers: ServerMarker[] }>> {
  try {
    const res = await apiFetch(`/index.php?link=page/api/markerList.json&mv_no=${mvNo}`, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    }, ses)
    return await readMarkerApiResponse(res)
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

export async function checkAuthStatus(ses: Session): Promise<AuthStatus> {
  try {
    const res = await ses.fetch(`${BASE_URL}/index.php?link=page/api/isLogin.json`, {
      redirect: 'follow',
      headers: COMMON_HEADERS,
    })
    if (!res.ok) return { loggedIn: false, unreachable: true }
    const data = (await res.json()) as unknown
    if (isAuthFailureResponse(data)) {
      return { loggedIn: false, scene: parseSceneDurationLimits(data) }
    }
    const d = data as {
      result: unknown
      mb_nick?: string
      mb_no?: number
      version?: { latest: string; required: boolean }
    }
    const scene = parseSceneDurationLimits(data)
    return {
      loggedIn: true,
      mb_nick: d.mb_nick,
      mb_no: d.mb_no,
      version: d.version,
      scene,
    }
  } catch {
    return { loggedIn: false, unreachable: true }
  }
}
