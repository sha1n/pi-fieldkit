// pi-tui as the collapse renderer sees it in test/collapse-tool-output-render-cost.test.ts, with image dimension
// lookups recorded: the length of the base64 data each lookup receives.
import { getImageDimensions as realGetImageDimensions } from '@earendil-works/pi-tui';

export * from '@earendil-works/pi-tui';

export const imageDimensionLookups: number[] = [];

export function getImageDimensions(...args: Parameters<typeof realGetImageDimensions>): ReturnType<typeof realGetImageDimensions> {
  imageDimensionLookups.push(args[0].length);
  return realGetImageDimensions(...args);
}
