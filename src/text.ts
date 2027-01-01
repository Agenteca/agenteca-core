/**
 * The end of a text without the characters `c` it repeats. `/\/+$/` says the same, but takes a time
 * that grows with the square of the text: seconds for the 100,000 slashes of a hostile file.
 */
export function withoutEnd(text: string, c: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === c) end--;
  return text.slice(0, end);
}
