/**
 * What the switches of a token do to each other and read as. The rows come from
 * the server (`GET /tokens/access`), which judges every choice again.
 */

/** @import { SwitchRow, SwitchBox } from './token-types.d.ts' */

export const MODES = /** @type {const} */ (['read', 'write']);

const MODE_NAMES = { read: 'Read', write: 'Write' };

const listFormat = new Intl.ListFormat('en-GB', { type: 'conjunction' });

/**
 * @param {SwitchRow[]} rows - The catalogue
 * @returns {Map<string, SwitchBox & { name: string, mode: 'read' | 'write', row: string }>}
 * Every box by its id, in the order of the rows
 */
const boxesOf = rows =>
  new Map(
    rows.flatMap(row =>
      MODES.flatMap(mode => {
        const box = row[mode];

        return box
          ? [
              /** @type {const} */ ([
                `${row.id}:${mode}`,
                { ...box, name: row.name, mode, row: row.id },
              ]),
            ]
          : [];
      })
    )
  );

/**
 * @param {SwitchRow[]} rows - The catalogue
 * @param {Iterable<string>} boxes - Some boxes
 * @returns {string[]} Those of the catalogue among them, in the order of rows
 */
const inOrder = (rows, boxes) => {
  const on = new Set(boxes);

  return [...boxesOf(rows).keys()].filter(id => on.has(id));
};

/**
 * A box that needs one its person does not hold cannot be turned on.
 *
 * @param {SwitchRow[]} rows - The catalogue
 * @param {string[]} held - The boxes there are to give
 * @returns {string[]} Those that can be shown
 */
export const offeredBoxes = (rows, held) => {
  const boxes = boxesOf(rows);

  return inOrder(rows, held).filter(id =>
    (boxes.get(id)?.needs ?? []).every(need => held.includes(need))
  );
};

/**
 * The reads that stay on because of what else is on.
 *
 * @param {SwitchRow[]} rows - The catalogue
 * @param {string[]} value - The boxes that are on
 * @returns {Set<string>} A row's read while its write is on, and the reads a
 * write of another row holds on
 */
export const heldOn = (rows, value) => {
  const boxes = boxesOf(rows);

  return new Set(
    [...boxes].flatMap(([id, box]) =>
      box.mode === 'read' &&
      (value.includes(`${box.row}:write`) ||
        box.heldOnBy?.some(writer => value.includes(writer)))
        ? [id]
        : []
    )
  );
};

/**
 * Turns one box on, with what it needs and what that holds on.
 *
 * @param {SwitchRow[]} rows - The catalogue
 * @param {string[]} value - The boxes that are on
 * @param {string} box - The one to turn on
 * @returns {string[]} The boxes then on
 */
export const switchOn = (rows, value, box) => {
  const boxes = boxesOf(rows);
  const on = new Set(value);
  const waiting = [box];

  for (const id of waiting) {
    on.add(id);
    waiting.push(...(boxes.get(id)?.needs ?? []).filter(need => !on.has(need)));
  }

  for (const id of heldOn(rows, [...on])) {
    on.add(id);
  }

  return inOrder(rows, on);
};

/**
 * Turns one box off, and with it what needs it.
 *
 * @param {SwitchRow[]} rows - The catalogue
 * @param {string[]} value - The boxes that are on
 * @param {string} box - The one to turn off
 * @returns {string[]} The boxes then on
 */
export const switchOff = (rows, value, box) => {
  const boxes = boxesOf(rows);
  const off = [box];

  for (const gone of off) {
    off.push(
      ...value.filter(
        id => !off.includes(id) && boxes.get(id)?.needs?.includes(gone)
      )
    );
  }

  return inOrder(
    rows,
    value.filter(id => !off.includes(id))
  );
};

/**
 * @param {string[]} value - The switches as the dialog holds them
 * @returns {string[]} What the server is sent: the owner's switch stands alone
 */
export const sentAccess = value =>
  value.includes('owner') ? ['owner'] : value;

/**
 * @param {string[]} a - Some switches
 * @param {string[]} b - Others
 * @returns {boolean} Whether they would be sent as the same
 */
export const sameAccess = (a, b) => {
  const [first, second] = [sentAccess(a), sentAccess(b)];

  return (
    first.length === second.length && first.every(id => second.includes(id))
  );
};

/**
 * @param {SwitchRow[]} rows - The catalogue
 * @param {string[]} ids - Some boxes
 * @returns {string} Them in words, such as `Read for Audit log and Write for
 * Jobs and Queue`
 */
export const switchesInWords = (rows, ids) => {
  const boxes = boxesOf(rows);
  const parts = MODES.flatMap(mode => {
    const names = ids.flatMap(id => {
      const box = boxes.get(id);

      return box?.mode === mode ? [box.name] : [];
    });

    return names.length > 0
      ? [`${MODE_NAMES[mode]} for ${listFormat.format(names)}`]
      : [];
  });

  return parts.join(', and ');
};

/**
 * What saving a changed token asks for, said before it is saved. Only the
 * server decides: it judges by what the token reaches.
 *
 * @param {SwitchRow[]} rows - The catalogue
 * @param {string[]} before - What the token shows now
 * @param {string[]} after - What is chosen
 * @returns {string} The sentence
 */
export const passkeyText = (rows, before, after) => {
  if (before.includes('owner')) {
    return 'Taking away asks for no passkey.';
  }

  const added = sentAccess(after).filter(id => !before.includes(id));

  if (added.length === 0) {
    return 'Adding anything asks for your passkey. Taking away does not.';
  }

  const what = added.includes('owner')
    ? 'everything an owner can do'
    : switchesInWords(rows, added);

  return `You are adding ${what}: saving asks for your passkey.`;
};

/** Beyond this many reads off, naming those on is shorter. */
const FEW_OFF = 2;

/**
 * @param {SwitchRow[]} rows - Some rows
 * @returns {string} Their names
 */
const names = rows => rows.map(row => row.name).join(', ');

/**
 * A narrowed token in the list, such as `Reads all · writes Queue`. "All" is
 * every read anybody may tick, which a new token starts with.
 *
 * @param {SwitchRow[]} rows - The catalogue
 * @param {string[]} access - Its switches
 * @returns {string} In words
 */
export const accessText = (rows, access) => {
  const shown = rows.filter(row => row.read);
  const free = shown.filter(row => !row.read?.perms);
  const off = free.filter(row => !access.includes(`${row.id}:read`));
  const extra = shown.filter(
    row =>
      row.read?.perms &&
      !row.read.heldOnBy &&
      access.includes(`${row.id}:read`) &&
      !access.includes(`${row.id}:write`)
  );
  const writes = rows.filter(row => access.includes(`${row.id}:write`));
  let reads = `Reads ${names(shown.filter(row => access.includes(`${row.id}:read`)))}`;

  if (off.length <= FEW_OFF) {
    const but = off.length > 0 ? ` but ${names(off)}` : '';
    const also = extra.length > 0 ? `, and ${names(extra)}` : '';
    reads = `Reads all${but}${also}`;
  } else if (free.length === off.length && extra.length === 0) {
    reads = '';
  }

  const changes =
    writes.length > 0 ? `${reads ? 'writes' : 'Writes'} ${names(writes)}` : '';

  return [reads, changes].filter(Boolean).join(' · ') || 'Nothing';
};
