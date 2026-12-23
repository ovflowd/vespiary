/**
 * Runs a seccomp filter like the kernel, for processors that this machine does
 * not have.
 */

/** `struct seccomp_data`: call, processor, instruction pointer, arguments. */
const DATA_BYTES = 64;

/**
 * Asks a filter about one system call.
 *
 * @param {Buffer} filter - The program, eight bytes for each instruction
 * @param {{ audit: number, call: number, args?: number[] }} request - The
 * processor, the call's number there and its arguments
 * @returns {number} What the kernel does with the call
 */
export const runSeccomp = (filter, { audit, call, args = [] }) => {
  const data = Buffer.alloc(DATA_BYTES);
  data.writeUInt32LE(call, 0);
  data.writeUInt32LE(audit, 4);
  for (const [i, value] of args.entries()) {
    data.writeBigUInt64LE(BigInt(value), 16 + 8 * i);
  }

  let kept = 0;
  for (let at = 0; at < filter.length; at += 8) {
    const code = filter.readUInt16LE(at);
    const yes = 8 * filter.readUInt8(at + 2);
    const no = 8 * filter.readUInt8(at + 3);
    const value = filter.readUInt32LE(at + 4);
    switch (code) {
      case 0x06: // return
        return value;
      case 0x20: // load a word; reading past the data throws
        if (value % 4 !== 0) {
          throw new Error(`a load at ${value} is not aligned`);
        }
        kept = data.readUInt32LE(value);
        break;
      case 0x54: // and
        kept = (kept & value) >>> 0;
        break;
      case 0x15: // equal
        at += kept === value ? yes : no;
        break;
      case 0x35: // at least
        at += kept >= value ? yes : no;
        break;
      case 0x45: // some of the bits
        at += (kept & value) === 0 ? no : yes;
        break;
      default:
        throw new Error(`unknown instruction 0x${code.toString(16)}`);
    }
  }
  throw new Error('the filter ends without an answer');
};
