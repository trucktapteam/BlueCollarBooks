// What the static export (server) sees for the window: react-native-web reports 0x0 when there is no DOM.
// The browser's first (hydrating) render MUST produce the same markup as that prerender, or React throws
// hydration error #418 and re-renders the whole app. So until hydration has finished we hand components these
// same numbers, then switch to the real window size on the next render.
export type WindowDims = { width: number; height: number; scale: number; fontScale: number };

export const SERVER_WINDOW: WindowDims = { width: 0, height: 0, scale: 1, fontScale: 1 };

export function pickWindowDims(hydrated: boolean, real: WindowDims): WindowDims {
  return hydrated ? real : SERVER_WINDOW;
}
