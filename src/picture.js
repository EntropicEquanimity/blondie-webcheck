import { PNG } from 'pngjs';

// In parts of 10,000 of the pixels that are one colour. A dark title screen with a line of text is past
// ALMOST, so only BLANK says that nothing was drawn.
const BLANK = 9999;
const ALMOST = 9950;

/** @param {Buffer} png @returns {'blank'|'almost'|'drawn'} how much of it is one colour: 99.99%, 99.5% or less */
export function blankness(png) {
  const { data } = PNG.sync.read(png);
  const pixels = data.length / 4;
  // A colour held by most pixels survives this vote; the second pass counts it.
  let colour = 0;
  let lead = 0;
  for (let i = 0; i < data.length; i += 4) {
    const here = data.readUInt32BE(i);
    if (lead === 0) colour = here;
    lead += here === colour ? 1 : -1;
  }
  let same = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data.readUInt32BE(i) === colour) same++;
  }
  if (same * 10_000 >= pixels * BLANK) return 'blank';
  return same * 10_000 >= pixels * ALMOST ? 'almost' : 'drawn';
}
