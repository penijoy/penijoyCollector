import {
  SCENE_AI_FRAME_INTERVAL_SEC,
  SCENE_AI_FRAMES_MAX,
  SCENE_AI_FRAMES_MIN,
} from '../../src/config'

/** Uniform sample times across a cut, for registration-frame thumbnails. */
export function buildDefaultSceneAiSampleTimes(startSec: number, endSec: number): number[] {
  const duration = endSec - startSec
  const count = Math.max(
    SCENE_AI_FRAMES_MIN,
    Math.min(
      SCENE_AI_FRAMES_MAX,
      Math.trunc(duration / Math.max(0.5, SCENE_AI_FRAME_INTERVAL_SEC)) + 1,
    ),
  )
  if (count <= 1) return [startSec]
  return Array.from(
    { length: count },
    (_, i) => startSec + duration * i / (count - 1),
  )
}
