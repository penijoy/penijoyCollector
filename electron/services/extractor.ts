/**
 * Extract mv_id (product code) from a filename. Always normalized to "PREFIX-NUMBER".
 *
 * Supported cases:
 *   [hyphen separator]
 *   ABF-005, SSIS-123, MIDE-12345, TIT-10, DRS-67
 *   T28-184, T28-5, T38-123            ← mixed letter+digit prefix
 *   22ID-123, 55ID-6789                ← digit+letter prefix
 *   SBNR-044A, SBNR-044B, MIDD-711a   ← ignore a letter suffix after the number (part marker)
 *   JUY-528_HD, DSUI-047_B             ← ignore _XX after the number
 *   BOBB- 311                          ← allow space after the hyphen
 *
 *   [space separator — letter-only prefix]
 *   XVSR 414, HBAD 388
 *
 *   [no separator — letter-only prefix]
 *   SSIS123 → SSIS-123
 */

// Boundary after the number: optional letter suffix (A, RM, FHD, …), then a non-alphanumeric or end of string
const NUM_TAIL = '([0-9]{1,5})[A-Z]*(?=[^A-Z0-9]|$)'

// Prefix type A: starts with a letter, letters+digits (ABF, SSIS, T28, T38)
// Prefix type B: starts with digits and includes letters (22ID, 55ID)
const PREFIX   = '([A-Z][A-Z0-9]{0,7}|[0-9]{1,4}[A-Z]{1,4}[A-Z0-9]{0,3})'

// Priority 1: hyphen separator (spaces allowed around the hyphen)
const HYPHENED_RE  = new RegExp(`\\b${PREFIX}\\s*-\\s*${NUM_TAIL}`, 'i')

// Priority 2: space separator (letter-only prefix — fewer false positives)
const SPACE_SEP_RE = new RegExp(`\\b([A-Z]{2,8})\\s+${NUM_TAIL}`, 'i')

// Priority 3: no separator (letter-only prefix)
const NO_SEP_RE    = new RegExp(`\\b([A-Z]{2,8})([0-9]{1,5})[A-Z]*(?=[^A-Z0-9]|$)`, 'i')

export function extractMvId(fileName: string): string | null {
  const base = fileName.replace(/\.[^.]+$/, '')

  const m1 = base.match(HYPHENED_RE)
  if (m1) return `${m1[1].toUpperCase()}-${m1[2]}`

  const m2 = base.match(SPACE_SEP_RE)
  if (m2) return `${m2[1].toUpperCase()}-${m2[2]}`

  const m3 = base.match(NO_SEP_RE)
  if (m3) return `${m3[1].toUpperCase()}-${m3[2]}`

  return null
}
