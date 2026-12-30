/** A booth as its guests find it (the API's status/states.ts). */
export const STATE = {
  WORKING: { dot: " on", label: "Working" }, PROBLEM: { dot: " err", label: "Needs attention" }, OFFLINE: { dot: " err", label: "Not connected" },
  PAUSED: { dot: "", label: "Paused by staff" }, CLOSED: { dot: "", label: "Off outside its hours" },
} as const;
