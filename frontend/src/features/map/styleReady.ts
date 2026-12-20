import type { Map as MapLibreMap, StyleSpecification } from 'maplibre-gl'

/**
 * Whether the current style may take sources and layers. `map.isStyleLoaded()` is no stand-in: it is
 * also false while the TileJSON or any tile in view is still loading, and nothing fires afterwards that
 * would retry. 'style.load' fires once per style (initial load and every restyle), and a source or layer
 * can be added from then on. Register this before the 'style.load' handler that draws.
 */
export function trackStyleReady(map: MapLibreMap) {
  let ready = false
  map.on('style.load', () => {
    ready = true
  })
  return {
    ready: () => ready,
    /**
     * Swaps the style (theme change). `diff: false` always rebuilds the style, so the sources and layers
     * we added are gone and exactly one 'style.load' follows; with a diff MapLibre may change nothing and
     * fire nothing, which would leave `ready` false for good. Until then drawing is skipped; the
     * 'style.load' handler draws with the data of that moment.
     */
    restyle: (style: StyleSpecification) => {
      ready = false
      map.setStyle(style, { diff: false })
    },
  }
}
