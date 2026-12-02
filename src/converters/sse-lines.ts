// ============================================================
// Splitting a byte stream into SSE lines in linear time
// ============================================================

/**
 * A generated image arrives as one SSE line several megabytes long, spread
 * over thousands of small network chunks. Appending each chunk to a string
 * and splitting it again re-scans everything buffered so far, which is
 * quadratic: a 2.9 MB image in 1 KB chunks cost 339 ms of CPU that way,
 * against the Free plan's 10 ms. Here a chunk without a line break is just
 * set aside, and the pieces are joined once, when the line ends.
 *
 * Handles LF ("\n"), CRLF ("\r\n", including splits across chunks), and CR
 * ("\r") per the WHATWG EventStream line grammar.
 */
export class SseLineBuffer {
  private readonly decoder = new TextDecoder();
  private pending: string[] = [];
  private trailingCr = false;

  /** Feed a chunk; returns the lines it completed, stripped of "\r" / "\n". */
  push(chunk: Uint8Array): string[] {
    let text = this.decoder.decode(chunk, { stream: true });
    if (!text) return [];

    if (this.trailingCr) {
      this.trailingCr = false;
      if (text.startsWith("\n")) {
        text = text.slice(1);
        if (!text) return [];
      }
    }

    if (!text.includes("\n") && !text.includes("\r")) {
      this.pending.push(text);
      return [];
    }

    this.pending.push(text);
    const joined = this.pending.join("");
    this.trailingCr = joined.endsWith("\r");
    const lines = joined.split(/\r\n|\r|\n/);
    this.pending = [lines.pop()!];
    return lines;
  }

  /** Whatever followed the last newline once the stream has ended. */
  rest(): string {
    const tail = this.pending.join("") + this.decoder.decode();
    this.pending = [];
    this.trailingCr = false;
    return tail;
  }
}
