export type AnimalKey = "moths" | "rabbits" | "turtles" | "squid" | "owls" | "flyingfish" | "eagles";
export type Tuning = Record<string, number | boolean>;
export type Control = { key: string; label: string; hint: string } & (
  | { toggle: true }
  | { toggle?: undefined; min: number; max: number; step: number; disabledWhen?: string }
);
export type Animal = {
  label: string;
  swatch: [number, number, number];
  defaults: Tuning;
  hide?: string[];
  controls: [string, Control[]][];
};
export const ANIMALS: Record<AnimalKey, Animal>;
export const SHARED: { movement: Control[]; look: Control[] };
export class WildField {
  constructor(canvas: HTMLCanvasElement, options?: { animal?: AnimalKey; theme?: "light" | "dark"; count?: number; tuning?: Tuning });
  setAnimal(animal: AnimalKey, tuning?: Tuning): void;
  set(key: string, value: number | boolean): void;
  destroy(): void;
}
