const COEFFICIENT = 0.55

/**
 * Apple-style rubber band: inside [min, max] the value is unchanged, beyond it
 * the overshoot is compressed: it starts with slope `COEFFICIENT`, grows ever
 * slower and stays below `dimension`.
 */
export function rubberBand(value: number, min: number, max: number, dimension = max - min): number {
  const band = (distance: number) => (1 - 1 / ((distance * COEFFICIENT) / dimension + 1)) * dimension
  if (value > max) return max + band(value - max)
  if (value < min) return min - band(min - value)
  return value
}
