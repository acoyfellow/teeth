export type Mode = "on" | "off";

export function hasName(name: string | undefined): boolean {
  return name !== undefined && name.length > 2;
}

export function label(mode: Mode): string {
  if (mode === "on") return "enabled";
  return mode === "off" ? "disabled" : "unknown";
}

export function ready(): true {
  return true;
}

export function inRange(n: number, max: number): boolean {
  return n < max;
}
