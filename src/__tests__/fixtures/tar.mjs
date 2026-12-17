/**
 * Builders of tar archives for tests, in the ustar format smbclient writes.
 */

/**
 * A ustar header block.
 *
 * @param {{ name: string, size: number, type: string, link?: string, mode?: number }}
 * entry - The entry, mode 0644 by default
 * @returns {Buffer} The header
 */
export const tarHeader = ({ name, size, type, link = '', mode = 0o644 }) => {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write(type, 156);
  header.write(link, 157, 100);
  header.write('ustar\0', 257);
  header.write('00', 263);
  let sum = 0;

  for (const byte of header) {
    sum += byte;
  }

  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);

  return header;
};

/**
 * A whole archive from a list of entries.
 *
 * @param {{ name: string, type?: string, data?: string | Buffer, link?: string, mode?: number }[]}
 * entries - The entries, files by default
 * @returns {Buffer} The archive, with its two closing blocks
 */
export const tarArchive = entries => {
  /** @type {Buffer[]} */
  const out = [];

  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '');
    const type = entry.type ?? '0';
    out.push(
      tarHeader({
        name: entry.name,
        size: type === '0' || type === 'L' ? data.length : 0,
        type,
        link: entry.link,
        mode: entry.mode,
      })
    );

    if (type === '0' || type === 'L') {
      out.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
    }
  }

  out.push(Buffer.alloc(1024));

  return Buffer.concat(out);
};
