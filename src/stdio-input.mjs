import { Buffer } from "node:buffer";
import process from "node:process";
import { Transform } from "node:stream";

/** @param {number} maxBytes */
export function stdioInput(maxBytes) {
  let fragments = [];
  let bytes = 0;
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      // The SDK concatenates its partial buffer on every append. Assemble each
      // complete line once here so heavily fragmented 96 MiB calls stay linear.
      for (let start = 0; start < chunk.length;) {
        const newline = chunk.indexOf(0x0a, start);
        const end = newline === -1 ? chunk.length : newline + 1;
        bytes += end - start;
        if (bytes > maxBytes) {
          fragments = [];
          done(new Error("MCP input limit exceeded"));
          return;
        }
        const fragment = chunk.subarray(start, end);
        if (newline === -1) fragments.push(fragment);
        else {
          const line = fragments.length === 0 ? fragment : Buffer.concat([...fragments, fragment], bytes);
          fragments = [];
          bytes = 0;
          this.push(line);
        }
        start = end;
      }
      done();
    },
    flush(done) { fragments = []; done(); },
  });
  const inputError = () => stream.destroy(new Error("MCP input could not be read"));
  return {
    stream,
    start() { process.stdin.on("error", inputError); process.stdin.pipe(stream); },
    close() {
      process.stdin.unpipe(stream);
      process.stdin.off("error", inputError);
      process.stdin.pause();
      fragments = [];
      stream.destroy();
    },
  };
}