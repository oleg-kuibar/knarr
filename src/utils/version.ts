declare const __KNARR_VERSION__: string;

export const KNARR_VERSION: string =
  typeof __KNARR_VERSION__ !== "undefined" ? __KNARR_VERSION__ : "0.0.0-dev";
