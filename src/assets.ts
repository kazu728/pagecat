export const assetUrl = (name: string): string => new URL(`../dist/assets/${name}`, import.meta.url).href;
